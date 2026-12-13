package server

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"time"

	"github.com/lib/pq"
)

var kinds = map[string]string{"skipsegments": "skipSegments", "voteonsponsortime": "voteOnSponsorTime", "viewedvideosponsortime": "viewedVideoSponsorTime", "setusername": "setUsername", "portvideo": "portVideo", "voteport": "votePort", "updateportedsegments": "updatePortedSegments"}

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
		timer := time.NewTimer(time.Duration(m.s.C.Statistics.FlushIntervalMs) * time.Millisecond)
	collect:
		for len(batch) < 50 {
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
			ls, e := m.send(ctx, ops, true)
			for i := range ops {
				var r receipt
				if e == nil && len(ls) > i {
					r = ls[i]
				}
				batch[i].done <- r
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
	if json.Unmarshal(q.raw, &body) != nil || body.Operations == nil || len(body.Operations) > 50 {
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
	tx, e := m.s.db.BeginTx(ctx, nil)
	must(e)
	defer tx.Rollback()
	exec(ctx, tx, "SET LOCAL lock_timeout='2s';SET LOCAL statement_timeout='5s'")
	exec(ctx, tx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, node)
	results := []receipt{}
	effects := []func(){}
	reports := []report{}
	now := time.Now().UnixMilli()
	// Resolve all receipts under the node lock. Include freshly staged IDs in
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
		if !uuidPattern.MatchString(op.ID) || kinds[name] == "" || kinds[name] != op.Kind || views && name != "viewedvideosponsortime" || op.Received < now-30*dayMS || op.Received > now+300000 || adminQ || adminB || op.Query == nil || op.Body == nil || len(op.IP) > 64 || len(op.Agent) > 1024 {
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
	m.s.invalidate(changed...)
	for _, f := range effects {
		f()
	}
	return results
}

// Decode old records only for replay. Never write decrypted payloads to storage.
func (m *mirrorService) decodeLegacy(s string) ([]byte, error) {
	if strings.HasPrefix(strings.TrimSpace(s), "{") {
		return []byte(s), nil
	}
	key, e := hex.DecodeString(m.node.Legacy)
	if e != nil || len(key) != 32 {
		return nil, errors.New("legacy queue needs original identity")
	}
	block, e := aes.NewCipher(key)
	if e != nil {
		return nil, e
	}
	a, e := cipher.NewGCM(block)
	if e != nil {
		return nil, e
	}
	b, e := base64.StdEncoding.DecodeString(s)
	if e != nil || len(b) < 28 {
		return nil, errors.New("invalid legacy record")
	}
	return a.Open(nil, b[:12], append(b[28:len(b):len(b)], b[12:28]...), nil)
}
func (m *mirrorService) drain(ctx context.Context, promote bool) error {
	db := m.s.db
	exec(ctx, db, `UPDATE private.mirror_outbox o SET status=CASE WHEN (r.result::jsonb->>'status')::int<400 THEN 'applied' ELSE 'rejected' END,result=r.result::jsonb,payload='',bytes=0 FROM private.mirror_operation_receipts r WHERE o.id=r.operation_id AND r.node_id=$1 AND o.status IN ('queued','accepted')`, m.node.ID)
	ops := []json.RawMessage{}
	size := 48
	for _, item := range rows(ctx, db, `SELECT id::text,payload FROM private.mirror_outbox WHERE status='queued' ORDER BY position LIMIT 50`) {
		b, e := m.decodeLegacy(str(item, "payload"))
		if e != nil {
			return e
		}
		var op operation
		if json.Unmarshal(b, &op) != nil || op.ID != item["id"] {
			return errors.New("invalid outbox identity")
		}
		size += len(b) + 1
		if size > m.s.C.Mirror.RequestMaxBytes {
			if len(ops) == 0 {
				return errors.New("oversized pending operation")
			}
			break
		}
		ops = append(ops, b)
	}
	if len(ops) == 0 {
		if promote {
			store(ctx, db, "promotionPending", false)
		}
		return nil
	}
	var out []receipt
	if promote {
		for _, op := range ops {
			out = append(out, m.replay(ctx, m.node.ID, []json.RawMessage{op}, false)...)
		}
	} else {
		r, e := m.send(ctx, ops, false)
		if e != nil {
			return e
		}
		out = r
	}
	for i, r := range out {
		var op operation
		if i >= len(ops) || json.Unmarshal(ops[i], &op) != nil || op.ID != r.ID {
			return errors.New("invalid receipt")
		}
		if r.Status >= 500 || r.Status == 429 {
			break
		}
		st := "accepted"
		if promote {
			st = "applied"
		}
		if r.Status >= 400 {
			st = "rejected"
		}
		exec(ctx, db, `UPDATE private.mirror_outbox SET status=$1,result=$2,payload=CASE WHEN $1='accepted' THEN payload ELSE '' END,bytes=CASE WHEN $1='accepted' THEN bytes ELSE 0 END WHERE id=$3`, st, string(encode(r)), r.ID)
	}
	return nil
}
