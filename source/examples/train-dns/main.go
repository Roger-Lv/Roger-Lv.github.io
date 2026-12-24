// A local component test. No kubeconfig, live cluster, UDP socket, container or GPU is required.
// Use the module versions in go.mod. Run: go run .
package main

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	k "github.com/coredns/coredns/plugin/kubernetes"
	"github.com/coredns/coredns/plugin/kubernetes/object"
	"github.com/coredns/coredns/plugin/pkg/dnstest"
	"github.com/coredns/coredns/plugin/test"
	"github.com/miekg/dns"
	v1 "k8s.io/api/core/v1"
	discovery "k8s.io/api/discovery/v1"
	meta "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/kubernetes/fake"
	listers "k8s.io/client-go/listers/core/v1"
	"k8s.io/client-go/tools/cache"
	"k8s.io/client-go/tools/record"
	"k8s.io/endpointslice"
	"k8s.io/endpointslice/util"
	"k8s.io/klog/v2"
)

const (
	namespace = "lab"
	service   = "peers"
	domain    = "cluster.local."
	fqdn      = "peers.lab.svc." + domain
	a         = "10.42.0.10"
	b         = "10.42.1.11"
	missing   = "NXDOMAIN"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}

// A read-only snapshot in place of CoreDNS's informer cache. Use the plugin's own
// conversions, readiness filter, name matching and DNS response construction.
type index struct {
	svc *object.Service
	eps []*object.Endpoints
}

func (i index) SvcIndex(key string) []*object.Service {
	if key == object.ServiceKey(i.svc.Name, i.svc.Namespace) {
		return []*object.Service{i.svc}
	}
	return nil
}
func (i index) EpIndex(key string) []*object.Endpoints {
	if key == object.EndpointsKey(service, namespace) {
		return i.eps
	}
	return nil
}
func (i index) GetNamespaceByName(n string) (*object.Namespace, error) {
	if n == namespace {
		return &object.Namespace{Name: n}, nil
	}
	return nil, fmt.Errorf("namespace %q absent", n)
}
func (i index) HasSynced() bool                                { return true }
func (i index) Modified(k.ModifiedMode) int64                  { return 1 }
func (i index) ServiceList() []*object.Service                 { return []*object.Service{i.svc} }
func (i index) EndpointsList() []*object.Endpoints             { return i.eps }
func (index) ServiceImportList() []*object.ServiceImport       { return nil }
func (index) SvcIndexReverse(string) []*object.Service         { return nil }
func (index) SvcExtIndexReverse(string) []*object.Service      { return nil }
func (index) SvcImportIndex(string) []*object.ServiceImport    { return nil }
func (index) PodIndex(string) []*object.Pod                    { return nil }
func (index) EpIndexReverse(string) []*object.Endpoints        { return nil }
func (index) McEpIndex(string) []*object.MultiClusterEndpoints { return nil }
func (index) GetNodeByName(context.Context, string) (*v1.Node, error) {
	panic("unexpected node lookup")
}
func (index) Run()        {}
func (index) Stop() error { return nil }

func lookup(plugin *k.Kubernetes, name string) string {
	w := dnstest.NewRecorder(&test.ResponseWriter{})
	code, err := plugin.ServeDNS(context.Background(), w, new(dns.Msg).SetQuestion(name, dns.TypeA))
	check(err)
	if w.Msg == nil {
		panic(fmt.Sprintf("no DNS response, plugin code=%d", code))
	}
	if w.Msg.Rcode != dns.RcodeSuccess {
		return dns.RcodeToString[w.Msg.Rcode]
	}
	ips := []string{}
	for _, rr := range w.Msg.Answer {
		if ip, ok := rr.(*dns.A); ok {
			ips = append(ips, ip.A.String())
		}
	}
	if len(ips) == 0 {
		return "NOERROR(empty)"
	}
	sort.Strings(ips)
	return strings.Join(ips, ",")
}

type snapshot struct {
	label     string
	publish   bool
	subdomain string
	status    []bool
	want      [3]string
}

func run(c snapshot) {
	// Reconcile receives a list of selected Pods, as it would from the Service selector.
	labels := map[string]string{"app": "train"}
	svc := &v1.Service{
		ObjectMeta: meta.ObjectMeta{Name: service, Namespace: namespace, UID: "svc-peers"},
		Spec: v1.ServiceSpec{
			Type: v1.ServiceTypeClusterIP, ClusterIP: v1.ClusterIPNone, ClusterIPs: []string{v1.ClusterIPNone},
			IPFamilies: []v1.IPFamily{v1.IPv4Protocol}, Selector: labels, PublishNotReadyAddresses: c.publish,
			Ports: []v1.ServicePort{{Name: "store", Protocol: v1.ProtocolTCP, Port: 29500, TargetPort: intstr.FromInt32(29500)}},
		}}
	nodes := cache.NewIndexer(cache.MetaNamespaceKeyFunc, cache.Indexers{})
	pods := []*v1.Pod{}
	for n, ready := range c.status {
		host := fmt.Sprintf("train-%d", n)
		node := fmt.Sprintf("node-%d", n)
		ip := []string{a, b}[n]
		check(nodes.Add(&v1.Node{ObjectMeta: meta.ObjectMeta{Name: node}}))
		cond := v1.ConditionFalse
		if ready {
			cond = v1.ConditionTrue
		}
		pods = append(pods, &v1.Pod{
			ObjectMeta: meta.ObjectMeta{Name: host, Namespace: namespace, Labels: labels},
			Spec:       v1.PodSpec{NodeName: node, Hostname: host, Subdomain: c.subdomain, Containers: []v1.Container{{Name: "worker", Image: "example.invalid/train"}}},
			Status:     v1.PodStatus{Phase: v1.PodRunning, PodIP: ip, PodIPs: []v1.PodIP{{IP: ip}}, Conditions: []v1.PodCondition{{Type: v1.PodReady, Status: cond}}},
		})
	}
	client := fake.NewSimpleClientset()
	rec := endpointslice.NewReconciler(client, listers.NewNodeLister(nodes), 100, util.NewEndpointSliceTracker(), nil, record.NewFakeRecorder(10), "endpointslice-controller.k8s.io")
	check(rec.Reconcile(klog.Background(), svc, pods, nil, time.Time{}))
	slices, err := client.DiscoveryV1().EndpointSlices(namespace).List(context.Background(), meta.ListOptions{})
	check(err)
	obj, err := object.ToService(svc.DeepCopy())
	check(err)
	idx := index{svc: obj.(*object.Service)}
	states := []string{}
	for _, sl := range slices.Items {
		if sl.Labels[discovery.LabelServiceName] != service {
			panic("wrong service")
		}
		for _, e := range sl.Endpoints {
			h := "-"
			if e.Hostname != nil {
				h = *e.Hostname
			}
			q := e.Conditions
			states = append(states, fmt.Sprintf("%s %s ready=%t serving=%t", e.Addresses[0], h, *q.Ready, *q.Serving))
		}
		o, err := object.EndpointSliceToEndpoints(sl.DeepCopy())
		check(err)
		idx.eps = append(idx.eps, o.(*object.Endpoints))
	}
	sort.Strings(states)
	if len(states) != len(pods) {
		panic("missing endpoints")
	}
	plugin := k.New([]string{domain})
	plugin.APIConn = idx
	got := [3]string{lookup(plugin, "train-0."+fqdn), lookup(plugin, "train-1."+fqdn), lookup(plugin, fqdn)}
	fmt.Printf("%s  publish=%t  subdomain=%s  PodReady=%v\n", c.label, c.publish, c.subdomain, c.status)
	for _, line := range states {
		fmt.Println(" ", line)
	}
	fmt.Printf("  train-0=%s  train-1=%s  peers=%s\n", got[0], got[1], got[2])
	if got != c.want {
		panic(fmt.Sprintf("expected %v", c.want))
	}
}
func main() {
	both := a + "," + b
	cold := []bool{false, false}
	for _, c := range []snapshot{
		{"A", false, service, cold, [3]string{missing, missing, missing}},
		{"B", true, service, cold, [3]string{a, b, both}},
		{"C", false, service, []bool{false, true}, [3]string{missing, b, b}},
		{"D", true, "wrong", cold, [3]string{missing, missing, both}},
		{"E", true, service, []bool{false}, [3]string{a, missing, a}},
		{"F", false, service, []bool{true, true}, [3]string{a, b, both}},
	} {
		run(c)
	}
}
