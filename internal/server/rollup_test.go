package server

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"
)

// Opt in explicitly: the scale case needs a separate local database and ~1 GiB.
func TestLargeBackfill(t *testing.T) {
	if os.Getenv("BSB_GO_SCALE") != "1" {
		t.Skip("set BSB_GO_SCALE=1")
	}
	ctx := context.Background()
	s := fixture(t)
	s.C.Mode = "production"
	now := time.Now().UnixMilli()
	before := time.Now()
	exec(ctx, s.db, `INSERT INTO public."sponsorTimes" ("videoID",cid,"startTime","endTime",votes,locked,"UUID","userID","timeSubmitted",views,category,"actionType",service,"videoDuration",reputation,"shadowHidden",hidden,"hashedVideoID") SELECT 'BV'||(g%319278),'1',10,70,1,0,md5('seg'||g)||md5('seg'||g),md5('user'||(g%54000))||md5('user'||(g%54000)),$1::bigint-(g%971)*86400000::bigint,1,'sponsor','skip','YouTube',100,0,0,0,md5('video'||g) FROM generate_series(1,483857) g`, now)
	exec(ctx, s.db, `INSERT INTO private.segment_daily_stats SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date-(g%90),'YouTube',md5('seg'||g)||md5('seg'||g),md5('user'||(g%54000))||md5('user'||(g%54000)),'sponsor','skip',1,60000,$1 FROM generate_series(1,46723) g`, now)
	exec(ctx, s.db, `ANALYZE public."sponsorTimes"; ANALYZE private.segment_daily_stats`)
	if e := s.configureStats(); e != nil {
		t.Fatal(e)
	}
	t.Log("seed duration", time.Since(before))
	before = time.Now()
	delay := time.Duration(0)
	phases := map[string]int{}
	for i := range 800 {
		start := time.Now()
		more, e := s.rollup(ctx, now)
		if e != nil {
			t.Fatal(e)
		}
		delay = max(delay, time.Since(start))
		phases[s.stats.phase]++
		if i == 36 {
			if s.stats.phase != "videos" {
				t.Fatal(s.stats.phase)
			}
			old := one(ctx, s.db, "SELECT page_cursor FROM private.statistics_rollup_state")
			cfg := s.C
			cfg.Mode = "test"
			s.Close()
			s, e = New(cfg)
			if e != nil {
				t.Fatal(e)
			}
			t.Cleanup(s.Close)
			s.C.Mode = "production"
			if e = s.configureStats(); e != nil {
				t.Fatal(e)
			}
			if v := one(ctx, s.db, "SELECT page_cursor FROM private.statistics_rollup_state"); v["page_cursor"] != old["page_cursor"] {
				t.Fatal("lost progress")
			}
		}
		if !more {
			break
		}
	}
	t.Log("rollup worker execution excl. pauses", time.Since(before), "longest batch", delay, "phases", phases)
	start := time.Now()
	data := parsed[M](t, fetch(t, s, "GET", "/api/overview", nil, 200))
	t.Log("overview cold", time.Since(start))
	totals := data["totals"].(M)
	for k, n := range map[string]float64{"segments": 483857, "videos": 319278, "contributors": 54000, "skips": 483857, "savedMs": 29031420000} {
		if num(totals[k]) != n {
			t.Fatal(totals)
		}
	}
	start = time.Now()
	rank := parsed[M](t, fetch(t, s, "GET", "/api/leaderboard?sort=skips", nil, 200))
	t.Log("leaderboard cold", time.Since(start))
	start = time.Now()
	admin := one(ctx, s.db, query("adminStatistics"), now/hourMS*hourMS-23*hourMS, now)
	t.Log("admin statistics cold", time.Since(start))
	if num(admin["totalUsers"]) != 54000 || num(admin["totalSegments"]) != 483857 {
		t.Fatal("incorrect admin summary")
	}
	if num(rank["pagination"].(M)["total"]) != 54000 {
		t.Fatal(rank["pagination"])
	}
	if e := s.db.Ping(); e != nil {
		t.Fatal(e)
	}
}
func TestRollupRecovery(t *testing.T) {
	s := fixture(t)
	s.C.Mode = "production"
	s.C.Statistics.RollupSeedBatchSize = 1
	s.C.Statistics.RollupBatchSize = 1
	if e := s.configureStats(); e != nil {
		t.Fatal(e)
	}
	ctx := s.ctx
	for i := range 6 {
		seed(t, s, fmt.Sprintf("v%d", i))
	}
	now := time.Now().UnixMilli()
	step := func() {
		if _, err := s.rollup(ctx, now); err != nil {
			t.Fatal(err)
		}
	}
	step()
	fetch(t, s, "GET", "/api/overview", nil, 503)
	for range 12 {
		if s.stats.phase == "videos" {
			break
		}
		step()
	}
	step()
	old := one(ctx, s.db, "SELECT page_cursor, generation FROM private.statistics_rollup_state")
	exec(ctx, s.db, `ALTER TABLE private.statistics_rollup_state ADD CONSTRAINT stop_page CHECK (phase!='videos') NOT VALID`)
	if _, err := s.rollup(ctx, now); err == nil {
		t.Fatal("expected rollback")
	}
	exec(ctx, s.db, `ALTER TABLE private.statistics_rollup_state DROP CONSTRAINT stop_page`)
	if got := one(ctx, s.db, "SELECT page_cursor, generation FROM private.statistics_rollup_state"); got["page_cursor"] != old["page_cursor"] || got["generation"] != old["generation"] {
		t.Fatal("progress changed on rollback")
	}
	for range 30 {
		step()
		if s.stats.phase == "active" {
			break
		}
	}
	if n := num(one(ctx, s.db, `SELECT count(*) AS n FROM private.dashboard_video_refs`)["n"]); n != 6 {
		t.Fatal(n)
	}
}

func TestBusyRollup(t *testing.T) {
	s := fixture(t)
	s.C.Mode = "production"
	if err := s.configureStats(); err != nil {
		t.Fatal(err)
	}
	key := seed(t, s, "busy")
	step := func(busy bool) bool {
		t.Helper()
		more, err := s.rollupBatch(s.ctx, time.Now().UnixMilli(), busy)
		if err != nil {
			t.Fatal(err)
		}
		return more
	}
	step(true)
	if !s.stats.paused {
		t.Fatal("backfill started while overloaded")
	}
	for range 15 {
		if !step(false) {
			break
		}
	}
	if s.stats.phase != "active" {
		t.Fatal(s.stats.phase)
	}
	s.db.SetMaxOpenConns(1)
	conn, err := s.db.Conn(s.ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fetch(t, s, "POST", "/api/viewedVideoSponsorTime", M{"UUID": key}, 200)
	step(true)
	if s.stats.paused || s.stats.lastRows == 0 {
		t.Fatal("starved ready rollup")
	}
	page := parsed[M](t, fetch(t, s, "GET", "/api/overview", nil, 200))
	if num(page["totals"].(M)["skips"]) != 1 {
		t.Fatal(page["totals"])
	}
	fetch(t, s, "GET", "/api/leaderboard?limit=1", nil, 200)
	s.C.MaxRewardTimePerSegmentInSeconds++
	step(true)
	if !s.stats.paused {
		t.Fatal("rebuild started while overloaded")
	}
}

func TestRefreshOnlyChangedDays(t *testing.T) {
	s := fixture(t)
	s.C.Mode = "production"
	if err := s.configureStats(); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	first := seed(t, s, "older-day")
	second := seed(t, s, "newer-day")
	exec(s.ctx, s.db, `UPDATE public."sponsorTimes" SET "timeSubmitted"=$1 WHERE "UUID"=$2`, now-90*dayMS, first)
	exec(s.ctx, s.db, `UPDATE public."sponsorTimes" SET "timeSubmitted"=$1 WHERE "UUID"=$2`, now-dayMS, second)
	step := func() {
		t.Helper()
		for range 20 {
			more, err := s.rollup(s.ctx, now)
			if err != nil {
				t.Fatal(err)
			}
			if !more {
				return
			}
		}
		t.Fatal("rollup did not finish")
	}
	step()
	day := func(ms int64) M {
		return one(s.ctx, s.db, `SELECT xmin::text AS revision,submissions FROM private.dashboard_daily_stats WHERE stat_date=$1`, dayOf(ms))
	}
	old := day(now - 90*dayMS)
	if old == nil || day(now-dayMS) == nil {
		t.Fatal("missing initial days")
	}
	exec(s.ctx, s.db, `DELETE FROM public."sponsorTimes" WHERE "UUID"=$1`, second)
	step()
	if day(now-dayMS) != nil || day(now - 90*dayMS)["revision"] != old["revision"] {
		t.Fatal("wrong days refreshed after deletion")
	}
	exec(s.ctx, s.db, `UPDATE public."sponsorTimes" SET "timeSubmitted"=$1 WHERE "UUID"=$2`, now-2*dayMS, first)
	step()
	if day(now-90*dayMS) != nil || num(day(now - 2*dayMS)["submissions"]) != 1 {
		t.Fatal("day move not reflected")
	}
}
