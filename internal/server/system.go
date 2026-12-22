package server

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"

	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/sync/singleflight"
)

func (s *Server) healthy() bool {
	ctx, cancel := context.WithTimeout(s.ctx, time.Second)
	defer cancel()
	return s.db.PingContext(ctx) == nil && (s.redis == nil || s.redis.Ping(ctx).Err() == nil)
}
func (q *request) system() result {
	role, policy, source := "primary", "local", "authoritative"
	if q.C.Mode == "mirror" {
		role, policy, source = "mirror", "forwarded", "replicated"
	}
	switch q.name {
	case "ready":
		if !q.mirror.ready.Load() {
			return status(503)
		}
		limit := q.C.Postgres.MaxActiveRequests
		if limit > 0 && q.db.Stats().InUse*5 >= limit*4 {
			return status(500)
		}
		if !q.healthy() || q.C.MaxConnections > 0 && q.count.Load() >= int64(q.C.MaxConnections) {
			return status(500)
		}
		return status(200)
	case "capabilities":
		q.cacheFor(0)
		return ok(M{"apiVersion": 1, "role": role, "writePolicy": policy, "dataSource": source, "cidReplacement": M{"reporting": role == "primary" && q.C.CIDReplacement.Enabled && q.redis != nil, "endpoint": "/api/cidReplacement", "requiresVIP": true, "singlePartOnly": true}})
	case "status":
		start := time.Now()
		db := q.one("SELECT value FROM public.config WHERE key='version'")
		ms := time.Since(start).Milliseconds()
		rs := time.Now()
		var counter int64
		if q.redis != nil {
			pipe := q.redis.Pipeline()
			inc := pipe.Incr(q.ctx, "statusRequest")
			pipe.Expire(q.ctx, "statusRequest", time.Minute)
			if _, err := pipe.Exec(q.ctx); err == nil {
				counter = inc.Val()
			}
		}
		host, _ := os.Hostname()
		pool := q.db.Stats()
		poolInfo := func(pool sql.DBStats) M {
			return M{"activeRequests": pool.InUse, "pool": M{"total": pool.OpenConnections, "idle": pool.Idle, "waiting": pool.WaitCount}}
		}
		p := poolInfo(pool)
		cacheLen, cacheSize := q.cache.stats()
		cc := M{"memoryCacheLength": cacheLen, "memoryCacheSize": cacheSize}
		avg := []float64{0, 0}
		if b, e := os.ReadFile("/proc/loadavg"); e == nil {
			a := strings.Fields(string(b))
			if len(a) >= 3 {
				avg = []float64{num(a[1]), num(a[2])}
			}
		}
		m := M{"role": role, "version": buildVersion(), "commit": Commit, "db": num(db["value"]), "uptime": time.Since(q.started).Seconds(), "startTime": q.now, "statusRequests": counter, "processTime": ms, "redisProcessTime": time.Since(rs).Milliseconds(), "connections": q.count.Load(), "hostname": host, "loadavg": avg, "postgresStats": p, "postgresPrivateStats": poolInfo(q.privateDB.Stats()), "redisStats": cc, "statistics": M{"views": q.views.info(), "rollups": q.stats.info()}}
		if role == "mirror" {
			m["mirror"] = q.mirror.status()
		}
		if q.tail != "" {
			return ok(m[q.tail])
		}
		return ok(m)
	case "featureflag":
		if q.tail == "deArrowPaywall" {
			return ok(M{})
		}
		return status(404)
	case "update":
		if q.has("channel") && q.v("channel") != "stable" {
			return problem(400, "invalid_channel")
		}
		r := q.one(`SELECT * FROM "extensionUpdates" WHERE channel='stable'`)
		if r == nil {
			return problem(404, "no_release")
		}
		return ok(r)
	case "ota":
		q.cacheFor(0)
		if !q.C.Ota.Enabled {
			return problem(503, "ota_disabled")
		}
		b := q.ota.get(q.Server)
		if b == nil {
			return problem(503, "ota_unavailable")
		}
		q.w.Header().Set("Cache-Control", "public, max-age=300")
		return ok(b)
	}
	return status(404)
}

var versionFormat = regexp.MustCompile(`^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){0,3}$`)

func version(s string) []int {
	if len(s) > 23 || !versionFormat.MatchString(s) {
		return nil
	}
	v := make([]int, 4)
	for i, k := range strings.Split(s, ".") {
		n, e := strconv.Atoi(k)
		if e != nil || n > 65535 {
			return nil
		}
		v[i] = n
	}
	return v
}
func (q *request) publishRelease() result {
	key, defined := os.LookupEnv("UPDATE_PUBLISH_KEY")
	if !defined {
		key = q.C.publishKey
	}
	if len(key) < 32 || strings.ContainsAny(key, " \t\n\r") {
		return problem(503, "publishing_disabled")
	}
	token, found := strings.CutPrefix(q.r.Header.Get("Authorization"), "Bearer ")
	h1, h2 := sha256.Sum256([]byte(token)), sha256.Sum256([]byte(key))
	if !found || subtle.ConstantTimeCompare(h1[:], h2[:]) != 1 {
		return problem(401, "unauthorized")
	}
	v, u := str(q.body, "version"), str(q.body, "releaseUrl")
	if q.body["channel"] != "stable" {
		return problem(400, "invalid_channel")
	}
	base := "https://github.com/BilibiliSponsorBlock/plugin/releases/tag/"
	if version(v) == nil || u != base+v && u != base+"v"+v {
		return problem(400, "invalid_release")
	}
	return q.transaction(func() result {
		q.exec(`SELECT pg_advisory_xact_lock(1112752725,1)`)
		current := q.one(`SELECT * FROM "extensionUpdates" WHERE channel='stable'`)
		if current != nil {
			cmp := slices.Compare(version(v), version(str(current, "version")))
			if cmp < 0 || cmp == 0 && current["releaseUrl"] != u {
				return problem(409, "release_conflict")
			}
			if cmp == 0 {
				return ok(current)
			}
		}
		return ok(q.one(`INSERT INTO public."extensionUpdates" VALUES('stable',$1,$2,$3) ON CONFLICT(channel) DO UPDATE SET version=excluded.version,"releaseUrl"=excluded."releaseUrl","publishedAt"=excluded."publishedAt" RETURNING *`, v, u, iso(q.now)))
	})
}

var (
	otaShaRE   = regexp.MustCompile(`^[a-f0-9]{40}$`)
	otaValidRE = regexp.MustCompile(`^[a-z][a-zA-Z0-9]{0,63}\.json$`)
)

type otaCache struct {
	mu     sync.Mutex
	next   time.Time
	data   []byte
	flight singleflight.Group
}

func safeData(v any, d int) bool {
	if d > 32 {
		return false
	}
	switch v := v.(type) {
	case M:
		for k, x := range v {
			if k == "constructor" || k == "prototype" || k == "__proto__" || !safeData(x, d+1) {
				return false
			}
		}
	case []any:
		for _, x := range v {
			if !safeData(x, d+1) {
				return false
			}
		}
	}
	return true
}

func fetchOTA(s *Server) []byte {
	ctx, cancel := context.WithTimeout(s.ctx, 12*time.Second)
	defer cancel()
	base := "https://api.github.com/repos/BilibiliSponsorBlock/plugin/git/"
	ref := "master"
	configs := M{}

	for i := 0; i < 2; i++ {
		var t struct {
			Tree []struct {
				Path, Type, Mode, Sha string
				Size                  int
			}
			Truncated bool
		}
		if s.fetch(ctx, base+"trees/"+ref, 256<<10, &t) != nil || t.Truncated {
			return nil
		}

		for _, f := range t.Tree {
			if !otaShaRE.MatchString(f.Sha) {

				return nil
			}
			if i == 0 {
				if f.Path == "ota" && f.Type == "tree" && f.Mode == "040000" {
					ref = f.Sha
				}
				continue
			}
			if !strings.HasSuffix(f.Path, ".json") {
				continue
			}
			if len(configs) >= 32 || f.Type != "blob" || !otaValidRE.MatchString(f.Path) || f.Mode != "100644" && f.Mode != "100755" || f.Size < 1 || f.Size > 65536 {

				return nil
			}
			var b struct{ Content, Encoding string }
			if s.fetch(ctx, base+"blobs/"+f.Sha, 256<<10, &b) != nil || b.Encoding != "base64" {

				return nil
			}
			raw, e := base64.StdEncoding.DecodeString(b.Content)
			var v M
			if e != nil || len(raw) != f.Size || !utf8.Valid(raw) || json.Unmarshal(raw, &v) != nil || num(v["schemaVersion"]) < 1 {

				return nil
			}
			if _, ok := v["data"].(M); !ok {

				return nil
			}
			configs[strings.TrimSuffix(f.Path, ".json")] = pick(v, "schemaVersion data")
		}
		if ref == "master" {

			return nil
		}
	}
	m := M{"schemaVersion": 1, "configs": configs}
	if len(configs) == 0 || !safeData(m, 0) {
		return nil
	}
	data := encode(m)
	if len(data) > 256<<10 {
		return nil
	}
	return data
}

func (o *otaCache) refresh(s *Server) []byte {
	v, _, _ := o.flight.Do("ota", func() (any, error) {
		nextData := fetchOTA(s)
		o.mu.Lock()
		if nextData != nil {
			o.data = nextData
			o.next = time.Now().Add(time.Hour)
		} else {
			o.next = time.Now().Add(15 * time.Minute)
		}
		res := o.data
		o.mu.Unlock()
		return res, nil
	})
	return v.([]byte)
}

func (o *otaCache) get(s *Server) []byte {
	o.mu.Lock()
	data := o.data
	fresh := time.Now().Before(o.next)
	if !fresh && data != nil {
		o.next = time.Now().Add(15 * time.Minute)
	}
	o.mu.Unlock()
	if fresh {
		return data
	}
	if data != nil {
		s.run(func() { o.refresh(s) })
		return data
	}
	return o.refresh(s)
}
func (s *Server) start() error {
	s.stats.last = map[string]snapshot{}
	s.stats.retry = map[string]int64{}
	s.stats.readers = make(chan struct{}, 4)
	if s.C.Mode == "init-db-and-exit" {
		return nil
	}
	if e := s.mirror.init(); e != nil {
		return fmt.Errorf("mirror initialization: %w", e)
	}
	if e := s.configureStats(); e != nil {
		return e
	}
	s.run(s.collectTraffic)
	if s.C.rolls() {
		s.run(s.rollupWorker)
	}
	if s.C.Ota.Enabled {
		s.run(func() { s.ota.get(s) })
	}
	if s.redis != nil {
		s.run(func() {
			channels := []string{"bsb:go:invalidate"}
			if s.C.Redis.DragonflyMode {
				channels = append(channels, "__redis__:invalidate")
			}
			p := s.redis.Subscribe(s.ctx, channels...)
			defer p.Close()
			ch := p.Channel()
			for {
				select {
				case <-s.ctx.Done():
					return
				case m, ok := <-ch:
					if !ok {
						return
					}
					if m.Payload == "*" || m.Payload == "" {
						s.cache.clear()
					} else {
						keys := strings.Split(m.Payload, "\n")
						if s.C.Redis.UseCompression {
							for i, key := range keys {
								keys[i] = strings.TrimSuffix(key, compressedSuffix)
							}
						}
						s.cache.del(keys...)
					}
				}
			}
		})
	}
	s.run(func() {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-s.ctx.Done():
				return
			case <-t.C:
				s.limits.Range(func(k, v any) bool {
					n := v.(*counter)
					n.mu.Lock()
					if n.end <= time.Now().UnixMilli() {
						s.limits.Delete(k)
					}
					n.mu.Unlock()
					return true
				})
			}
		}
	})
	if s.C.Mode == "mirror" && s.mirror.node.ID == "" {
		return errors.New("missing mirror identity")
	}
	return s.background()
}
