package server

import (
	"bufio"
	"compress/gzip"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"github.com/lib/pq"
	"io"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

func resetSequences() string {
	quoted := []string{}
	for _, t := range businessTables {
		quoted = append(quoted, pq.QuoteLiteral(t))
	}
	return `DO $seq$ DECLARE r record; n bigint; BEGIN FOR r IN SELECT table_schema,table_name,column_name,pg_get_serial_sequence(format('%I.%I',table_schema,table_name),column_name) AS sequence FROM information_schema.columns WHERE table_schema||'.'||table_name=ANY(ARRAY[` + strings.Join(quoted, ",") + `]) LOOP IF r.sequence IS NOT NULL THEN EXECUTE format('SELECT max(%I) FROM %I.%I',r.column_name,r.table_schema,r.table_name) INTO n;PERFORM setval(r.sequence::regclass,GREATEST(COALESCE(n,0),1),COALESCE(n,0)>0);END IF;END LOOP;END $seq$`
}

var copyHeader = regexp.MustCompile(`^COPY (public|private)\."?([A-Za-z_]+)"? \(([^)]+)\) FROM stdin;$`)

func unescape(s string) (any, error) {
	if s == `\N` {
		return nil, nil
	}
	if !strings.Contains(s, `\`) {
		return s, nil
	}
	var b strings.Builder
	for len(s) > 0 {
		if s[0] != '\\' {
			b.WriteByte(s[0])
			s = s[1:]
			continue
		}
		r, _, tail, e := strconv.UnquoteChar(s, '"')
		if e != nil {
			return nil, e
		}
		b.WriteRune(r)
		s = tail
	}
	return b.String(), nil
}

// Import only whitelisted COPY values. Never execute downloaded SQL.
func loadCopy(ctx context.Context, tx *sql.Tx, r io.Reader) error {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 65536), 32<<20)
	var stmt *sql.Stmt
	seen := map[string]bool{}
	var columns int
	for scanner.Scan() {
		line := scanner.Text()
		if stmt == nil {
			if !strings.HasPrefix(line, "COPY ") {
				continue
			}
			h := copyHeader.FindStringSubmatch(line)
			if h == nil {
				return errors.New("unknown COPY format")
			}
			name := h[1] + "." + h[2]
			if !slices.Contains(businessTables, name) || seen[name] {
				return errors.New("invalid backup table")
			}
			seen[name] = true
			cols := strings.Split(h[3], ",")
			columns = len(cols)
			for i, k := range cols {
				cols[i] = strings.Trim(strings.TrimSpace(k), `"`)
			}
			var e error
			stmt, e = tx.PrepareContext(ctx, pq.CopyInSchema(h[1], h[2], cols...))
			if e != nil {
				return e
			}
			continue
		}
		if line == `\.` {
			_, e := stmt.ExecContext(ctx)
			if e = errors.Join(e, stmt.Close()); e != nil {
				return e
			}
			stmt = nil
			continue
		}
		a := strings.Split(line, "\t")
		if len(a) != columns {
			return errors.New("bad COPY column count")
		}
		args := make([]any, columns)
		for i, v := range a {
			x, e := unescape(v)
			if e != nil {
				return e
			}
			args[i] = x
		}
		if _, e := stmt.ExecContext(ctx, args...); e != nil {
			return e
		}
	}
	if e := scanner.Err(); e != nil {
		return e
	}
	if stmt != nil || len(seen) != len(businessTables) {
		return errors.New("missing snapshot data")
	}
	return nil
}
func (m *mirrorService) restore(ctx context.Context, s manifest, file string) error {
	return guard(func() error {
		if !s.valid() {
			return errors.New("incompatible snapshot")
		}
		h, size, e := fileHash(file)
		must(e)
		if h != s.SHA || size != s.Bytes {
			return errors.New("snapshot checksum mismatch")
		}
		f, e := os.Open(file)
		must(e)
		defer f.Close()
		gz, e := gzip.NewReader(f)
		must(e)
		defer gz.Close()
		tx, e := m.s.db.BeginTx(ctx, nil)
		must(e)
		defer tx.Rollback()
		tables := []string{"private.mirror_view_fence"}
		for _, t := range businessTables {
			tables = append(tables, tableName(t))
		}
		exec(ctx, tx, "SET LOCAL bsb.replication_apply='on';TRUNCATE "+strings.Join(tables, ","))
		must(loadCopy(ctx, tx, gz))
		for _, t := range businessTables {
			if string(encode(manifestRow(ctx, tx, t))) != string(encode(s.Tables[t])) {
				return fmt.Errorf("snapshot verification failed: %s", t)
			}
		}
		exec(ctx, tx, resetSequences())
		store(ctx, tx, "replica", M{"epoch": s.Epoch, "cursor": s.Cursor, "ready": false, "includedTransactions": s.Included})
		must(tx.Commit())
		m.s.cache.clear()
		if m.s.redis != nil {
			for _, pattern := range []string{"go:*", "segments.*", "labels.*", "rating.*", "reputation.*", "port.video.*", "user.v1.*", "vip.temp.*", "contributions.*", "community.*", "web.stats.*"} {
				var cursor uint64
				for {
					keys, n, e := m.s.redis.Scan(ctx, cursor, pattern, 128).Result()
					must(e)
					if len(keys) > 0 {
						must(m.s.redis.Unlink(ctx, keys...).Err())
					}
					cursor = n
					if n == 0 {
						break
					}
				}
			}
			m.s.redis.Publish(ctx, "bsb:go:invalidate", "*")
		}
		return nil
	})
}
