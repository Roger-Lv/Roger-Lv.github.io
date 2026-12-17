// Local test origin. The Python harness writes files A, B and latest in a
// fresh temporary directory, then launches this server with that directory.
package main

import (
	"bytes"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"
)

func main() {
	versions := make(map[string][]byte)
	for _, id := range []string{"A", "B"} {
		data, err := os.ReadFile(id + ".safetensors")
		if err != nil {
			log.Fatal(err)
		}
		versions[id] = data
	}
	handle := func(w http.ResponseWriter, r *http.Request) {
		var id string
		switch r.URL.Path {
		case "/latest/model.safetensors":
			target, err := os.ReadFile("latest")
			if err != nil {
				http.Error(w, "missing release pointer", 500)
				return
			}
			id = string(target)
		case "/releases/A/model.safetensors":
			id = "A"
		default:
			http.NotFound(w, r)
			return
		}
		data, ok := versions[id]
		if !ok {
			http.NotFound(w, r)
			return
		}
		// Each id always identifies the same bytes for the lifetime of this server.
		w.Header().Set("ETag", strconv.Quote(id))
		w.Header().Set("Content-Type", "application/octet-stream")
		http.ServeContent(w, r, "model.safetensors", time.Time{}, bytes.NewReader(data))
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(listener.Addr().(*net.TCPAddr).Port)
	server := http.Server{Handler: http.HandlerFunc(handle), ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(server.Serve(listener))
}
