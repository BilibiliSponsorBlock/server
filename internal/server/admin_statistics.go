package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
	"time"
)

const hourMS int64 = 3600000

// Only the fixed counters below enter the hot path. Never retain URLs, IPs or IDs.
type trafficCounts struct {
	requests, skips, labels, views, submissions, votes int64
}

type nodeTraffic struct {
	mu      sync.Mutex
	pending map[int64]trafficCounts
	flushMu sync.Mutex
}

func (t *nodeTraffic) record(now int64, method, name string) {
	hour := now / hourMS * hourMS
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.pending == nil {
		t.pending = make(map[int64]trafficCounts)
	}
	c := t.pending[hour]
	c.requests++
	switch name {
	case "skipsegments":
		if method == http.MethodGet {
			c.skips++
		}
		if method == http.MethodPost {
			c.submissions++
		}
	case "videolabels":
		if method == http.MethodGet {
			c.labels++
		}
	case "videolabels/batch":
		if method == http.MethodPost {
			c.labels++
		}
	case "viewedvideosponsortime":
		if method == http.MethodGet || method == http.MethodPost {
			c.views++
		}
	case "voteonsponsortime", "voteport":
		if method == http.MethodPost || method == http.MethodGet && name == "voteonsponsortime" {
			c.votes++
		}
	}
	t.pending[hour] = c
}

func (s *Server) trafficNode() string {
	if s.C.Mode == "mirror" {
		return "mirror:" + s.mirror.node.ID
	}
	return "primary"
}

// Keep empty hours distinguishable from times when the collector wasn't running.
// Serialize flushes, but never hold the request counter lock during database I/O.
func (s *Server) flushTraffic(ctx context.Context, now int64) error {
	t := &s.traffic
	t.flushMu.Lock()
	defer t.flushMu.Unlock()
	hour := now / hourMS * hourMS
	t.mu.Lock()
	batch := t.pending
	t.pending = make(map[int64]trafficCounts)
	t.mu.Unlock()
	if batch == nil {
		batch = make(map[int64]trafficCounts)
	}
	if _, ok := batch[hour]; !ok {
		batch[hour] = trafficCounts{}
	}
	for h, c := range batch {
		if h < hour-7*dayMS {
			continue
		}
		_, err := s.db.ExecContext(ctx, `INSERT INTO private.admin_traffic AS t
			(node,hour_ms,first_ms,requests,skips,labels,views,submissions,votes)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
			ON CONFLICT (node,hour_ms) DO UPDATE SET first_ms=least(t.first_ms,excluded.first_ms),
			requests=t.requests+excluded.requests, skips=t.skips+excluded.skips, labels=t.labels+excluded.labels,
			views=t.views+excluded.views, submissions=t.submissions+excluded.submissions, votes=t.votes+excluded.votes`,
			s.trafficNode(), h, max(h, s.started.UnixMilli()), c.requests, c.skips, c.labels, c.views, c.submissions, c.votes)
		if err != nil {
			t.mu.Lock()
			for k, b := range batch {
				if k < hour-7*dayMS {
					continue
				}
				p := t.pending[k]
				p.requests += b.requests
				p.skips += b.skips
				p.labels += b.labels
				p.views += b.views
				p.submissions += b.submissions
				p.votes += b.votes
				t.pending[k] = p
			}
			t.mu.Unlock()
			return err
		}
		delete(batch, h)
	}
	return nil
}

func (s *Server) pruneAdminStatistics(ctx context.Context, now int64) error {
	_, err := s.db.ExecContext(ctx, `WITH old AS (DELETE FROM private.admin_traffic WHERE hour_ms < $1)
		DELETE FROM private.admin_vote_activity WHERE hour_ms < $1`, now/hourMS*hourMS-7*dayMS)
	return err
}

func (s *Server) collectTraffic() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	var cleaned int64
	for {
		select {
		case <-s.ctx.Done():
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if err := s.flushTraffic(ctx, time.Now().UnixMilli()); err != nil {
				slog.Warn("final traffic flush failed", "error", err)
			}
			return
		case tick := <-ticker.C:
			now := tick.UnixMilli()
			ctx, cancel := context.WithTimeout(s.ctx, 5*time.Second)
			err := s.flushTraffic(ctx, now)
			if err == nil && now/hourMS != cleaned {
				err = s.pruneAdminStatistics(ctx, now)
				if err == nil {
					cleaned = now / hourMS
				}
			}
			cancel()
			if err != nil && s.ctx.Err() == nil {
				slog.Warn("traffic collection failed", "error", err)
			}
		}
	}
}

// Same transaction as the accepted vote, including forwarded operations. Neither
// a rolled-back vote nor a replay of a committed receipt contributes twice.
func (q *request) recordVote(user string) {
	q.exec(`INSERT INTO private.admin_vote_activity AS a (hour_ms,user_id,votes) VALUES ($1,$2,1)
		ON CONFLICT (hour_ms,user_id) DO UPDATE SET votes=a.votes+1`, q.now/hourMS*hourMS, user)
}

func (q *request) adminStatistics() result {
	hours := 24
	switch q.v("range") {
	case "7d":
		hours = 168
	case "", "24h":
	default:
		return problem(400, "统计范围无效")
	}
	if !q.fields("range") || len(q.query["range"]) > 1 {
		return problem(400, "统计范围无效")
	}
	end := q.now / hourMS * hourMS
	start := end - int64(hours-1)*hourMS
	if err := q.flushTraffic(q.ctx, q.now); err != nil {
		return problem(503, "本节点请求统计暂时不可用")
	}
	traffic := q.all(`SELECT hour_ms AS hour,first_ms AS "firstMs",requests,skips,labels,views,submissions,votes
		FROM private.admin_traffic WHERE node=$1 AND hour_ms BETWEEN $2 AND $3 ORDER BY hour_ms`, q.trafficNode(), start, end)
	data := M{"start": start, "hours": hours, "generatedAt": q.now, "traffic": traffic}
	if q.C.Mode != "mirror" {
		// A single snapshot per range and minute avoids repeating lifetime counts on every refresh.
		key := q.adminIdentity().prefix + "statistics:" + text(hours) + ":" + text(q.now/60000)
		community := q.cached(q.ctx, key, time.Minute, func() []byte {
			return encode(one(q.ctx, q.privateDB, query("adminStatistics"), start, q.now))
		})
		data["community"] = json.RawMessage(community)
	}
	return ok(data)
}
