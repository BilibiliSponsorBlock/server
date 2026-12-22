package server

import (
	"cmp"
	"context"
	"encoding/json"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"slices"
	"sync"
	"time"
)

const hourMS int64 = 3600000

// Only the fixed counters below enter the hot path. Never retain URLs, IPs or IDs.
type trafficCounts struct {
	requests, skips, labels, views, submissions, votes int64
}

func (c *trafficCounts) add(other trafficCounts) {
	c.requests += other.requests
	c.skips += other.skips
	c.labels += other.labels
	c.views += other.views
	c.submissions += other.submissions
	c.votes += other.votes
}

type trafficShard struct {
	sync.Mutex
	counts map[int64]trafficCounts
}

type nodeTraffic struct {
	shards  [32]trafficShard
	flushMu sync.Mutex
}

func (t *nodeTraffic) record(now int64, method, name string) {
	c := trafficCounts{requests: 1}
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
	t.shards[rand.IntN(len(t.shards))].add(now/hourMS*hourMS, c)
}
func (s *trafficShard) add(hour int64, c trafficCounts) {
	s.Lock()
	defer s.Unlock()
	if s.counts == nil {
		s.counts = make(map[int64]trafficCounts)
	}
	v := s.counts[hour]
	v.add(c)
	s.counts[hour] = v
}
func (t *nodeTraffic) snapshotPending(drain bool) map[int64]trafficCounts {
	out := make(map[int64]trafficCounts)
	for i := range t.shards {
		sh := &t.shards[i]
		sh.Lock()
		for h, c := range sh.counts {
			v := out[h]
			v.add(c)
			out[h] = v
		}
		if drain {
			clear(sh.counts)
		}
		sh.Unlock()
	}
	return out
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
	batch := t.snapshotPending(true)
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
			for k, b := range batch {
				if k >= hour-7*dayMS {
					t.shards[0].add(k, b)
				}
			}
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

func (q *request) readTraffic(start, end int64) []M {
	t := &q.traffic
	t.flushMu.Lock()
	defer t.flushMu.Unlock()
	traffic := q.all(`SELECT hour_ms AS hour,first_ms AS "firstMs",requests,skips,labels,views,submissions,votes
		FROM private.admin_traffic WHERE node=$1 AND hour_ms BETWEEN $2 AND $3 ORDER BY hour_ms`, q.trafficNode(), start, end)
	pending := t.snapshotPending(false)
	if len(pending) == 0 {
		return traffic
	}
	byHour := make(map[int64]M, len(traffic))
	for _, row := range traffic {
		byHour[int64(num(row["hour"]))] = row
	}
	started := q.started.UnixMilli()
	for h, c := range pending {
		if h < start || h > end {
			continue
		}
		row := byHour[h]
		if row == nil {
			row = M{"hour": h, "firstMs": max(h, started)}
			traffic = append(traffic, row)
		}
		for key, n := range map[string]int64{"requests": c.requests, "skips": c.skips, "labels": c.labels, "views": c.views, "submissions": c.submissions, "votes": c.votes} {
			row[key] = int64(num(row[key])) + n
		}
	}
	slices.SortFunc(traffic, func(a, b M) int { return cmp.Compare(num(a["hour"]), num(b["hour"])) })
	return traffic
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
	traffic := q.readTraffic(start, end)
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
