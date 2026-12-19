package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"time"

	"github.com/lib/pq"
)

var kinds = map[string]string{"skipsegments": "skipSegments", "voteonsponsortime": "voteOnSponsorTime", "viewedvideosponsortime": "viewedVideoSponsorTime", "setusername": "setUsername", "portvideo": "portVideo", "voteport": "votePort", "updateportedsegments": "updatePortedSegments"}

const mirrorReplayDays = 30
const maxUploadBatch = 50 // Protocol v3 limit, independent of local batching preferences.

type operation struct {
	ID       string `json:"id"`
	Kind     string `json:"kind"`
	Received int64  `json:"receivedAt"`
	Query    M      `json:"query"`
	Body     M      `json:"body"`
	IP       string `json:"ip"`
	Agent    string `json:"userAgent"`
}
type receipt struct {
	ID     string `json:"id"`
	Status int    `json:"status"`
	Body   any    `json:"body"`
}
type forwarded struct {
	op   operation
	done chan receipt
}

func (m *mirrorService) forward(q *request) result {
	kind := kinds[q.name]
	if q.r.Method != "POST" && !(q.r.Method == "GET" && (q.name == "voteonsponsortime" || q.name == "viewedvideosponsortime")) {
		return status(405)
	}
	if kind == "" || q.has("adminUserID") {
		return status(403)
	}
	query := M{}
	for k, v := range q.query {
		if len(v) == 1 {
			query[k] = v[0]
		} else {
			query[k] = v
		}
	}
	op := operation{uuid(), kind, q.now, query, q.body, q.ip, q.r.UserAgent()}
	if len(op.Agent) > 1024 {
		op.Agent = op.Agent[:1024]
	}
	if len(encode(op))+64 > q.C.Mirror.RequestMaxBytes {
		return status(413)
	}
	var got receipt
	view := q.name == "viewedvideosponsortime"
	if view {
		pending := forwarded{op, make(chan receipt, 1)}
		select {
		case m.uploads <- pending:
		default:
			m.uploadStats.rejected.Add(1)
			return status(503)
		}
		select {
		case got = <-pending.done:
		case <-q.ctx.Done():
			return status(503)
		}
	} else {
		list, e := m.send(q.ctx, []operation{op}, false)
		if e == nil && len(list) == 1 {
			got = list[0]
		}
	}
	if got.ID != op.ID || got.Status < 100 || got.Status >= 500 {
		return problem(503, "Primary write could not be confirmed")
	}
	if got.Status < 400 {
		q.w.Header().Set("X-Mirror-Write-Status", "forwarded")
		q.w.Header().Set("X-Mirror-Operation-ID", op.ID)
		if !view {
			signal(m.syncNow)
		}
	}
	return result{got.Status, got.Body}
}
func (m *mirrorService) send(ctx context.Context, ops any, views bool) ([]receipt, error) {
	var r struct{ Results []receipt }
	payload := M{"operations": ops, "viewBatch": views}
	e := m.primary(ctx, "upload", payload, &r)
	if e == upstreamError(403) {
		if _, err := m.report(ctx); err == nil {
			e = m.primary(ctx, "upload", payload, &r)
		}
	}
	return r.Results, e
}
func (m *mirrorService) forwardLoop() {
	ctx := m.s.ctx
	for {
		var f forwarded
		select {
		case <-ctx.Done():
			return
		case f = <-m.uploads:
		}
		batch := []forwarded{f}
		timer := time.NewTimer(time.Duration(m.s.C.Mirror.UploadFlushIntervalMs) * time.Millisecond)
	collect:
		for len(batch) < m.s.C.Mirror.UploadBatchSize {
			select {
			case x := <-m.uploads:
				batch = append(batch, x)
			case <-timer.C:
				break collect
			case <-ctx.Done():
				timer.Stop()
				return
			}
		}
		timer.Stop()
		for len(batch) > 0 {
			ops := []operation{}
			size := 40
			for _, x := range batch {
				size += len(encode(x.op)) + 1
				if size > m.s.C.Mirror.RequestMaxBytes {
					break
				}
				ops = append(ops, x.op)
			}
			if len(ops) == 0 {
				batch[0].done <- receipt{}
				batch = batch[1:]
				continue
			}
			started := time.Now()
			ls, e := m.send(ctx, ops, true)
			st := &m.uploadStats
			st.durationMs.Store(time.Since(started).Milliseconds())
			st.events.Add(int64(len(ops)))
			st.batches.Add(1)
			success := true
			for i := range ops {
				var r receipt
				if e == nil && len(ls) > i {
					r = ls[i]
				}
				if r.ID != ops[i].ID || r.Status < 200 || r.Status >= 300 {
					success = false
				}
				batch[i].done <- r
			}
			if success {
				st.lastSuccess.Store(time.Now().UnixMilli())
			} else {
				st.failed.Add(1)
			}
			batch = batch[len(ops):]
		}
	}
}
func (m *mirrorService) upload(q *request, node string) result {
	q.name = "mirrorupload"
	if !q.allow(Limit{WindowMs: 60000, Max: 300}) {
		return status(429)
	}
	var body struct {
		Operations []json.RawMessage
		ViewBatch  bool
	}
	if json.Unmarshal(q.raw, &body) != nil || body.Operations == nil || len(body.Operations) > maxUploadBatch {
		return status(400)
	}
	results := []receipt{}
	if body.ViewBatch {
		results = m.replay(q.ctx, node, body.Operations, true)
	} else {
		for _, v := range body.Operations {
			r := m.replay(q.ctx, node, []json.RawMessage{v}, false)[0]
			results = append(results, r)
			if r.Status >= 500 || r.Status == 429 {
				break
			}
		}
		signal(m.publishNow)
	}
	return ok(M{"results": results})
}
func (m *mirrorService) replay(ctx context.Context, node string, ops []json.RawMessage, views bool) []receipt {
	results := []receipt{}
	effects := []func(){}
	reports := []report{}
	now := time.Now().UnixMilli()
	// Decode before acquiring a database connection. Include freshly staged IDs in
	// known so duplicate operations in one upload cannot be counted twice.
	parsed := make([]operation, len(ops))
	ids := []string{}
	for i, raw := range ops {
		d := json.NewDecoder(bytes.NewReader(raw))
		d.UseNumber()
		if d.Decode(&parsed[i]) != nil {
			parsed[i] = operation{}
			continue
		}
		if uuidPattern.MatchString(parsed[i].ID) {
			ids = append(ids, parsed[i].ID)
		}
	}
	started := time.Now()
	tx, e := m.s.db.BeginTx(ctx, nil)
	must(e)
	defer tx.Rollback()
	exec(ctx, tx, "SET LOCAL lock_timeout='2s';SET LOCAL statement_timeout='5s'")
	// Both receipt tables share one operation ID namespace. Sort the actual
	// lock keys so overlapping batches acquire locks in the same order.
	exec(ctx, tx, `SELECT pg_advisory_xact_lock(lock_id) FROM (
  SELECT DISTINCT hashtextextended($1::text || ':' || op::text,0) AS lock_id
  FROM unnest($2::uuid[]) AS ids(op) ORDER BY lock_id
 ) ordered`, node, pq.Array(ids))
	known := map[string]M{}
	for _, row := range rows(ctx, tx, `SELECT operation_id::text,digest,result FROM private.mirror_operation_receipts
        WHERE node_id=$1 AND operation_id=ANY($2::uuid[])
        UNION ALL SELECT operation_id::text,digest,result FROM private.statistics_view_receipts
        WHERE node_id=$1 AND operation_id=ANY($2::uuid[])`, node, pq.Array(ids)) {
		known[str(row, "operation_id")] = row
	}
	var receiptIDs, digests, outcomes pq.StringArray
	for i, op := range parsed {
		name := strings.ToLower(op.Kind)
		_, adminQ := op.Query["adminUserID"]
		_, adminB := op.Body["adminUserID"]
		if !uuidPattern.MatchString(op.ID) || kinds[name] == "" || kinds[name] != op.Kind || views && name != "viewedvideosponsortime" || op.Received < now-mirrorReplayDays*dayMS || op.Received > now+300000 || adminQ || adminB || op.Query == nil || op.Body == nil || len(op.IP) > 64 || len(op.Agent) > 1024 {
			results = append(results, receipt{op.ID, 400, "Invalid mirror operation"})
			continue
		}
		digest := sha(string(ops[i]))
		old := known[op.ID]
		if old != nil {
			r := receipt{op.ID, 409, "Operation ID payload mismatch"}
			if old["digest"] == digest {
				must(json.Unmarshal([]byte(str(old, "result")), &r))
				r.ID = op.ID
			}
			results = append(results, r)
			continue
		}
		req := httptest.NewRequestWithContext(ctx, "POST", "/api/"+op.Kind, nil)
		req.Header.Set("User-Agent", op.Agent)
		sub := &request{Server: m.s, r: req, w: httptest.NewRecorder(), ctx: ctx, d: tx, query: map[string][]string{}, body: op.Body, ip: op.IP, now: op.Received, name: name, replay: true}
		for k, v := range op.Query {
			if a, ok := v.([]any); ok {
				for _, x := range a {
					sub.query[k] = append(sub.query[k], text(x))
				}
			} else {
				sub.query[k] = []string{text(v)}
			}
		}
		if views {
			sub.reports = &reports
		} else {
			exec(ctx, tx, "SAVEPOINT business")
		}
		res := sub.dispatch()
		if res.code >= 400 && !views {
			exec(ctx, tx, "ROLLBACK TO SAVEPOINT business")
		} else {
			effects = append(effects, sub.after...)
		}
		r := receipt{op.ID, res.code, res.body}
		results = append(results, r)
		if res.code >= 500 || res.code == 429 {
			continue
		}
		outcome := string(encode(M{"status": res.code, "body": res.body}))
		known[op.ID] = M{"digest": digest, "result": outcome}
		receiptIDs = append(receiptIDs, op.ID)
		digests = append(digests, digest)
		outcomes = append(outcomes, outcome)
	}
	changed := writeViews(ctx, tx, reports, m.s.C.MaxRewardTimePerSegmentInSeconds)
	if len(receiptIDs) > 0 {
		table := "private.mirror_operation_receipts"
		if views {
			table = "private.statistics_view_receipts"
		}
		exec(ctx, tx, `INSERT INTO `+table+`(node_id,operation_id,digest,result)
            SELECT $1,* FROM unnest($2::uuid[],$3::text[],$4::text[])`, node, receiptIDs, digests, outcomes)
	}
	must(tx.Commit())
	if views {
		m.lastViewTxMs.Store(time.Since(started).Milliseconds())
	} else {
		m.lastWriteTxMs.Store(time.Since(started).Milliseconds())
	}
	m.s.invalidate(changed...)
	for _, f := range effects {
		f()
	}
	return results
}
