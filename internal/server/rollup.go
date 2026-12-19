package server

import (
	"context"
	"database/sql"
	"github.com/lib/pq"
	"log/slog"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

type statistics struct {
	mu                                  sync.Mutex
	phase                               string
	lastSuccess, errors, lastRows, next int64
	paused                              bool
	readers                             chan struct{}
	overview                            snapshot
	last                                map[string]snapshot
	retry                               map[string]int64
}

func (st *statistics) info() M {
	st.mu.Lock()
	defer st.mu.Unlock()
	return M{"ready": st.phase == "active", "phase": st.phase, "lastSuccess": st.lastSuccess, "lastRows": st.lastRows, "errors": st.errors, "nextAttempt": st.next, "paused": st.paused}
}
func (c Config) rolls() bool {
	return c.Mode == "production" && c.Statistics.RollupEnabled
}
func (c Config) rollupID() string {
	return "owners-v2:rank-v1:" + text(c.MaxRewardTimePerSegmentInSeconds)
}
func (s *Server) configureStats() error {
	if s.C.Mode != "production" && s.C.Mode != "mirror" {
		return nil
	}
	return guard(func() error {
		ctx := s.ctx
		tx, e := s.db.BeginTx(ctx, nil)
		must(e)
		defer tx.Rollback()
		exec(ctx, tx, "SELECT pg_advisory_xact_lock(76143008)")
		for _, table := range []string{`public."sponsorTimes"`, `public."archivedSponsorTimes"`, `public."shadowBannedUsers"`, `private.segment_daily_stats`} {
			exec(ctx, tx, `DROP TRIGGER IF EXISTS stats_dirty ON `+table+`;DROP TRIGGER IF EXISTS stats_reset ON `+table)
			if s.C.rolls() {
				exec(ctx, tx, `CREATE TRIGGER stats_dirty AFTER INSERT OR UPDATE OR DELETE ON `+table+` FOR EACH ROW EXECUTE FUNCTION private.mark_statistics_dirty();CREATE TRIGGER stats_reset AFTER TRUNCATE ON `+table+` FOR EACH STATEMENT EXECUTE FUNCTION private.mark_statistics_dirty()`)
			}
		}
		if !s.C.rolls() {
			exec(ctx, tx, `UPDATE private.statistics_rollup_state SET ready=false,identity=''`)
		}
		return tx.Commit()
	})
}
func (s *Server) rollup(ctx context.Context, now int64) (bool, error) {
	return s.rollupBatch(ctx, now, false)
}

// High load pauses history scans, never the small refreshes of a ready
// dashboard. Recheck phase and identity inside the locked snapshot.
func (s *Server) rollupBatch(ctx context.Context, now int64, busy bool) (more bool, err error) {
	var phase string
	var n int64
	err = guard(func() error {
		tx, e := s.privateDB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
		must(e)
		defer tx.Rollback()
		q := request{Server: s, ctx: ctx, d: tx, now: now}
		q.exec(`SET LOCAL statement_timeout='30s';SET LOCAL lock_timeout='2s'`)
		if q.one(`SELECT pg_try_advisory_xact_lock(76143008) AS ok`)["ok"] != true {
			return nil
		}
		state := q.one(`SELECT phase,identity,ready,page_cursor,seed_until::text FROM private.statistics_rollup_state WHERE id`)
		phase = str(state, "phase")
		cursor := state["page_cursor"]
		size := s.C.Statistics.RollupSeedBatchSize
		id := s.C.rollupID()
		if busy {
			if phase != "active" || state["ready"] != true || state["identity"] != id {
				phase = ""
				return nil
			}
			q.exec(`SET LOCAL statement_timeout='8s';SET LOCAL max_parallel_workers_per_gather=0;SET LOCAL jit=off`)
		}
		if state["identity"] != id {
			q.exec(`TRUNCATE private.rank_totals,private.admin_owner_summary,private.dashboard_daily_stats,private.dashboard_category_stats,private.contributor_daily_stats,private.contributor_daily_category_stats,private.contributor_totals,private.contributor_lifetime,private.dashboard_video_refs`)
			q.exec(`INSERT INTO private.statistics_rollup_state(id,identity,ready,phase) VALUES(true,$1,false,'owners') ON CONFLICT(id) DO UPDATE SET identity=excluded.identity,ready=false,refreshed_at=0,phase='owners',page_cursor=NULL,seed_until=NULL`, id)
			phase = "owners"
			more = true
			return tx.Commit()
		}
		switch phase {
		case "owners", "videos":
			where := func(k string) string {
				if cursor == nil {
					return ""
				}
				return "WHERE " + k + " > $2"
			}
			args := []any{size}
			if cursor != nil {
				args = append(args, cursor)
			}
			var page M
			if phase == "owners" {
				page = q.one(`WITH page AS MATERIALIZED ((SELECT DISTINCT "userID" AS owner FROM public."sponsorTimes" `+where(`"userID"`)+` ORDER BY "userID" LIMIT $1) UNION (SELECT DISTINCT contributor_public_id FROM private.segment_daily_stats `+where("contributor_public_id")+` ORDER BY contributor_public_id LIMIT $1) ORDER BY owner LIMIT $1),queued AS(INSERT INTO private.statistics_dirty_targets(owner_id) SELECT owner FROM page RETURNING owner_id) SELECT max(owner_id) AS cursor,count(*) AS n FROM queued`, args...)
			} else {
				param := "$" + strconv.Itoa(len(args)+1)
				page = q.one(`WITH page AS MATERIALIZED (SELECT "UUID","videoID","userID","timeSubmitted",service,hidden,"shadowHidden",votes FROM public."sponsorTimes" `+where(`"UUID"`)+` ORDER BY "UUID" LIMIT $1),videos AS(INSERT INTO private.dashboard_video_refs(video_id) SELECT "videoID" FROM page WHERE service='YouTube' AND hidden=0 AND "shadowHidden"=0 AND votes > -2 AND "timeSubmitted"<=`+param+` ON CONFLICT(video_id) DO NOTHING),scheduled AS(INSERT INTO private.statistics_dirty_targets(owner_id,video_id,due_at) SELECT "userID","videoID","timeSubmitted" FROM page WHERE "timeSubmitted">`+param+`) SELECT max("UUID") AS cursor,count(*) AS n FROM page`, append(args, now)...)
			}
			n = int64(num(page["n"]))
			cursor = page["cursor"]
			if n < int64(size) {
				cursor = nil
				if phase == "owners" {
					phase = "videos"
				} else {
					phase = "drain"
				}
			}
			more = true
		case "days":
			list := q.all(`SELECT day::text FROM (SELECT DISTINCT stat_date AS day FROM private.contributor_daily_stats WHERE stat_date>coalesce($1::date,'-infinity'::date) ORDER BY stat_date LIMIT 31) t ORDER BY day`, cursor)
			dates := []string{}
			for _, r := range list {
				dates = append(dates, str(r, "day"))
			}
			q.refreshDays(dates)
			n = int64(len(list))
			more = n == 31
			if more {
				cursor = dates[len(dates)-1]
			} else {
				q.refreshCategories()
				phase = "active"
				cursor = nil
			}
		case "drain", "active":
			initial := phase == "drain"
			limit := 2000
			if initial {
				limit = s.C.Statistics.RollupBatchSize
			} else if busy {
				limit = min(64, s.C.Statistics.RollupBatchSize)
			}
			q.exec(query("work"))
			q.exec(`WITH owners AS (SELECT owner_id FROM private.statistics_dirty_targets WHERE due_at<=$1 AND ($2::bigint IS NULL OR id<=$2) ORDER BY due_at,id LIMIT $3),claimed AS(DELETE FROM private.statistics_dirty_targets WHERE due_at<=$1 AND owner_id IN(SELECT owner_id FROM owners) RETURNING owner_id,video_id,usage_day,view_uuid,amount,first_use) INSERT INTO stats_work SELECT * FROM claimed`, now, state["seed_until"], limit)
			var days, owners, videos, ranked pq.StringArray
			must(tx.QueryRowContext(ctx, query("claims")).Scan(&n, &days, &owners, &videos, &ranked))
			if len(owners) > 0 {
				if !initial {
					q.exec(`CREATE TEMP TABLE stats_previous_days ON COMMIT DROP AS
                        SELECT user_id,stat_date,submissions,public_skips,public_saved_ms,skips,saved_ms
                        FROM private.contributor_daily_stats WHERE user_id=ANY($1::text[])`, owners)
				}
				for _, table := range []string{"rank_totals", "admin_owner_summary", "contributor_totals", "contributor_daily_stats", "contributor_daily_category_stats", "contributor_lifetime"} {
					q.exec(`DELETE FROM private.`+table+` WHERE user_id=ANY($1::text[])`, owners)
				}
				q.exec(`INSERT INTO private.admin_owner_summary(user_id,first_ms,segments,valid)
                    SELECT "userID",min("timeSubmitted"),count(*),length("userID")=64 AND "userID" COLLATE "C" !~ '[^a-f0-9]'
                    FROM public."sponsorTimes" WHERE service='YouTube' AND "timeSubmitted"<=$1 AND "userID"=ANY($2::text[])
                    GROUP BY "userID"`, now, owners)
				q.exec(query("ownerTotals"), s.C.MaxRewardTimePerSegmentInSeconds, now, owners)
				q.exec(query("ownerLifetime"), s.C.MaxRewardTimePerSegmentInSeconds, owners)
				q.exec(query("ownerCategories"), owners)
				q.exec(query("ownerDaily"), owners, now)
				if !initial {
					for _, r := range q.all(query("changedDays"), owners) {
						days = append(days, str(r, "day"))
					}
				}
				q.exec(`DELETE FROM stats_work WHERE owner_id=ANY($1::text[])`, owners)
			}
			if n > int64(len(owners)) {
				q.exec(query("usage0"), s.C.MaxRewardTimePerSegmentInSeconds, now)
				q.exec(query("usage1"), s.C.MaxRewardTimePerSegmentInSeconds)
				q.exec(query("usage2"))
				q.exec(query("usage3"))
				q.exec(query("usage4"), now)
			}
			if len(ranked) > 0 {
				q.exec(query("rankTotals"), ranked)
			}
			if len(videos) > 0 {
				q.exec(`DELETE FROM private.dashboard_video_refs WHERE video_id=ANY($1::text[])`, videos)
				q.exec(query("videos"), now, videos)
			}
			more = n >= int64(limit) && q.one(`SELECT 1 FROM private.statistics_dirty_targets WHERE due_at<=$1 AND ($2::bigint IS NULL OR id<=$2) LIMIT 1`, now, state["seed_until"]) != nil
			if initial && !more {
				phase = "days"
				more = true
			}
			if !initial && n > 0 {
				q.refreshDays(days)
				q.refreshCategories()
			}
		}
		q.exec(`UPDATE private.statistics_rollup_state SET phase=$1,page_cursor=$2,ready=$1='active',seed_until=CASE WHEN $1='drain' THEN coalesce(seed_until,(SELECT coalesce(max(id),0) FROM private.statistics_dirty_targets)) ELSE NULL END,refreshed_at=$3,generation=generation+1 WHERE id`, phase, cursor, now)
		return tx.Commit()
	})
	st := s.stats
	st.mu.Lock()
	defer st.mu.Unlock()
	st.paused = busy && phase == "" && err == nil
	if err != nil {
		st.errors++
	} else if phase != "" {
		st.phase = phase
		st.lastSuccess = now
		st.lastRows = n
	}
	return
}
func (q *request) refreshDays(days []string) {
	if len(days) == 0 {
		return
	}
	q.exec(`DELETE FROM private.dashboard_daily_stats WHERE stat_date=ANY($1::date[])`, pq.Array(days))
	q.exec(query("dashboardDays"), pq.Array(days))
}
func (q *request) refreshCategories() {
	q.exec(`DELETE FROM private.dashboard_category_stats`)
	q.exec(query("dashboardCategories"))
}
func (s *Server) rollupWorker() {
	delay := 3 * time.Second
	failures := 0
	for {
		s.stats.mu.Lock()
		s.stats.next = time.Now().Add(delay).UnixMilli()
		s.stats.mu.Unlock()
		select {
		case <-s.ctx.Done():
			return
		case <-time.After(delay):
		}
		p := s.db.Stats()
		busy := p.InUse >= s.C.Postgres.Max || p.InUse > s.C.Postgres.HighLoadThreshold
		if b, e := os.ReadFile("/proc/loadavg"); e == nil {
			busy = busy || num(strings.Fields(string(b))[0]) > 1.5*float64(runtime.GOMAXPROCS(0))
		}
		more, e := s.rollupBatch(s.ctx, time.Now().UnixMilli(), busy)
		s.stats.mu.Lock()
		paused := s.stats.paused
		s.stats.mu.Unlock()
		if paused {
			delay = 10 * time.Second
			continue
		}
		delay = time.Duration(s.C.Statistics.RollupIntervalMs) * time.Millisecond
		if e != nil {
			delay = min(15*time.Minute, max(delay, 30*time.Second)<<min(5, failures))
			failures++
			slog.Warn("statistics refresh failed", "error", e, "delay", delay)
		} else {
			failures = 0
			if more {
				delay = time.Duration(s.C.Statistics.RollupBatchDelayMs) * time.Millisecond
				if busy {
					delay = max(delay, 5*time.Second)
				}
			}
		}
	}
}
