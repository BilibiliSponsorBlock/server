package server

import (
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

func TestCacheEvictionAndExpiry(t *testing.T) {
	c := newCache(8) // Each single-letter key plus value consumes four bytes.
	_, gen := c.get("a")
	c.set("a", []byte("one"), time.Minute, gen)
	c.set("b", []byte("two"), time.Minute, gen)
	if got, _ := c.get("a"); string(got) != "one" {
		t.Fatal("missing first cached value")
	}
	c.set("c", []byte("new"), time.Minute, gen)
	if got, _ := c.get("b"); got != nil {
		t.Fatal("least recently used entry survived eviction")
	}
	c.set("a", []byte("x"), time.Minute, gen)
	if _, size := c.stats(); size != 6 {
		t.Fatalf("replacement did not release old bytes: %d", size)
	}
	for _, ttl := range []time.Duration{0, -time.Second} {
		c.set("d", []byte("x"), ttl, gen)
		if got, _ := c.get("d"); got != nil {
			t.Fatal("nonpositive TTL was cached")
		}
	}
	c.set("c", []byte("oversized"), time.Minute, gen)
	if got, _ := c.get("c"); string(got) != "new" {
		t.Fatal("oversize replacement destroyed a valid entry")
	}
	// Advance this entry's deadline directly so expiry needs no wall-clock sleep.
	e := c.shard("a").items["a"]
	v := e.Value.(entry)
	v.until = time.Now().Add(-time.Second)
	e.Value = v
	if got, _ := c.get("a"); got != nil {
		t.Fatal("expired entry was returned")
	}
	if _, size := c.stats(); size != 4 {
		t.Fatalf("expired entry retained in capacity accounting: %d", size)
	}
	c.clear()
	if got, _ := c.get("c"); got != nil {
		t.Fatal("cache was not cleared")
	}
	if _, size := c.stats(); size != 0 {
		t.Fatalf("cache size after clear = %d", size)
	}
	c.set("c", []byte("old"), time.Minute, gen)
	if got, _ := c.get("c"); got != nil {
		t.Fatal("clear allowed a stale fill")
	}
}

func TestCachePerKeyInvalidation(t *testing.T) {
	c := newCache(1024)
	_, genA := c.get("keyA")
	_, genB := c.get("keyB")
	c.del("keyA")
	c.set("keyA", []byte("stale"), time.Minute, genA)
	c.set("keyB", []byte("fresh"), time.Minute, genB)
	if got, _ := c.get("keyA"); got != nil {
		t.Fatalf("invalidated key accepted stale fill: %q", got)
	}
	if got, _ := c.get("keyB"); string(got) != "fresh" {
		t.Fatalf("unrelated key fill discarded: %q", got)
	}
}

func TestCachedConcurrentReads(t *testing.T) {
	s := &Server{cache: newCache(1024)}
	var calls atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 64 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			got := s.cached(t.Context(), "shared", time.Minute, func() []byte {
				calls.Add(1)
				return []byte("value")
			})
			if string(got) != "value" {
				t.Errorf("cached value = %q", got)
			}
		}()
	}
	close(start)
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatalf("concurrent requests loaded %d times", calls.Load())
	}
}

func TestCachedInvalidationDuringLoad(t *testing.T) {
	for _, invalidate := range []string{"delete", "clear"} {
		t.Run(invalidate, func(t *testing.T) {
			s := &Server{cache: newCache(1024)}
			entered := make(chan struct{})
			release := make(chan struct{})
			defer close(release)
			old := make(chan string, 1)
			go func() {
				old <- string(s.cached(t.Context(), "video", time.Minute, func() []byte {
					close(entered)
					<-release
					return []byte("old")
				}))
			}()
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("first loader did not start")
			}
			if invalidate == "clear" {
				s.cache.clear()
			} else {
				s.invalidate("video")
			}
			fresh := make(chan string, 1)
			go func() {
				fresh <- string(s.cached(t.Context(), "video", time.Minute, func() []byte { return []byte("new") }))
			}()
			select {
			case got := <-fresh:
				if got != "new" {
					t.Fatalf("request after invalidation returned %q", got)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("request after invalidation joined the stale loader")
			}
			release <- struct{}{}
			select {
			case got := <-old:
				if got != "old" {
					t.Fatalf("original request returned %q", got)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("original loader did not finish")
			}
			if got, _ := s.cache.get("video"); string(got) != "new" {
				t.Fatalf("late fill overwrote the fresh value: %q", got)
			}
		})
	}
}

func TestCachedLoadRecovery(t *testing.T) {
	s := &Server{cache: newCache(1024)}
	want := errors.New("database temporarily unavailable")
	err := guard(func() error {
		s.cached(t.Context(), "video", time.Minute, func() []byte { must(want); return nil })
		return nil
	})
	if !errors.Is(err, want) {
		t.Fatalf("loader error = %v, want %v", err, want)
	}
	if got, _ := s.cache.get("video"); got != nil {
		t.Fatal("failed load populated the cache")
	}
	if got := s.cached(t.Context(), "video", time.Minute, func() []byte { return nil }); got != nil {
		t.Fatal("nil upstream response changed")
	}
	if got := s.cached(t.Context(), "video", time.Minute, func() []byte { return []byte("recovered") }); string(got) != "recovered" {
		t.Fatalf("failed request poisoned subsequent loads: %q", got)
	}
}

func TestIdentityHashCache(t *testing.T) {
	for _, disabled := range []bool{false, true} {
		t.Run(fmt.Sprintf("disabled=%v", disabled), func(t *testing.T) {
			s := &Server{C: Defaults(), cache: newCache(1024)}
			s.C.Redis.DisableHashCache = disabled
			s.C.Redis.UseCompression = true
			if got := s.identity(t.Context(), ""); got != "" {
				t.Fatal("empty identity was hashed")
			}
			if _, size := s.cache.stats(); size != 0 {
				t.Fatal("empty identity was cached")
			}
			const input = "testUserId"
			const want = "4bdfdc9cddf2c7d07a8a87b57bf6d25389fb75d1399674ee0e0938a6a60f4c3b"
			if got := s.identity(t.Context(), input); got != want {
				t.Fatalf("identity = %q, want %q", got, want)
			}
			cached, _ := s.cache.get("sha.hash." + sha(input))
			if disabled && cached != nil || !disabled && string(cached) != want {
				t.Fatalf("unexpected cached hash for disabled=%v", disabled)
			}
			if s.compressed("sha.hash." + sha(input)) {
				t.Fatal("identity hashes must not use compressed cache keys")
			}
		})
	}
}

func TestSegmentCacheTTL(t *testing.T) {
	for _, tc := range []struct {
		name, mode, prefix string
		redis              bool
		expiry             int
		want               time.Duration
	}{
		{"direct", "production", "", true, 3600, 5 * time.Minute},
		{"local", "production", "abcd", false, 3600, 5 * time.Minute},
		{"test", "test", "abcd", true, 3600, 5 * time.Minute},
		{"configured", "production", "abcd", true, 600, 10 * time.Minute},
		{"minimum", "production", "abcd", true, 0, time.Second},
		{"maximum", "production", "abcd", true, 7200, time.Hour},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := &Server{C: Defaults()}
			s.C.Mode, s.C.Redis.ExpiryTime = tc.mode, tc.expiry
			if tc.redis {
				s.redis = &redis.Client{} // TTL selection does not connect to Redis.
			}
			q := request{Server: s}
			if got := q.segmentTTL(tc.prefix); got != tc.want {
				t.Fatalf("TTL = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestLocalRateLimitConcurrency(t *testing.T) {
	s := &Server{}
	q := request{Server: s, name: "voteonsponsortime", ip: "192.0.2.1"}
	limit := Limit{Max: 7, WindowMs: 60000}
	var allowed atomic.Int32
	var wg sync.WaitGroup
	for range 64 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if q.allow(limit) {
				allowed.Add(1)
			}
		}()
	}
	wg.Wait()
	if got := allowed.Load(); got != int32(limit.Max) {
		t.Fatalf("accepted %d concurrent requests, want %d", got, limit.Max)
	}
	other := q
	other.ip = "192.0.2.2"
	if !other.allow(limit) {
		t.Fatal("one client's limit affected another client")
	}
	other = q
	other.name = "viewedvideosponsortime"
	if !other.allow(limit) {
		t.Fatal("one endpoint's limit affected another endpoint")
	}
	v, _ := s.limits.Load("rl:go:" + q.name + ":" + sha(q.ip))
	v.(*counter).end = 0
	if !q.allow(limit) {
		t.Fatal("expired rate-limit window did not reset")
	}
}

func TestPanelFallbackRetention(t *testing.T) {
	st := statistics{last: map[string]snapshot{}}
	now := time.Now().UnixMilli()
	st.remember("overview", "overview", snapshot{[]byte("home"), now}, now)
	for i := range maxRankSnapshots + 1 {
		st.remember("leaderboard", text(i), snapshot{[]byte("rank"), now + int64(i)}, now+int64(i))
	}
	if len(st.last) != maxRankSnapshots || st.fallback("leaderboard", "0", now) != nil || string(st.fallback("overview", "overview", now)) != "home" {
		t.Fatal("wrong eviction")
	}
	now += staleWindowMs + 1000
	st.remember("leaderboard", "next", snapshot{[]byte("new"), now}, now)
	if len(st.last) != 1 || st.fallback("overview", "overview", now) != nil {
		t.Fatal("expired snapshot retained")
	}
}
