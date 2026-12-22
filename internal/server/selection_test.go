package server

import (
	"testing"
	"time"
)

func TestCompetitiveOwners(t *testing.T) {
	segment := func(id, category, action string, start, end int) *segmentCandidate {
		return &segmentCandidate{StartTime: float64(start), EndTime: float64(end), UserID: id, Category: category, ActionType: action, Votes: 1, Reputation: 3}
	}
	a := segment("a", "sponsor", "skip", 1, 4)
	b := segment("b", "sponsor", "skip", 5, 8)
	c := segment("c", "intro", "skip", 5, 8)
	d := segment("d", "sponsor", "skip", 5, 9)
	full := segment("f", "sponsor", "full", 0, 0)
	other := segment("g", "selfpromo", "full", 0, 0)
	poi := segment("p", "poi_highlight", "poi", 1, 1)
	owners := map[string]bool{}
	groupSegments([]*segmentCandidate{full, poi, a, b, c}, owners)
	if len(owners) != 0 {
		t.Fatal("independent segments triggered author lookups", owners)
	}
	groups := groupSegments([]*segmentCandidate{full, other, poi, a, b, c, d}, owners)
	if len(owners) != 4 || !owners["b"] || !owners["d"] || !owners["f"] || !owners["g"] {
		t.Fatal(owners)
	}
	picked := choose(groups, map[string]float64{"b": -2, "f": -1})
	if len(picked) != 5 {
		t.Fatal(picked)
	}
	for _, v := range picked {
		if v.UserID == "b" || v.UserID == "f" {
			t.Fatal("ignored current score", picked)
		}
	}
}

func TestSelectionBudget(t *testing.T) {
	s := fixture(t)
	id := hash("owner", 5000)
	seed(t, s, "selection-budget")
	q := request{Server: s, d: s.db, ctx: s.ctx, now: time.Now().UnixMilli(), name: "skipsegments"}
	owners := map[string]bool{id: true}
	s.selectingReputation.Store(true)
	if got := q.reputations(owners); len(got) != 0 {
		t.Fatal("joined concurrent database work", got)
	}
	s.selectingReputation.Store(false)
	lock, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback()
	exec(s.ctx, lock, `LOCK TABLE "sponsorTimes" IN ACCESS EXCLUSIVE MODE`)
	start := time.Now()
	got := q.reputations(owners)
	if len(got) != 0 || time.Since(start) > 2*time.Second || s.reputationRetryAt.Load() <= time.Now().UnixMilli() || s.selectingReputation.Load() {
		t.Fatal("optional query did not back off")
	}
	if v, _ := s.cache.get("go:rep:" + id); v != nil {
		t.Fatal("cached a failed lookup")
	}
	if err := lock.Rollback(); err != nil {
		t.Fatal(err)
	}
	s.reputationRetryAt.Store(0)
	q.reputations(owners)
	if v, _ := s.cache.get("go:rep:" + id); v == nil {
		t.Fatal("did not recover")
	}
}

func TestReputationBatch(t *testing.T) {
	s := redisFixture(t)
	a, b := sha(uuid()), sha(uuid())
	s.cache.del("go:rep:" + a)
	q := request{Server: s, d: s.db, ctx: s.ctx, now: time.Now().UnixMilli()}
	ids := map[string]bool{a: true, b: true}
	q.reputations(ids)
	for id := range ids {
		if v, _ := s.cache.get("go:rep:" + id); string(v) != "0" {
			t.Fatal("missing local score", id)
		}
	}
	s.cache.clear()
	q.d = nil // A hit must not require a SQL executor.
	if len(q.reputations(ids)) != 2 {
		t.Fatal("missing Redis scores")
	}
}
