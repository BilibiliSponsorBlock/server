package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/lib/pq"
	"slices"
	"strconv"
	"strings"
	"time"
)

func tableName(t string) string {
	if !slices.Contains(businessTables, t) {
		must(errors.New("invalid mirror table"))
	}
	schema, n, _ := strings.Cut(t, ".")
	return schema + "." + pq.QuoteIdentifier(n)
}
func state(ctx context.Context, d executor, k string) any {
	return one(ctx, d, "SELECT value FROM private.mirror_state WHERE key=$1", k)["value"]
}
func store(ctx context.Context, d executor, k string, v any) {
	exec(ctx, d, `INSERT INTO private.mirror_state(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, string(encode(v)))
}
func sequence(v any) int64 {
	if v == nil {
		return 0
	}
	n, e := strconv.ParseInt(text(v), 10, 64)
	must(e)
	return n
}

type schemaVersions struct {
	Public  string `json:"public"`
	Private string `json:"private"`
}

func versions() schemaVersions { return schemaVersions{"47", "22"} }
func (m *mirrorService) setup() error {
	return guard(func() error {
		ctx := m.s.ctx
		c := m.s.C
		tx, e := m.s.db.BeginTx(ctx, nil)
		must(e)
		defer tx.Rollback()
		exec(ctx, tx, `SELECT pg_advisory_xact_lock(76143001)`)
		m.keys = map[string][]string{}
		for _, t := range businessTables {
			table := tableName(t)
			if !c.Mirror.Enabled {
				exec(ctx, tx, `DROP TRIGGER IF EXISTS mirror_capture ON `+table+`;DROP TRIGGER IF EXISTS mirror_capture_truncate ON `+table)
				continue
			}
			args := []string{}
			for _, k := range rows(ctx, tx, `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey) WHERE i.indrelid=$1::regclass AND i.indisprimary ORDER BY array_position(i.indkey,a.attnum)`, table) {
				m.keys[t] = append(m.keys[t], str(k, "attname"))
				args = append(args, pq.QuoteLiteral(str(k, "attname")))
			}
			if len(args) == 0 {
				return fmt.Errorf("missing PK for %s", t)
			}
			if one(ctx, tx, `SELECT 1 FROM pg_trigger WHERE tgrelid=$1::regclass AND tgname='mirror_capture' AND tgnargs>0`, table) == nil {
				exec(ctx, tx, `DROP TRIGGER IF EXISTS mirror_capture ON `+table+`;DROP TRIGGER IF EXISTS mirror_capture_truncate ON `+table+`;CREATE TRIGGER mirror_capture AFTER INSERT OR UPDATE OR DELETE ON `+table+` FOR EACH ROW EXECUTE FUNCTION private.mirror_capture_change(`+strings.Join(args, ",")+`);CREATE TRIGGER mirror_capture_truncate AFTER TRUNCATE ON `+table+` FOR EACH STATEMENT EXECUTE FUNCTION private.mirror_capture_change()`)
			}
		}
		if c.Mode != "mirror" && state(ctx, tx, "historyIncomplete") == true {
			m.s.C.ContributionStats.Enabled = false
		}
		if !c.Mirror.Enabled {
			store(ctx, tx, "captureDisabled", true)
			return tx.Commit()
		}
		last := state(ctx, tx, "lastRole")
		rep, _ := state(ctx, tx, "replica").(M)
		promote := last == "mirror" && c.Mode == "production"
		if promote && rep["ready"] != true {
			return errors.New("cannot promote incomplete mirror")
		}
		if state(ctx, tx, "captureDisabled") == true || promote {
			exec(ctx, tx, `TRUNCATE private.mirror_capture,private.mirror_log`)
			store(ctx, tx, "epoch", uuid())
			store(ctx, tx, "published", "0")
			store(ctx, tx, "logFloor", "0")
			store(ctx, tx, "snapshot", nil)
			store(ctx, tx, "requiresSnapshot", false)
		}
		store(ctx, tx, "captureDisabled", false)
		store(ctx, tx, "nodeID", m.node.ID)
		if c.Mode == "mirror" {
			if last != "mirror" {
				store(ctx, tx, "replica", nil)
			} else if rep["ready"] == true {
				m.ready.Store(true)
			}
			store(ctx, tx, "lastRole", "mirror")
			store(ctx, tx, "historyIncomplete", true)
		} else {
			if state(ctx, tx, "epoch") == nil {
				store(ctx, tx, "epoch", uuid())
			}
			if promote {
				exec(ctx, tx, resetSequences())
				exec(ctx, tx, `UPDATE private.mirror_outbox SET status='queued' WHERE status='accepted'`)
				store(ctx, tx, "promotionPending", true)
			}
			store(ctx, tx, "lastRole", "primary")
		}
		return tx.Commit()
	})
}
func (m *mirrorService) match(t, parameter string) string {
	keys := m.keys[t]
	if len(keys) == 0 {
		must(errors.New("unknown replication key"))
	}
	a := []string{}
	for _, k := range keys {
		col := pq.QuoteIdentifier(k)
		a = append(a, "t."+col+"=(jsonb_populate_record(NULL::"+tableName(t)+","+parameter+"::jsonb))."+col)
	}
	return strings.Join(a, " AND ")
}

type counterDelta struct {
	UUID  string `json:"uuid"`
	Delta string `json:"delta"`
	ID    string `json:"id"`
}
type change struct {
	Table   string         `json:"table"`
	Action  string         `json:"action"`
	Old     *string        `json:"old"`
	Row     *string        `json:"row"`
	Through string         `json:"through,omitempty"`
	Views   []counterDelta `json:"views,omitempty"`
}
type capturedTx struct {
	keys    map[string]bool
	changes []*change
	views   *change
}

func (m *mirrorService) publish(ctx context.Context) (count int, err error) {
	err = guard(func() error {
		conn, e := m.s.db.Conn(ctx)
		must(e)
		defer conn.Close()
		if one(ctx, conn, `SELECT pg_try_advisory_lock(76143001) AS locked`)["locked"] != true {
			return nil
		}
		defer conn.ExecContext(context.Background(), "SELECT pg_advisory_unlock(76143001)")
		tx, e := conn.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
		must(e)
		defer tx.Rollback()
		seq := sequence(state(ctx, tx, "published"))
		items := rows(ctx, tx, `WITH pending AS (SELECT transaction_id,min(id) first_id FROM private.mirror_capture GROUP BY transaction_id ORDER BY min(id) LIMIT 500) SELECT c.* FROM pending p JOIN private.mirror_capture c USING(transaction_id) ORDER BY p.first_id,c.id`)
		ids := []string{}
		groups := map[string]*capturedTx{}
		lookups := map[string]map[string]*change{}
		for _, r := range items {
			id, t := str(r, "transaction_id"), str(r, "table_name")
			tableName(t)
			g := groups[id]
			if g == nil {
				g = &capturedTx{keys: map[string]bool{}, changes: []*change{}}
				groups[id] = g
				ids = append(ids, id)
			}
			switch r["action"] {
			case "TRUNCATE":
				store(ctx, tx, "requiresSnapshot", true)
				continue
			case "VIEWS":
				if g.views == nil {
					g.views = &change{Table: t, Action: "VIEWS"}
				}
				g.views.Views = append(g.views.Views, counterDelta{str(r, "view_uuid"), str(r, "view_delta"), str(r, "id")})
				continue
			}
			if lookups[t] == nil {
				lookups[t] = map[string]*change{}
			}
			for _, k := range []string{str(r, "old_row"), str(r, "new_row")} {
				if k == "" || g.keys[t+k] {
					continue
				}
				g.keys[t+k] = true
				if lookups[t][k] == nil {
					lookups[t][k] = &change{Table: t, Action: "DELETE", Old: &k}
				}
				g.changes = append(g.changes, lookups[t][k])
			}
		}
		for t, lookup := range lookups {
			keys := []string{}
			for k := range lookup {
				keys = append(keys, k)
			}
			through := ""
			if t == "public.sponsorTimes" {
				through = `,(SELECT max(id)::text FROM private.mirror_capture WHERE view_uuid=k.data::jsonb->>'UUID') AS through`
			}
			for _, r := range rows(ctx, tx, `SELECT k.data,to_jsonb(t)::text AS row `+through+` FROM unnest($1::text[]) k(data) LEFT JOIN `+tableName(t)+` t ON `+m.match(t, "k.data"), pq.Array(keys)) {
				ch := lookup[str(r, "data")]
				if jsonRow := str(r, "row"); jsonRow != "" && jsonRow != "null" {
					ch.Action = "UPDATE"
					ch.Row = &jsonRow
				}
				ch.Through = str(r, "through")
			}
		}
		if len(ids) > 0 {
			seqs := []int64{}
			payloads, digests := []string{}, []string{}
			for _, id := range ids {
				g := groups[id]
				if g.views != nil {
					g.changes = append(g.changes, g.views)
				}
				body := string(encode(g.changes))
				seq++
				seqs = append(seqs, seq)
				payloads = append(payloads, body)
				digests = append(digests, sha(body))
			}
			exec(ctx, tx, `INSERT INTO private.mirror_log(sequence,transaction_id,payload,digest) SELECT * FROM unnest($1::bigint[],$2::text[],$3::text[],$4::text[])`, pq.Array(seqs), pq.Array(ids), pq.Array(payloads), pq.Array(digests))
			exec(ctx, tx, `DELETE FROM private.mirror_capture WHERE transaction_id=ANY($1::text[])`, pq.Array(ids))
			store(ctx, tx, "published", text(seq))
		}
		count = len(ids)
		return tx.Commit()
	})
	return
}
func (m *mirrorService) apply(ctx context.Context, epoch, seq, id, payload, digest string) error {
	return guard(func() error {
		if sha(payload) != digest {
			return errors.New("bad incremental checksum")
		}
		var changes []change
		must(json.Unmarshal([]byte(payload), &changes))
		tx, e := m.s.db.BeginTx(ctx, nil)
		must(e)
		defer tx.Rollback()
		exec(ctx, tx, "SELECT pg_advisory_xact_lock(76143002)")
		st, _ := one(ctx, tx, `SELECT value FROM private.mirror_state WHERE key='replica' FOR UPDATE`)["value"].(M)
		if st["epoch"] != epoch {
			return errors.New("epoch mismatch")
		}
		current := sequence(st["cursor"])
		if sequence(seq) <= current {
			return nil
		}
		if sequence(seq) != current+1 {
			return errors.New("sequence gap")
		}
		exec(ctx, tx, `SET LOCAL bsb.replication_apply='on'`)
		included := stringList(st["includedTransactions"])
		invalidate := []string{}
		if !slices.Contains(included, id) {
			for _, ch := range changes {
				t := tableName(ch.Table)
				if ch.Action == "VIEWS" {
					if ch.Table != "public.sponsorTimes" || len(ch.Views) == 0 {
						return errors.New("invalid delta")
					}
					for _, d := range ch.Views {
						if d.UUID == "" || sequence(d.ID) <= 0 || sequence(d.Delta) == 0 {
							return errors.New("invalid counter")
						}
					}
					var ok bool
					var changed pq.StringArray
					must(tx.QueryRowContext(ctx, query("applyCounters"), string(encode(ch.Views))).Scan(&ok, &changed))
					if !ok {
						return errors.New("missing counter baseline")
					}
					for _, u := range changed {
						invalidate = append(invalidate, "go:rep:"+u)
					}
					continue
				}
				if ch.Old == nil || ch.Action != "UPDATE" && ch.Action != "DELETE" {
					return errors.New("invalid replication change")
				}
				var key M
				must(json.Unmarshal([]byte(*ch.Old), &key))
				if strings.HasSuffix(ch.Table, ".config") && key["key"] == "version" {
					return errors.New("version change rejected")
				}
				old := one(ctx, tx, `SELECT * FROM `+t+` t WHERE `+m.match(ch.Table, "$1"), *ch.Old)
				invalidate = append(invalidate, m.keysFor(old)...)
				if ch.Through != "" && ch.Table == "public.sponsorTimes" {
					exec(ctx, tx, `INSERT INTO private.mirror_view_fence VALUES ($1,$2) ON CONFLICT(uuid) DO UPDATE SET through_id=greatest(mirror_view_fence.through_id,excluded.through_id)`, key["UUID"], ch.Through)
				}
				if ch.Row == nil {
					exec(ctx, tx, `DELETE FROM `+t+` t WHERE `+m.match(ch.Table, "$1"), *ch.Old)
					continue
				}
				var data M
				must(json.Unmarshal([]byte(*ch.Row), &data))
				if strings.HasSuffix(ch.Table, ".config") && data["key"] == "version" {
					return errors.New("invalid config change")
				}
				keys := []string{}
				for _, k := range m.keys[ch.Table] {
					keys = append(keys, pq.QuoteIdentifier(k))
				}
				set := []string{}
				for k := range data {
					if !slices.Contains(m.keys[ch.Table], k) {
						col := pq.QuoteIdentifier(k)
						set = append(set, col+"=excluded."+col)
					}
				}
				if len(set) == 0 {
					set = append(set, keys[0]+"=excluded."+keys[0])
				}
				r := one(ctx, tx, `INSERT INTO `+t+` AS t SELECT * FROM jsonb_populate_record(NULL::`+t+`,$1::jsonb) WHERE true ON CONFLICT (`+strings.Join(keys, ",")+`) DO UPDATE SET `+strings.Join(set, ",")+` RETURNING to_jsonb(t)::text AS row`, *ch.Row)
				if r["row"] != *ch.Row {
					return errors.New("applied row checksum mismatch")
				}
				invalidate = append(invalidate, m.keysFor(data)...)
			}
		}
		st["includedTransactions"] = slices.DeleteFunc(included, func(k string) bool { return k == id })
		st["cursor"] = seq
		store(ctx, tx, "replica", st)
		must(tx.Commit())
		m.s.invalidate(invalidate...)
		return nil
	})
}
func (m *mirrorService) keysFor(r M) []string {
	a := []string{}
	for _, k := range []string{"bvID", "videoID"} {
		if id := str(r, k); id != "" {
			a = append(a, m.s.videoKeys(id)...)
			a = append(a, "go:detail:"+id)
		}
	}
	if u := str(r, "userID"); u != "" {
		a = append(a, "go:rep:"+u)
	}
	return a
}
func (m *mirrorService) expire(ctx context.Context) error {
	return guard(func() error {
		tx, e := m.s.db.BeginTx(ctx, nil)
		must(e)
		defer tx.Rollback()
		exec(ctx, tx, `SELECT pg_advisory_xact_lock(76143001)`)
		r := one(ctx, tx, `WITH gone AS (DELETE FROM private.mirror_log WHERE sequence IN (SELECT sequence FROM private.mirror_log WHERE created_at < now()-($1 * interval '1 day') ORDER BY sequence LIMIT 5000) RETURNING sequence) SELECT max(sequence)::text AS floor FROM gone`, m.s.C.Mirror.LogDays)
		if r["floor"] != nil {
			store(ctx, tx, "logFloor", r["floor"])
		}
		return tx.Commit()
	})
}
func (m *mirrorService) publisher() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	next := time.Now().Add(time.Minute)
	for {
		select {
		case <-m.s.ctx.Done():
			return
		case <-t.C:
		case <-m.publishNow:
		}
		err := guard(func() error {
			if state(m.s.ctx, m.s.db, "promotionPending") == true {
				if e := m.drain(m.s.ctx, true); e != nil {
					return e
				}
			}
			_, e := m.publish(m.s.ctx)
			if e != nil {
				return e
			}
			if state(m.s.ctx, m.s.db, "requiresSnapshot") == true {
				m.scheduleBackup()
			}
			if time.Now().After(next) {
				next = time.Now().Add(time.Minute)
				return m.expire(m.s.ctx)
			}
			return nil
		})
		if err != nil {
			m.failed(err)
			select {
			case <-time.After(5 * time.Second):
			case <-m.s.ctx.Done():
				return
			}
		}
	}
}
