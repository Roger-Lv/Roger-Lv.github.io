// Run with: go run import-redirect.go
// Tested with Go 1.23.1. The HTTP server listens only on loopback.
// All jobs are counters. The file is a private snapshot owned by this demo.
package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const payload = "sku,price_cents\nA,1290\nB,1590\n"

type scenario struct {
	name, body                    string
	redirect                      int // 0 = standard ServeMux, -1 = register both paths
	direct, stop                  bool
	wantTrace                     string
	wantCode, wantJobs, wantHooks int
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func run(tc scenario, snapshot string) {
	var mu sync.Mutex
	var requests []string
	jobs := 0
	handler := func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "GET":
			fmt.Fprint(w, `{"items":[]}`)
		case "POST":
			mu.Lock()
			jobs++
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			fmt.Fprint(w, `{"id":"I-101"}`)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}
	mux := http.NewServeMux()
	if tc.redirect == -1 {
		mux.HandleFunc("/imports", handler)
		mux.HandleFunc("/imports/{$}", handler)
	} else {
		mux.HandleFunc("/imports/", handler)
	}
	if tc.redirect > 0 {
		mux.Handle("/imports", http.RedirectHandler("/imports/", tc.redirect))
	}

	// Observe the method, path and actual bytes BEFORE ServeMux routes the request.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(r.Body)
		if err != nil || (r.Method == "POST" && string(b) != payload) || (r.Method == "GET" && len(b) != 0) {
			http.Error(w, "unexpected request body", 400)
			return
		}
		mu.Lock()
		requests = append(requests, fmt.Sprintf("%s %s %dB", r.Method, r.URL.Path, len(b)))
		mu.Unlock()
		r.Body = io.NopCloser(bytes.NewReader(b))
		mux.ServeHTTP(w, r)
	}))
	defer server.Close()

	var body io.Reader
	switch tc.body {
	case "bytes":
		body = bytes.NewReader([]byte(payload))
	case "wrap":
		body = io.NopCloser(bytes.NewReader([]byte(payload)))
	case "file", "reopen":
		f, err := os.Open(snapshot)
		must(err)
		body = f
	default:
		panic("unknown body type")
	}
	u := server.URL + "/imports"
	if tc.direct {
		u += "/"
	}
	req, err := http.NewRequest("POST", u, body)
	must(err)
	req.Header.Set("Content-Type", "text/csv")
	// Keep length identical, even when NewRequest cannot infer it.
	req.ContentLength = int64(len(payload))
	if tc.body == "reopen" {
		req.GetBody = func() (io.ReadCloser, error) { return os.Open(snapshot) }
	}
	canReplay := req.GetBody != nil
	if canReplay != (tc.body == "bytes" || tc.body == "reopen") {
		panic("unexpected GetBody")
	}
	hooks := 0
	client := server.Client()
	client.Timeout = 5 * time.Second
	client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		hooks++
		if tc.stop {
			return http.ErrUseLastResponse
		}
		if len(via) >= 10 {
			return fmt.Errorf("too many redirects")
		}
		return nil
	}
	resp, err := client.Do(req)
	must(err)
	reply, err := io.ReadAll(resp.Body)
	must(err)
	must(resp.Body.Close())

	mu.Lock()
	trace := strings.Join(requests, " -> ")
	observedLast := requests[len(requests)-1]
	count := jobs
	mu.Unlock()
	fmt.Printf("%-15s replay=%-5t hooks=%d | %s | %d jobs=%d\n",
		tc.name, canReplay, hooks, trace, resp.StatusCode, count)
	if trace != tc.wantTrace || count != tc.wantJobs || resp.StatusCode != tc.wantCode || hooks != tc.wantHooks {
		panic("unexpected result: " + tc.name)
	}
	if last := fmt.Sprintf("%s %s ", resp.Request.Method, resp.Request.URL.Path); !strings.HasPrefix(observedLast, last) {
		panic("final request does not match trace")
	}
	if resp.StatusCode == 201 && string(reply) != `{"id":"I-101"}` {
		panic("missing receipt")
	}
	if resp.StatusCode == 200 && string(reply) != `{"items":[]}` {
		panic("expected list")
	}
	if resp.StatusCode >= 300 && resp.Header.Get("Location") != "/imports/" {
		panic("unexpected location")
	}
}

func main() {
	dir, err := os.MkdirTemp("", "redirect-demo-")
	must(err)
	defer os.RemoveAll(dir)
	snapshot := filepath.Join(dir, "prices.csv")
	must(os.WriteFile(snapshot, []byte(payload), 0400))
	const first = "POST /imports 30B"
	const target = "POST /imports/ 30B"
	const read = first + " -> GET /imports/ 0B"
	const write = first + " -> " + target
	cases := []scenario{
		{"direct-file", "file", 0, true, false, target, 201, 1, 0},
		{"mux-301", "bytes", 0, false, false, read, 200, 0, 1},
		{"explicit-302", "bytes", 302, false, false, read, 200, 0, 1},
		{"explicit-303", "bytes", 303, false, false, read, 200, 0, 1},
		{"307-bytes", "bytes", 307, false, false, write, 201, 1, 1},
		{"308-bytes", "bytes", 308, false, false, write, 201, 1, 1},
		{"307-file", "file", 307, false, false, first, 307, 0, 0},
		{"308-file", "file", 308, false, false, first, 308, 0, 0},
		{"307-wrapped", "wrap", 307, false, false, first, 307, 0, 0},
		{"307-reopened", "reopen", 307, false, false, write, 201, 1, 1},
		{"301-stop", "bytes", 0, false, true, first, 301, 0, 1},
		{"dual-path", "file", -1, false, false, first, 201, 1, 0},
	}
	for _, tc := range cases {
		run(tc, snapshot)
	}
	fmt.Println("PASS", len(cases))
}
