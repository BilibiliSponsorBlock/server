package server

import (
	"context"
	"database/sql"
	"encoding/json"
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

const (
	publicVersion  = 50
	privateVersion = 24
)

func migrate(ctx context.Context, db *sql.DB, c Config) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	do := func(query string) error { _, err := tx.ExecContext(ctx, query); return err }
	if err := do("SELECT pg_advisory_xact_lock(76143009)"); err != nil {
		return err
	}
	var missingPublic, missingPrivate bool
	if err := tx.QueryRowContext(ctx, `SELECT to_regclass('public.config') IS NULL,
		to_regclass('private.config') IS NULL`).Scan(&missingPublic, &missingPrivate); err != nil {
		return err
	}
	if missingPublic != missingPrivate || missingPublic && !c.CreateDatabaseIfNotExist {
		return fmt.Errorf("missing schema configuration (public missing=%t, private missing=%t)", missingPublic, missingPrivate)
	}
	if missingPrivate {
		if err := do("CREATE SCHEMA IF NOT EXISTS private"); err != nil {
			return err
		}
	}
	run := func(name string) error {
		b, err := os.ReadFile(filepath.Join(c.SchemaFolder, name))
		if err != nil {
			return err
		}
		if err := do(integers.ReplaceAllString(string(b), "NUMERIC")); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		return nil
	}
	// Public migrations can also update private replication metadata.
	for _, entry := range []struct {
		schema, prefix  string
		minimum, target int
	}{{"private", "private", 22, privateVersion}, {"public", "sponsorTimes", 47, publicVersion}} {
		if err := do("SET LOCAL search_path=" + entry.schema); err != nil {
			return err
		}
		if missingPublic {
			if err := run("_" + entry.prefix + ".db.sql"); err != nil {
				return err
			}
		}
		var version int
		if err := tx.QueryRowContext(ctx, "SELECT value FROM config WHERE key='version'").Scan(&version); err != nil {
			return fmt.Errorf("read %s schema version: %w", entry.schema, err)
		}
		if version < entry.minimum || version > entry.target {
			return fmt.Errorf("unsupported %s schema %d (supported %d through %d)", entry.schema, version, entry.minimum, entry.target)
		}
		for i := version + 1; i <= entry.target; i++ {
			if err := run(fmt.Sprintf("_upgrade_%s_%d.sql", entry.prefix, i)); err != nil {
				return err
			}
		}
		if err := run("_" + entry.prefix + "_indexes.sql"); err != nil {
			return err
		}
	}
	// Local credentials and operational statistics are outside the snapshot protocol.
	if err := do(`CREATE TABLE IF NOT EXISTS private.rank_totals (
        user_id text COLLATE "C" NOT NULL, category text NOT NULL,
        submissions numeric NOT NULL, skips numeric NOT NULL, saved_ms numeric NOT NULL,
        PRIMARY KEY (user_id, category));
        CREATE INDEX IF NOT EXISTS rank_submissions ON private.rank_totals(category,submissions DESC,user_id);
        CREATE INDEX IF NOT EXISTS rank_skips ON private.rank_totals(category,skips DESC,user_id);
        CREATE INDEX IF NOT EXISTS rank_saved ON private.rank_totals(category,saved_ms DESC,user_id);
        CREATE TABLE IF NOT EXISTS private.admin_owner_summary (
		user_id text PRIMARY KEY, first_ms numeric NOT NULL, segments bigint NOT NULL, valid boolean NOT NULL);
		CREATE TABLE IF NOT EXISTS private.admin_traffic (
		node text NOT NULL, hour_ms bigint NOT NULL, first_ms bigint NOT NULL,
		requests bigint NOT NULL, skips bigint NOT NULL, labels bigint NOT NULL,
		views bigint NOT NULL, submissions bigint NOT NULL, votes bigint NOT NULL,
		PRIMARY KEY (node, hour_ms));
		CREATE TABLE IF NOT EXISTS private.admin_vote_activity (
		hour_ms bigint NOT NULL, user_id text NOT NULL, votes bigint NOT NULL,
		PRIMARY KEY (hour_ms, user_id))`); err != nil {
		return err
	}
	if err := do(`CREATE TABLE IF NOT EXISTS private.admin_credentials (
		role text NOT NULL, id_hash text NOT NULL, salt bytea NOT NULL,
		password_hash bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
		PRIMARY KEY (role, id_hash))`); err != nil {
		return err
	}
	return tx.Commit()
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
