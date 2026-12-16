// Run as a non-root user with initdb and pg_ctl on PATH.
// go mod init example.com/poolcheck
// go get github.com/lib/pq@v1.10.9
// go run tx-pool.go
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	_ "github.com/lib/pq"
)

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func run(cmd string, args ...string) {
	c := exec.Command(cmd, args...)
	c.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C"}
	out, err := c.CombinedOutput()
	if err != nil {
		panic(fmt.Sprintf("%s: %v\n%s", cmd, err, out))
	}
}

type QueryRower interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func receipt(ctx context.Context, q QueryRower, id int) (int, string, error) {
	var pid int
	var status string
	err := q.QueryRowContext(ctx,
		"SELECT /* receipt */ pg_backend_pid(), status FROM orders WHERE id = $1", id,
	).Scan(&pid, &status)
	return pid, status, err
}

func check(dsn, logPath string, limit int, useTx bool) {
	db, err := sql.Open("postgres", dsn)
	must(err)
	defer db.Close()
	db.SetMaxOpenConns(limit)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, err = db.ExecContext(ctx, "CREATE TABLE IF NOT EXISTS orders(id int PRIMARY KEY, status text NOT NULL)")
	must(err)
	_, err = db.ExecContext(ctx, "INSERT INTO orders VALUES (104,'PENDING') ON CONFLICT (id) DO UPDATE SET status='PENDING'")
	must(err)
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	must(err)
	defer tx.Rollback()
	var writer int
	must(tx.QueryRowContext(ctx, "UPDATE orders SET status='PAID' WHERE id=104 RETURNING pg_backend_pid()").Scan(&writer))
	var q QueryRower = db
	method := "db"
	if useTx {
		q = tx
		method = "tx"
	}

	count := func() int {
		b, e := os.ReadFile(logPath)
		must(e)
		return strings.Count(string(b), "/* receipt */")
	}
	logged := count()
	before := db.Stats()
	child, stop := context.WithTimeout(ctx, 500*time.Millisecond)
	reader, status, err := receipt(child, q, 104)
	stop()
	after := db.Stats()
	waits := after.WaitCount - before.WaitCount
	duration := (after.WaitDuration - before.WaitDuration).Round(time.Millisecond)
	action := "COMMIT"
	if err != nil {
		if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
			panic(err)
		}
		status = "TIMEOUT"
		action = "ROLLBACK"
		must(tx.Rollback())
	} else {
		must(tx.Commit())
	}
	var final string
	must(db.QueryRowContext(ctx, "SELECT status FROM orders WHERE id=104").Scan(&final))
	statements := count() - logged
	fmt.Printf("max=%d via=%s writer=%d reader=%d read=%s waits=%d wait=%s receiptSQL=%d %s final=%s\n",
		limit, method, writer, reader, status, waits, duration, statements, action, final)
	if useTx {
		if reader != writer || status != "PAID" || waits != 0 || statements != 1 || final != "PAID" {
			panic("same transaction")
		}
	} else if limit == 1 {
		if status != "TIMEOUT" || waits != 1 || statements != 0 || final != "PENDING" {
			panic("pool wait")
		}
	} else if reader == writer || status != "PENDING" || waits != 0 || statements != 1 || final != "PAID" {
		panic("separate transaction")
	}
}

func main() {
	dir, err := os.MkdirTemp("/tmp", "txpool-")
	must(err)
	data := filepath.Join(dir, "pgdata")
	logPath := filepath.Join(dir, "postgres.log")
	run("initdb", "-D", data, "-U", "lab", "--auth-local=trust", "--auth-host=reject", "--no-locale", "-E", "UTF8")
	run("pg_ctl", "-D", data, "-l", logPath, "-o", "-k "+dir+" -p 5432 -c listen_addresses='' -c log_statement=all", "-w", "start")
	defer func() {
		run("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")
		must(os.RemoveAll(dir))
	}()
	dsn := "host=" + dir + " port=5432 dbname=postgres user=lab sslmode=disable"
	for _, test := range []struct {
		limit int
		useTx bool
	}{{1, false}, {2, false}, {2, true}, {1, true}} {
		check(dsn, logPath, test.limit, test.useTx)
	}
}
