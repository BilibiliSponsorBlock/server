package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/lib/pq"
)

type M = map[string]any
type executor interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func (d Database) dsn(name string) string {
	u := url.URL{Scheme: "postgres", Host: net.JoinHostPort(d.Host, strconv.Itoa(d.Port)), Path: "/" + name, User: url.UserPassword(d.User, d.Password)}
	q := u.Query()
	q.Set("sslmode", d.SSLMode)
	q.Set("connect_timeout", strconv.Itoa(max(1, d.ConnectionTimeoutMillis/1000)))
	q.Set("application_name", "bsb-go")
	// Send parameterized statements in one parse/bind/execute round trip.
	q.Set("binary_parameters", "yes")
	q.Set("timezone", "UTC")
	u.RawQuery = q.Encode()
	return u.String()
}
func connect(ctx context.Context, c Config) (*sql.DB, error) {
	d := c.Postgres
	if c.CreateDatabaseIfNotExist {
		admin, e := sql.Open("postgres", d.dsn("postgres"))
		if e != nil {
			return nil, e
		}
		defer admin.Close()
		var exists bool
		if e = admin.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1)", d.DB).Scan(&exists); e != nil {
			return nil, e
		}
		if !exists {
			if _, e = admin.ExecContext(ctx, "CREATE DATABASE "+pq.QuoteIdentifier(d.DB)); e != nil {
				return nil, e
			}
		}
	}
	db, e := openPool(d, false)
	if e != nil {
		return nil, e
	}
	if e = migrate(ctx, db, c); e != nil {
		db.Close()
		return nil, e
	}
	return db, nil
}

var integers = regexp.MustCompile(`(?i)integer`)

func migrate(ctx context.Context, db *sql.DB, c Config) error {
	conn, e := db.Conn(ctx)
	if e != nil {
		return e
	}
	defer conn.Close()
	do := func(query string) error { _, err := conn.ExecContext(ctx, query); return err }
	if e = do("SELECT pg_advisory_lock(76143009)"); e != nil {
		return e
	}
	defer conn.ExecContext(context.Background(), "SELECT pg_advisory_unlock(76143009)")
	defer conn.ExecContext(context.Background(), "RESET search_path")
	fresh := false
	for _, entry := range []struct {
		schema, prefix string
		target         int
	}{{"public", "sponsorTimes", 47}, {"private", "private", 22}} {
		var missing bool
		if e = conn.QueryRowContext(ctx, "SELECT to_regclass($1) IS NULL", entry.schema+".config").Scan(&missing); e != nil {
			return e
		}
		if entry.schema == "public" {
			fresh = missing
		}
		if missing && (!fresh || !c.CreateDatabaseIfNotExist) {
			return fmt.Errorf("missing %s schema configuration", entry.schema)
		}
		if missing && entry.schema == "private" {
			if e = do("CREATE SCHEMA IF NOT EXISTS private"); e != nil {
				return e
			}
		}
		if e = do("SET search_path=" + entry.schema); e != nil {
			return e
		}
		run := func(name string) error {
			b, err := os.ReadFile(filepath.Join(c.SchemaFolder, name))
			if err != nil {
				return err
			}
			if err = do(integers.ReplaceAllString(string(b), "NUMERIC")); err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
			return nil
		}
		if missing {
			if e = run("_" + entry.prefix + ".db.sql"); e != nil {
				return e
			}
		}
		var version int
		e = conn.QueryRowContext(ctx, "SELECT value FROM config WHERE key='version'").Scan(&version)
		if e != nil && !(missing && errors.Is(e, sql.ErrNoRows)) {
			return e
		}
		if version > entry.target {
			return fmt.Errorf("unsupported %s schema %d", entry.schema, version)
		}
		for i := version + 1; i <= entry.target; i++ {
			if e = run(fmt.Sprintf("_upgrade_%s_%d.sql", entry.prefix, i)); e != nil {
				return e
			}
		}
		if e = run("_" + entry.prefix + "_indexes.sql"); e != nil {
			return e
		}
	}
	// Local credentials are not part of the replicated schema or snapshot protocol.
	return do(`CREATE TABLE IF NOT EXISTS private.admin_credentials (
		role text NOT NULL, id_hash text NOT NULL, salt bytea NOT NULL,
		password_hash bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
		PRIMARY KEY (role, id_hash))`)
}

// Only raise database errors at the handler boundary. Any open transaction rolls back first.
type dbFailure struct{ error }

func must(e error) {
	if e != nil {
		panic(dbFailure{e})
	}
}
func guard(fn func() error) (err error) {
	defer func() {
		if x := recover(); x != nil {
			if f, ok := x.(dbFailure); ok {
				err = f.error
			} else {
				panic(x)
			}
		}
	}()
	return fn()
}
func rows(ctx context.Context, d executor, q string, args ...any) []M {
	r, e := d.QueryContext(ctx, q, args...)
	must(e)
	defer r.Close()
	names, e := r.Columns()
	must(e)
	cols, e := r.ColumnTypes()
	must(e)
	out := []M{}
	values := make([]any, len(names))
	ptrs := make([]any, len(names))
	for i := range values {
		ptrs[i] = &values[i]
	}
	for r.Next() {
		must(r.Scan(ptrs...))
		m := M{}
		for i, k := range names {
			v := values[i]
			if raw, ok := v.([]byte); ok {
				switch cols[i].DatabaseTypeName() {
				case "NUMERIC", "DECIMAL":
					v = json.Number(raw)
				case "JSON", "JSONB":
					must(json.Unmarshal(raw, &v))
				default:
					v = string(raw)
				}
			}
			m[k] = v
		}
		out = append(out, m)
	}
	must(r.Err())
	return out
}
func one(ctx context.Context, d executor, q string, args ...any) M {
	a := rows(ctx, d, q, args...)
	if len(a) == 0 {
		return nil
	}
	return a[0]
}
func exec(ctx context.Context, d executor, q string, args ...any) int64 {
	res, e := d.ExecContext(ctx, q, args...)
	must(e)
	n, _ := res.RowsAffected()
	return n
}
func text(v any) string {
	switch a := v.(type) {
	case nil:
		return ""
	case string:
		return a
	case []byte:
		return string(a)
	case json.Number:
		return a.String()
	default:
		return fmt.Sprint(a)
	}
}
func num(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int64:
		return float64(n)
	case int:
		return float64(n)
	case bool:
		if n {
			return 1
		}
		return 0
	}
	x, _ := strconv.ParseFloat(text(v), 64)
	return x
}
func str(m M, k string) string { return text(m[k]) }
func pick(m M, names string) M {
	o := M{}
	for _, k := range strings.Fields(names) {
		if v, ok := m[k]; ok {
			o[k] = v
		}
	}
	return o
}
