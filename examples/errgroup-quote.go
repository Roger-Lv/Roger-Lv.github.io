// Reproduce seven context lifetimes using only a local HTTP test server.
// Tested with Go 1.23.1 and golang.org/x/sync v0.12.0. Run with -race.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sync/errgroup"
)

var errFreight = errors.New("freight 503")

type result struct {
	wait, cause, parent, post string
	hits, saved               int64
}

func label(err error) string {
	switch {
	case err == nil:
		return "ok"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, errFreight):
		return "freight503"
	}
	panic(err)
}

func run(id string) result {
	parent, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	priceStarted := make(chan struct{})
	written := make(chan struct{})
	var hits, saved atomic.Int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /price":
			if id == "F" {
				close(priceStarted)
				<-r.Context().Done()
				return
			}
			fmt.Fprint(w, 99)
		case "GET /freight":
			if id == "F" {
				select {
				case <-priceStarted:
					http.Error(w, "unavailable", http.StatusServiceUnavailable)
				case <-r.Context().Done():
				}
				return
			}
			fmt.Fprint(w, 7)
		case "POST /quotes":
			hits.Add(1)
			body, err := io.ReadAll(r.Body)
			if err != nil || string(body) != "106" {
				http.Error(w, "invalid amount", http.StatusBadRequest)
				return
			}
			saved.Store(106) // One in-memory quote per trial, no database.
			if id == "G" {
				close(written) // Let the caller cancel before any reply.
				<-r.Context().Done()
				return
			}
			w.WriteHeader(http.StatusCreated)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	client := srv.Client()
	client.Timeout = 10 * time.Second // Guard only. No timeout triggers a test case.
	get := func(ctx context.Context, path string) (int, error) {
		req, err := http.NewRequestWithContext(ctx, "GET", srv.URL+path, nil)
		if err != nil {
			return 0, err
		}
		resp, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		defer resp.Body.Close()
		if path == "/freight" && resp.StatusCode == 503 {
			return 0, errFreight
		}
		if resp.StatusCode != 200 {
			return 0, fmt.Errorf("%s: %s", path, resp.Status)
		}
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			return 0, err
		}
		return strconv.Atoi(string(raw))
	}

	g, lookup := errgroup.WithContext(parent)
	var price, fee int
	var sawCancel bool
	g.Go(func() error {
		var err error
		price, err = get(lookup, "/price")
		sawCancel = err != nil && lookup.Err() == context.Canceled
		return err
	})
	g.Go(func() error {
		var err error
		fee, err = get(lookup, "/freight")
		return err
	})
	waitErr := g.Wait()
	if lookup.Err() != context.Canceled || sawCancel != (id == "F") {
		panic("unexpected lookup state")
	}
	post := "skipped"
	if waitErr == nil {
		if price != 99 || fee != 7 {
			panic("missing result")
		}
		ctx := parent
		switch id {
		case "A":
			ctx = lookup
		case "B":
			// Keep the original request context.
		case "C":
			var stop context.CancelFunc
			ctx, stop = context.WithTimeout(lookup, 5*time.Second)
			defer stop()
		case "D":
			cancel()
		case "E":
			cancel()
			ctx = context.WithoutCancel(parent) // Deliberate negative control.
			if _, ok := ctx.Deadline(); ok {
				panic("unexpected deadline")
			}
		case "G":
			go func() {
				select {
				case <-written:
					cancel()
				case <-parent.Done():
				}
			}()
		default:
			panic(id)
		}
		req, err := http.NewRequestWithContext(ctx, "POST", srv.URL+"/quotes",
			strings.NewReader(strconv.Itoa(price+fee)))
		if err != nil {
			panic(err)
		}
		resp, err := client.Do(req)
		if err != nil {
			post = label(err)
		} else {
			resp.Body.Close()
			post = strconv.Itoa(resp.StatusCode)
		}
	}
	return result{label(waitErr), label(context.Cause(lookup)), label(parent.Err()), post, hits.Load(), saved.Load()}
}

func main() {
	tests := []result{
		{"ok", "canceled", "ok", "canceled", 0, 0},
		{"ok", "canceled", "ok", "201", 1, 106},
		{"ok", "canceled", "ok", "canceled", 0, 0},
		{"ok", "canceled", "canceled", "canceled", 0, 0},
		{"ok", "canceled", "canceled", "201", 1, 106},
		{"freight503", "freight503", "ok", "skipped", 0, 0},
		{"ok", "canceled", "canceled", "canceled", 1, 106},
	}
	fmt.Println("  Wait        Cause       parent     POST       hits saved")
	for i, want := range tests {
		id := string(rune('A' + i))
		got := run(id)
		fmt.Printf("%s %-11s %-11s %-10s %-10s %4d %5d\n", id, got.wait, got.cause, got.parent, got.post, got.hits, got.saved)
		if got != want {
			panic(fmt.Sprintf("%s: expected %+v", id, want))
		}
	}
}
