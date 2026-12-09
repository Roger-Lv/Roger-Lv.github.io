package shutdown_test

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type response struct {
	status int
	body   string
	err    error
}

func await[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case value := <-ch:
		return value
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for an experiment event")
		var zero T
		return zero
	}
}

func TestOrderDuringShutdown(t *testing.T) {
	for _, mode := range []string{"close", "drain", "deadline"} {
		t.Run(mode, func(t *testing.T) {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			order := filepath.Join(t.TempDir(), "order-42")
			stored := make(chan error, 1)
			gate := make(chan struct{})
			release := sync.OnceFunc(func() { close(gate) })
			done := make(chan struct{})

			server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				defer close(done)
				err := os.WriteFile(order, []byte("42"), 0600)
				stored <- err
				if err != nil {
					http.Error(w, "write failed", http.StatusInternalServerError)
					return
				}
				select {
				case <-gate:
					w.WriteHeader(http.StatusCreated)
					_, _ = io.WriteString(w, "42")
				case <-r.Context().Done():
				}
			})}
			defer server.Close()
			defer release()
			served := make(chan error, 1)
			go func() { served <- server.Serve(ln) }()

			transport := &http.Transport{DisableKeepAlives: true}
			defer transport.CloseIdleConnections()
			client := &http.Client{Transport: transport, Timeout: 8 * time.Second}
			reply := make(chan response, 1)
			go func() {
				res, err := client.Post("http://"+ln.Addr().String()+"/orders", "application/json", nil)
				if err != nil {
					reply <- response{err: err}
					return
				}
				defer res.Body.Close()
				data, err := io.ReadAll(res.Body)
				reply <- response{res.StatusCode, string(data), err}
			}()
			if err := await(t, stored); err != nil {
				t.Fatal(err)
			}

			stopResult := make(chan error, 1)
			switch mode {
			case "close":
				stopResult <- server.Close()
			default:
				budget := 4 * time.Second
				if mode == "deadline" {
					budget = 50 * time.Millisecond
				}
				ctx, cancel := context.WithTimeout(context.Background(), budget)
				defer cancel()
				go func() { stopResult <- server.Shutdown(ctx) }()
			}
			if err := await(t, served); !errors.Is(err, http.ErrServerClosed) {
				t.Fatalf("Serve returned %v", err)
			}
			if conn, err := net.DialTimeout("tcp4", ln.Addr().String(), time.Second); err == nil {
				conn.Close()
				t.Fatal("new TCP connection unexpectedly succeeded")
			}
			if mode == "drain" {
				select {
				case err := <-stopResult:
					t.Fatalf("Shutdown returned before release: %v", err)
				default:
				}
				release()
			}
			stopErr := await(t, stopResult)
			if mode == "deadline" {
				if !errors.Is(stopErr, context.DeadlineExceeded) {
					t.Fatalf("Shutdown returned %v", stopErr)
				}
				select {
				case <-done:
					t.Fatal("handler already exited before release")
				default:
				}
			} else if stopErr != nil {
				t.Fatal(stopErr)
			}
			// Close has already terminated the connection. In the deadline case
			// the process stays alive and the original request can still finish.
			if mode != "close" {
				release()
			}
			result := await(t, reply)
			await(t, done)
			if mode == "close" {
				if result.err == nil || result.status != 0 {
					t.Fatalf("expected a transport failure, got %+v", result)
				}
			} else if result.err != nil || result.status != 201 || result.body != "42" {
				t.Fatalf("expected HTTP 201 and order 42, got %+v", result)
			}
			b, err := os.ReadFile(order)
			if err != nil || string(b) != "42" {
				t.Fatalf("order marker = %q, err = %v", b, err)
			}
			t.Logf("order=42 new_tcp=refused shutdown_err=%v client_status=%d client_err=%v",
				stopErr, result.status, result.err)
		})
	}
}
