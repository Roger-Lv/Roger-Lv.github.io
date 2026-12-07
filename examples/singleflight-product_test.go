// Run in an empty Go module with golang.org/x/sync@v0.10.0.
package product_test

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sync/singleflight"
)

const product = "public:price:CNY:42"

type service struct {
	cache sync.Map
	group singleflight.Group
	load  func(context.Context, string) (int, error)
}

// afterMiss is called after the HTTP handler's first cache lookup misses.
// lifetime belongs to the service. Each caller has its own waiting context.
func (s *service) afterMiss(lifetime context.Context, key string) <-chan singleflight.Result {
	return s.group.DoChan(key, func() (any, error) {
		if price, ok := s.cache.Load(key); ok {
			return price, nil
		}
		ctx, cancel := context.WithTimeout(lifetime, 5*time.Second)
		defer cancel()
		price, err := s.load(ctx, key)
		if err == nil {
			s.cache.Store(key, price)
		}
		return price, err
	})
}

func wait(ctx context.Context, result <-chan singleflight.Result) (int, error) {
	select {
	case <-ctx.Done():
		return 0, ctx.Err()
	case r := <-result:
		if r.Err != nil {
			return 0, r.Err
		}
		return r.Val.(int), nil
	}
}

// gate holds the origin open until every simulated miss has been registered.
type origin struct {
	release chan struct{}
	calls   atomic.Int32
}

func (o *origin) read(ctx context.Context, key string) (int, error) {
	o.calls.Add(1)
	select {
	case <-o.release:
		return 99, nil
	case <-ctx.Done():
		return 0, ctx.Err()
	}
}

func TestWithoutGroup(t *testing.T) {
	const requests = 100
	o := origin{release: make(chan struct{})}
	var done sync.WaitGroup
	done.Add(requests)
	for i := 0; i < requests; i++ {
		go func() {
			defer done.Done()
			if _, err := o.read(context.Background(), product); err != nil {
				t.Error(err)
			}
		}()
	}
	close(o.release)
	done.Wait()
	if got := o.calls.Load(); got != requests {
		t.Fatalf("origin calls = %d", got)
	}
	t.Logf("100 cache misses, direct reads: %d origin calls", o.calls.Load())
}

func TestBurst(t *testing.T) {
	ctx := context.Background()
	for _, instances := range []int{1, 4} {
		o := origin{release: make(chan struct{})}
		replicas := make([]service, instances)
		for i := range replicas {
			replicas[i].load = o.read
		}
		results := make([]<-chan singleflight.Result, 100)
		for i := range results {
			results[i] = replicas[i%instances].afterMiss(ctx, product)
		}
		close(o.release)
		for _, result := range results {
			r := <-result
			if r.Err != nil || r.Val != 99 || !r.Shared {
				t.Fatalf("unexpected shared result: %+v", r)
			}
		}
		if got := o.calls.Load(); got != int32(instances) {
			t.Fatalf("%d instances, %d origin calls", instances, got)
		}
		t.Logf("%d independent groups, 100 cache misses: %d origin calls", instances, o.calls.Load())
		// A delayed handler observed a miss before the previous round finished.
		price, err := wait(ctx, replicas[0].afterMiss(ctx, product))
		if err != nil || price != 99 || o.calls.Load() != int32(instances) {
			t.Fatal("the second cache lookup did not reuse the completed fill")
		}
	}
}

func TestFirstCallerLeaves(t *testing.T) {
	lifetime := context.Background()
	o := origin{release: make(chan struct{})}
	s := service{load: o.read}
	caller, cancel := context.WithCancel(context.Background())
	first := s.afterMiss(lifetime, product)
	second := s.afterMiss(lifetime, product)
	cancel()
	if _, err := wait(caller, first); !errors.Is(err, context.Canceled) {
		t.Fatal("first caller should return cancellation", err)
	}
	close(o.release)
	if price, err := wait(lifetime, second); err != nil || price != 99 || o.calls.Load() != 1 {
		t.Fatal(price, err, o.calls.Load())
	}
	t.Log("first caller canceled; second caller received 99; 1 origin call")
}

func TestFailureThenRetry(t *testing.T) {
	lifetime := context.Background()
	unavailable := errors.New("origin unavailable")
	release := make(chan struct{})
	var calls atomic.Int32
	s := service{load: func(context.Context, string) (int, error) {
		if calls.Add(1) == 1 {
			<-release
			return 0, unavailable
		}
		return 99, nil
	}}
	a, b := s.afterMiss(lifetime, product), s.afterMiss(lifetime, product)
	close(release)
	for _, result := range []<-chan singleflight.Result{a, b} {
		if _, err := wait(lifetime, result); !errors.Is(err, unavailable) {
			t.Fatal("missing shared failure", err)
		}
	}
	if _, ok := s.cache.Load(product); ok {
		t.Fatal("error was cached")
	}
	if price, err := wait(lifetime, s.afterMiss(lifetime, product)); err != nil || price != 99 || calls.Load() != 2 {
		t.Fatal(price, err, calls.Load())
	}
	t.Log("two callers received one origin error; later retry succeeded; 2 origin calls total")
}
