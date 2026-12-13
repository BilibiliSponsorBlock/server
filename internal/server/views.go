package server

import (
	"context"
	"database/sql"
	"errors"
	"github.com/lib/pq"
	"math"
	"sync/atomic"
	"time"
)

type report struct {
	id   string
	at   int64
	done chan error
}
type viewQueue struct {
	s                                                       *Server
	queue                                                   chan report
	pending, committed, failed, rejected, batches, duration atomic.Int64
}

func newViewQueue(s *Server) *viewQueue {
	v := &viewQueue{s: s, queue: make(chan report, s.C.Statistics.MaxPendingEvents)}
	cfg := s.C.Statistics
	interval := time.Duration(cfg.FlushIntervalMs) * time.Millisecond
	s.run(func() { v.run(cfg.MaxBatchEvents, interval) })
	return v
}
func (v *viewQueue) info() M {
	return M{"pending": v.pending.Load(), "committed": v.committed.Load(), "failed": v.failed.Load(), "rejected": v.rejected.Load(), "batches": v.batches.Load(), "lastDurationMs": v.duration.Load()}
}
func (v *viewQueue) run(batchSize int, interval time.Duration) {
	for {
		var first report
		select {
		case first = <-v.queue:
		case <-v.s.ctx.Done():
			if len(v.queue) == 0 {
				return
			}
			first = <-v.queue
		}
		batch := []report{first}
		timer := time.NewTimer(interval)
	collect:
		for len(batch) < batchSize {
			select {
			case item := <-v.queue:
				batch = append(batch, item)
			case <-timer.C:
				break collect
			case <-v.s.ctx.Done():
				break collect
			}
		}
		timer.Stop()
		start := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
		e := guard(func() error {
			tx, e := v.s.privateDB.BeginTx(ctx, nil)
			if e != nil {
				return e
			}
			defer tx.Rollback()
			exec(ctx, tx, "SET LOCAL lock_timeout='2s';SET LOCAL statement_timeout='5s'")
			changed := writeViews(ctx, tx, batch, v.s.C.MaxRewardTimePerSegmentInSeconds)
			if e = tx.Commit(); e == nil {
				v.s.invalidate(changed...)
			}
			return e
		})
		cancel()
		v.batches.Add(1)
		v.duration.Store(time.Since(start).Milliseconds())
		n := int64(len(batch))
		v.pending.Add(-n)
		if e == nil {
			v.committed.Add(n)
		} else {
			v.failed.Add(n)
		}
		for _, item := range batch {
			item.done <- e
		}
	}
}
func (q *request) view() result {
	key, valid := q.val("UUID").(string)
	if !valid || key == "" {
		return status(400)
	}
	r := report{key, q.now, make(chan error, 1)}
	if q.reports != nil {
		*q.reports = append(*q.reports, r)
		return status(200)
	}
	if q.replay || !q.C.Statistics.BatchWriteEnabled {
		return q.transaction(func() result {
			changed := writeViews(q.ctx, q.d.(*sql.Tx), []report{r}, q.C.MaxRewardTimePerSegmentInSeconds)
			q.after = append(q.after, func() { q.invalidate(changed...) })
			return status(200)
		})
	}
	v := q.views
	if v.pending.Add(1) > int64(cap(v.queue)) {
		v.pending.Add(-1)
		v.rejected.Add(1)
		q.w.Header().Set("Retry-After", "1")
		return status(503)
	}
	select {
	case v.queue <- r:
	case <-q.ctx.Done():
		v.pending.Add(-1)
		return status(503)
	}
	select {
	case e := <-r.done:
		if e != nil && !errors.Is(e, context.Canceled) {
			return status(500)
		}
		if e != nil {
			return status(503)
		}
		return status(200)
	case <-q.ctx.Done():
		return status(503)
	}
}
func writeViews(ctx context.Context, tx *sql.Tx, batch []report, capSeconds float64) []string {
	type day struct{ n, at int64 }
	groups := map[string]map[string]day{}
	for _, r := range batch {
		d := dayOf(r.at)
		if groups[r.id] == nil {
			groups[r.id] = map[string]day{}
		}
		a := groups[r.id][d]
		a.n++
		a.at = max(a.at, r.at)
		groups[r.id][d] = a
	}
	if len(groups) == 0 {
		return nil
	}
	ids := []string{}
	ns := []int64{}
	for k, days := range groups {
		var n int64
		for _, a := range days {
			n += a.n
		}
		ids = append(ids, k)
		ns = append(ns, n)
	}
	changed := []string{}
	var cols [6][]string
	var counts, saved, updated []int64
	for _, r := range rows(ctx, tx, query("views"), pq.Array(ids), pq.Array(ns)) {
		if r["crossed"] == true {
			changed = append(changed, "go:rep:"+str(r, "userID"))
		}
		if r["actionType"] != "skip" {
			continue
		}
		sec := num(r["endTime"]) - num(r["startTime"])
		if math.IsNaN(sec) || math.IsInf(sec, 0) {
			sec = 0
		}
		ms := int64(math.Round(max(0, min(capSeconds, sec)) * 1000))
		for date, a := range groups[str(r, "UUID")] {
			for i, k := range []string{date, str(r, "service"), str(r, "UUID"), str(r, "userID"), str(r, "category"), "skip"} {
				cols[i] = append(cols[i], k)
			}
			counts = append(counts, a.n)
			saved = append(saved, a.n*ms)
			updated = append(updated, a.at)
		}
	}
	if len(counts) > 0 {
		exec(ctx, tx, query("daily"), pq.Array(cols[0]), pq.Array(cols[1]), pq.Array(cols[2]), pq.Array(cols[3]), pq.Array(cols[4]), pq.Array(cols[5]), pq.Array(counts), pq.Array(saved), pq.Array(updated))
	}
	return changed
}
