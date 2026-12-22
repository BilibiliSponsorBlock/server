package server

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestAdminStatistics(t *testing.T) {
	s := redisFixture(t)
	s.C.AdminUserID = sha("test-admin")
	auth := func(srv *Server) *http.Cookie {
		a := (&request{Server: srv}).adminIdentity()
		cookie := &http.Cookie{Name: a.cookie("session"), Value: adminSecret()}
		if err := s.redis.Set(s.ctx, a.prefix+"session:"+sha(cookie.Value), "1", time.Minute).Err(); err != nil {
			t.Fatal(err)
		}
		return cookie
	}
	cookie := auth(s)
	adminCall(t, s, "statistics", nil, nil, 401)
	for _, params := range []string{"range=1y", "range=7d&range=24h", "node=other"} {
		adminCall(t, s, "statistics?"+params, nil, cookie, 400)
	}
	now := time.Now().UnixMilli() / hourMS * hourMS
	first, second := sha("old"), sha("new")
	for i, row := range []struct {
		owner string
		age   int64
	}{{first, 200}, {first, 38}, {second, 4}, {second, 2}, {"PORT", 2}, {first, -3}} {
		key := seed(t, s, "BV123456789"+text(i))
		exec(s.ctx, s.db, `UPDATE "sponsorTimes" SET "userID"=$2,"timeSubmitted"=$3 WHERE "UUID"=$1`, key, row.owner, now-row.age*hourMS)
	}
	voter := &request{Server: s, ctx: s.ctx, d: s.db, now: now - 2*hourMS}
	voter.recordVote(second)
	voter.recordVote(first)
	voter.recordVote(first)
	for range 2 {
		fetch(t, s, "GET", "/api/skipSegments?videoID=BV1234567890", nil, 200)
	}
	fetch(t, s, "GET", "/api/videoLabels/abcd", nil, 200)
	fetch(t, s, "POST", labelBatchPath, M{"videoIDs": []string{"BV1234567890", "BV1234567891"}}, 200)
	call(s, "POST", "/api/skipSegments", M{})
	call(s, "POST", "/api/voteOnSponsorTime", M{})
	call(s, "OPTIONS", "/api/skipSegments", nil)
	call(s, "GET", "/", nil)
	ctx, cancel := context.WithCancel(s.ctx)
	cancel()
	if err := s.flushTraffic(ctx, now); err == nil {
		t.Fatal("expected cancelled flush")
	}
	type stats struct {
		Start, Hours int64
		Traffic      []M
		Community    *struct {
			TotalSegments, TotalUsers, ActiveUsers int
			Hourly                                 []M
		}
	}
	for _, size := range []string{"24h", "7d"} {
		body := adminCall(t, s, "statistics?range="+size, nil, cookie, 200).Body.String()
		if strings.Contains(body, first) || strings.Contains(body, second) || strings.Contains(body, "BV1234567890") {
			t.Fatal("statistics leaked identifiers")
		}
		got := parsed[stats](t, body)
		hours := 24
		if size == "7d" {
			hours = 168
		}
		c := got.Community
		if c == nil || got.Hours != int64(hours) || len(c.Hourly) != hours || c.TotalUsers != 2 || c.TotalSegments != 5 || c.ActiveUsers != 2 {
			t.Fatalf("incorrect summary: %+v", got)
		}
		at := func(age int64) M { return c.Hourly[(now-age*hourMS-got.Start)/hourMS] }
		if num(at(4)["newUsers"]) != 1 || num(at(2)["newUsers"]) != 0 || num(at(2)["newSegments"]) != 2 || num(at(2)["voteActions"]) != 3 || num(at(2)["activeUsers"]) != 2 {
			t.Fatal("wrong per-hour deduplication")
		}
		if size == "7d" && (num(at(38)["newUsers"]) != 0 || num(at(38)["newSegments"]) != 1) {
			t.Fatal("existing user counted as new")
		}
		for k, want := range map[string]int{"requests": 6, "skips": 2, "labels": 2, "votes": 1, "submissions": 1} {
			total := 0
			for _, r := range got.Traffic {
				total += int(num(r[k]))
			}
			if total != want {
				t.Errorf("%s got %d expected %d", k, total, want)
			}
		}
	}
	mirror := &Server{C: s.C, db: s.db, redis: s.redis, started: s.started}
	mirror.C.Mode = "mirror"
	mirror.C.Mirror.AdminUserID = s.C.AdminUserID
	mirror.mirror = &mirrorService{s: mirror}
	mirrorCookie := auth(mirror)
	call(mirror, "GET", "/api/skipSegments/abcd", nil)
	adminCall(t, mirror, "statistics", nil, cookie, 401)
	reply := adminCall(t, mirror, "statistics", nil, mirrorCookie, 200).Body.String()
	m := parsed[stats](t, reply)
	if m.Community != nil || len(m.Traffic) == 0 || num(m.Traffic[0]["requests"]) != 1 || num(m.Traffic[0]["skips"]) != 1 {
		t.Fatal("mirror must only show its own incoming traffic")
	}
	// Flush before verifying retention pruning in the database.
	if err := s.flushTraffic(s.ctx, now); err != nil {
		t.Fatal(err)
	}
	// The 7-day boundary itself survives.
	if err := s.pruneAdminStatistics(s.ctx, now+7*dayMS); err != nil {
		t.Fatal(err)
	}
	kept := one(s.ctx, s.db, `SELECT (SELECT count(*) FROM private.admin_traffic WHERE hour_ms=$1) AS traffic,
		(SELECT count(*) FROM private.admin_vote_activity) AS actions`, now)
	if num(kept["traffic"]) < 1 || num(kept["actions"]) != 0 {
		t.Fatal("incorrect statistics retention boundary")
	}
	if err := s.pruneAdminStatistics(s.ctx, now+8*dayMS); err != nil {
		t.Fatal(err)
	}
	if one(s.ctx, s.db, `SELECT 1 FROM private.admin_traffic LIMIT 1`) != nil {
		t.Fatal("expired traffic retained")
	}
}

func TestAdminVoteCounts(t *testing.T) {
	s := fixture(t)
	id := seed(t, s, "BV1122334455")
	raw := adminSecret()
	exec(s.ctx, s.db, `INSERT INTO public."vipUsers" VALUES ($1)`, hash(raw, 5000))
	vote := M{"userID": raw, "UUID": id, "type": 1}
	fetch(t, s, "POST", "/api/voteOnSponsorTime", vote, 200)
	vote["type"] = 20
	fetch(t, s, "POST", "/api/voteOnSponsorTime", vote, 200)
	delete(vote, "type")
	vote["category"] = "intro"
	fetch(t, s, "POST", "/api/voteOnSponsorTime", vote, 200)
	fetch(t, s, "POST", "/api/voteOnSponsorTime", vote, 200)
	now := time.Now().UnixMilli()
	stats := one(s.ctx, s.db, query("adminStatistics"), now/hourMS*hourMS-23*hourMS, now)
	if num(stats["voteRecords"]) != 2 || num(stats["activeUsers"]) != 2 || num(one(s.ctx, s.db, `SELECT sum(votes) AS n FROM private.admin_vote_activity`)["n"]) != 3 {
		t.Fatal("vote actions, unique voters or stored votes counted incorrectly")
	}
}

func TestAdminOwnerRollup(t *testing.T) {
	s := fixture(t)
	s.C.Mode = "production"
	now := time.Now().UnixMilli()
	if err := s.configureStats(); err != nil {
		t.Fatal(err)
	}
	key := seed(t, s, "admin-owner")
	check := func(want int) {
		t.Helper()
		v := one(s.ctx, s.db, query("adminStatistics"), now/hourMS*hourMS-23*hourMS, now)
		if num(v["totalSegments"]) != float64(want) || num(v["totalUsers"]) != float64(want) {
			t.Fatal(v)
		}
	}
	drain := func() {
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
		t.Fatal("rollup incomplete")
	}
	now = time.Now().UnixMilli()
	check(1)
	drain()
	check(1)
	exec(s.ctx, s.db, `UPDATE public."sponsorTimes" SET hidden=1 WHERE "UUID"=$1`, key)
	drain()
	check(1)
	exec(s.ctx, s.db, `DELETE FROM public."sponsorTimes" WHERE "UUID"=$1`, key)
	check(0)
	drain()
	check(0)
}
