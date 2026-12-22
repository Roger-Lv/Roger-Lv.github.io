// Run with Go 1.23.1: go run http-csv-export.go
// Uses only the standard library and a loopback HTTP/1.1 server.
package main

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"time"
)

var first = [][]string{{"id", "cents"}, {"101", "3900"}, {"102", "2500"}}
var third = []string{"103", "1600"}
var errNext = errors.New("failed to fetch record 103")

// The data source is simulated. The CSV writer, HTTP server and client are real.
func generate(dst io.Writer, flush func() error, mode string) error {
	c := csv.NewWriter(dst)
	if err := c.WriteAll(first); err != nil {
		return err
	} // WriteAll flushes its buffer and returns any error.
	if flush != nil {
		if err := flush(); err != nil {
			return err
		}
	}
	switch mode {
	case "two": // valid two-row control
		return nil
	case "three", "retry":
		return c.WriteAll([][]string{third})
	default:
		return errNext
	}
}

func export(w http.ResponseWriter, req *http.Request) {
	mode := strings.TrimPrefix(req.URL.Path, "/")
	if mode == "prepare" || mode == "retry" {
		var tmp bytes.Buffer
		if err := generate(&tmp, nil, mode); err != nil {
			http.Error(w, "export failed", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/csv")
		w.Header().Set("Content-Length", fmt.Sprint(tmp.Len()))
		if _, err := tmp.WriteTo(w); err != nil {
			panic(http.ErrAbortHandler)
		}
		return
	}
	w.Header().Set("Content-Type", "text/csv")
	err := generate(w, http.NewResponseController(w).Flush, mode)
	if err == nil {
		return
	}
	if !errors.Is(err, errNext) {
		panic(http.ErrAbortHandler)
	}
	switch mode {
	case "return":
		return
	case "late500":
		w.WriteHeader(http.StatusInternalServerError)
	case "abort":
		panic(http.ErrAbortHandler)
	default:
		panic("unknown case")
	}
}

// Record the HTTP/1.1 bytes before net/http removes chunk framing.
type capture struct {
	mu sync.Mutex
	bytes.Buffer
}
type tap struct {
	net.Conn
	dst *capture
}

func (t *tap) Read(p []byte) (int, error) {
	n, err := t.Conn.Read(p)
	t.dst.mu.Lock()
	t.dst.Write(p[:n])
	t.dst.mu.Unlock()
	return n, err
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func run(url, mode string, status int, expected string, interrupted bool) string {
	var wire capture
	tr := &http.Transport{DisableCompression: true, DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		var d net.Dialer
		conn, err := d.DialContext(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		return &tap{conn, &wire}, nil
	}}
	defer tr.CloseIdleConnections()
	client := http.Client{Transport: tr, Timeout: 5 * time.Second}
	res, err := client.Get(url + "/" + mode)
	check(err)
	b, readErr := io.ReadAll(res.Body)
	check(res.Body.Close())
	if res.Proto != "HTTP/1.1" || res.StatusCode != status || string(b) != expected ||
		(interrupted && !errors.Is(readErr, io.ErrUnexpectedEOF)) || (!interrupted && readErr != nil) {
		panic(fmt.Sprintf("%s: %s %q %v", mode, res.Status, b, readErr))
	}
	wire.mu.Lock()
	_, payload, ok := strings.Cut(wire.String(), "\r\n\r\n")
	wire.mu.Unlock()
	if !ok {
		panic("missing header terminator")
	}
	isStream := mode != "prepare" && mode != "retry"
	if isStream != (strings.Join(res.TransferEncoding, ",") == "chunked") {
		panic("unexpected framing")
	}
	// Parsing the bytes even on a read error is for diagnostics only.
	rows := "-"
	if res.Header.Get("Content-Type") == "text/csv" {
		records, err := csv.NewReader(bytes.NewReader(b)).ReadAll()
		check(err)
		rows = fmt.Sprint(len(records) - 1)
	}
	fmt.Printf("%-8s status=%d bytes=%d rows=%s read=%v wire=%q\n", mode, res.StatusCode, len(b), rows, readErr, payload)
	return payload
}

func main() {
	s := httptest.NewUnstartedServer(http.HandlerFunc(export))
	s.Config.ErrorLog = log.New(os.Stderr, "server: ", 0)
	s.Start()
	defer s.Close()
	const part = "id,cents\n101,3900\n102,2500\n"
	const full = part + "103,1600\n"
	const chunk = "1b\r\n" + part + "\r\n"
	const end = "0\r\n\r\n"
	for _, tc := range []struct {
		mode      string
		status    int
		body, raw string
	}{
		{"three", 200, full, chunk + "9\r\n103,1600\n\r\n" + end},
		{"two", 200, part, chunk + end},
		{"return", 200, part, chunk + end},
		{"late500", 200, part, chunk + end},
		{"abort", 200, part, chunk},
		{"prepare", 500, "export failed\n", "export failed\n"},
		{"retry", 200, full, full},
	} {
		if raw := run(s.URL, tc.mode, tc.status, tc.body, tc.mode == "abort"); raw != tc.raw {
			panic("unexpected wire bytes in " + tc.mode)
		}
	}
}
