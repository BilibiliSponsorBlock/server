package server

import (
	"container/list"
	"context"
	"github.com/redis/go-redis/v9"
	"strconv"
	"strings"
	"sync"
	"time"
)

const cacheShards = 32
const maxKeyGensPerShard = 4096

type entry struct {
	key   string
	data  []byte
	until time.Time
}

type cacheShard struct {
	mu       sync.Mutex
	items    map[string]*list.Element
	order    list.List
	size     int
	max      int
	maxItems int
	clearGen uint64
	seq      uint64
	keyGen   map[string]uint64
}

type cache struct {
	shards []cacheShard
}

func newCache(size int) *cache {
	count := cacheShards
	if size < cacheShards*1024 {
		count = 1
	}
	c := &cache{shards: make([]cacheShard, count)}
	perShard := size / count
	if size > 0 && perShard == 0 {
		perShard = 1
	}
	perItems := 20000 / count
	for i := range c.shards {
		c.shards[i] = cacheShard{
			items:    make(map[string]*list.Element),
			max:      perShard,
			maxItems: perItems,
			keyGen:   make(map[string]uint64),
		}
	}
	return c
}

func (c *cache) shard(k string) *cacheShard {
	if len(c.shards) == 1 {
		return &c.shards[0]
	}
	var h uint32 = 2166136261
	for i := 0; i < len(k); i++ {
		h ^= uint32(k[i])
		h *= 16777619
	}
	return &c.shards[h&uint32(len(c.shards)-1)]
}

func (sh *cacheShard) genFor(k string) uint64 {
	if g, ok := sh.keyGen[k]; ok && g > sh.clearGen {
		return g
	}
	return sh.clearGen
}

func (sh *cacheShard) remove(e *list.Element) {
	v := e.Value.(entry)
	sh.size -= len(v.data) + len(v.key)
	delete(sh.items, v.key)
	sh.order.Remove(e)
}

func (c *cache) get(k string) ([]byte, uint64) {
	sh := c.shard(k)
	sh.mu.Lock()
	defer sh.mu.Unlock()
	gen := sh.genFor(k)
	if e := sh.items[k]; e != nil {
		v := e.Value.(entry)
		if time.Now().Before(v.until) {
			sh.order.MoveToFront(e)
			return v.data, gen
		}
		sh.remove(e)
	}
	return nil, gen
}

func (c *cache) set(k string, b []byte, ttl time.Duration, gen uint64) {
	sh := c.shard(k)
	sh.mu.Lock()
	defer sh.mu.Unlock()
	n := len(k) + len(b)
	if gen != sh.genFor(k) || n > sh.max || ttl <= 0 {
		return
	}
	if e := sh.items[k]; e != nil {
		sh.remove(e)
	}
	sh.items[k] = sh.order.PushFront(entry{k, b, time.Now().Add(ttl)})
	sh.size += n
	for sh.size > sh.max || sh.order.Len() > sh.maxItems {
		sh.remove(sh.order.Back())
	}
}

func (c *cache) clear() {
	for i := range c.shards {
		sh := &c.shards[i]
		sh.mu.Lock()
		sh.seq++
		sh.clearGen = sh.seq
		sh.order.Init()
		clear(sh.items)
		clear(sh.keyGen)
		sh.size = 0
		sh.mu.Unlock()
	}
}

func (c *cache) del(keys ...string) {
	for _, k := range keys {
		sh := c.shard(k)
		sh.mu.Lock()
		sh.seq++
		if len(sh.keyGen) >= maxKeyGensPerShard {
			sh.clearGen = sh.seq
			clear(sh.keyGen)
		} else {
			sh.keyGen[k] = sh.seq
		}
		if e := sh.items[k]; e != nil {
			sh.remove(e)
		}
		sh.mu.Unlock()
	}
}

func (c *cache) stats() (length, size int) {
	for i := range c.shards {
		sh := &c.shards[i]
		sh.mu.Lock()
		length += sh.order.Len()
		size += sh.size
		sh.mu.Unlock()
	}
	return length, size
}
func (s *Server) cached(ctx context.Context, key string, ttl time.Duration, load func() []byte) []byte {
	return s.cachedResult(ctx, key, ttl, func() ([]byte, bool) { return load(), true })
}

// Share a degraded result with current waiters without storing it for future requests.
func (s *Server) cachedResult(ctx context.Context, key string, ttl time.Duration, load func() ([]byte, bool)) []byte {
	b, gen := s.cache.get(key)
	if b != nil {
		return b
	}
	v, err, _ := s.flight.Do(key+":"+strconv.FormatUint(gen, 10), func() (any, error) {
		if b, _ := s.cache.get(key); b != nil {
			return b, nil
		}
		if s.redis != nil {
			if b, e := s.cacheRead(ctx, key); e == nil {
				s.cache.set(key, b, min(ttl, time.Second*10), gen)
				return b, nil
			}
		}
		// Reserve before the DB read. Invalidation removes this token together
		// with the data, including when the invalidator is another process.
		var token string
		if s.redis != nil && !strings.HasPrefix(key, "sha.hash.") {
			token = uuid()
			if err := s.redis.Set(ctx, fillKey(key), token, 2*time.Minute).Err(); err != nil {
				token = ""
			}
		}
		// Let singleflight share database errors without wrapping them as
		// panics and allocating a stack trace for every waiting request.
		var b []byte
		var store bool
		if err := guard(func() error { b, store = load(); return nil }); err != nil {
			return nil, err
		}
		if b != nil && store {
			s.cache.set(key, b, ttl, gen)
			if s.redis != nil {
				_, current := s.cache.get(key)
				if current == gen {
					s.cacheWrite(ctx, key, b, ttl, token)
				}
			}
		}
		return b, nil
	})
	must(err)
	return v.([]byte)
}
func (s *Server) identity(ctx context.Context, value string) string {
	if value == "" {
		return ""
	}
	first := sha(value)
	if s.C.Redis.DisableHashCache {
		return hash(first, 4999)
	}
	return string(s.cached(ctx, "sha.hash."+first, 10*time.Minute, func() []byte { return []byte(hash(first, 4999)) }))
}
func (q *request) user() string { return q.identity(q.ctx, q.v("userID")) }
func (q *request) cachedFlag(prefix, id, query string) bool {
	if id == "" {
		return false
	}
	key := prefix + id
	data, gen := q.cache.get(key)
	if data != nil {
		return data[0] == 1
	}
	found := q.one(query, id) != nil
	q.cache.set(key, []byte{byte(integer(found))}, 30*time.Second, gen)
	return found
}
func (q *request) vip(user string) bool {
	return q.cachedFlag("go:vip:", user, `SELECT 1 FROM public."vipUsers" WHERE "userID"=$1`)
}
func (q *request) banned(user, ip string) bool {
	return q.cachedFlag("go:ban:u:", user, `SELECT 1 FROM public."shadowBannedUsers" WHERE "userID"=$1`) ||
		q.cachedFlag("go:ban:ip:", ip, `SELECT 1 FROM public."shadowBannedIPs" WHERE "hashedIP"=$1`)
}
func (s *Server) invalidate(keys ...string) {
	if len(keys) == 0 {
		return
	}
	s.cache.del(keys...)
	if s.redis != nil {
		physical := make([]string, 0, 3*len(keys))
		for _, key := range keys {
			physical = append(physical, key, fillKey(key), key+compressedSuffix)
		}
		pipe := s.redis.Pipeline()
		pipe.Unlink(s.ctx, physical...)
		pipe.Publish(s.ctx, "bsb:go:invalidate", strings.Join(keys, "\n"))
		if s.C.Redis.DragonflyMode {
			for _, key := range keys {
				pipe.Publish(s.ctx, "__redis__:invalidate", key)
			}
		}
		_, _ = pipe.Exec(s.ctx)
	}
}
func (s *Server) labelKey(id string) string { return "go:label:" + s.version + ":id:" + id }

func (s *Server) videoKeys(id string) []string {
	prefix := sha(id)[:4]
	return []string{"go:video:" + id, "go:prefix:" + prefix, "go:label:" + s.version + ":prefix:" + prefix, s.labelKey(id), "go:port:" + id, "go:port:" + prefix[:3]}
}
func (q *request) invalidateVideo(id string) {
	fn := func() { q.invalidate(q.videoKeys(id)...) }
	if _, ok := q.d.(interface{ Rollback() error }); ok {
		q.after = append(q.after, fn)
	} else {
		fn()
	}
}

var limitScript = redis.NewScript(`local n=redis.call('incr',KEYS[1]); if n==1 then redis.call('pexpire',KEYS[1],ARGV[1]) end; return n`)

type counter struct {
	mu  sync.Mutex
	end int64
	n   int
}

func (q *request) allow(l Limit) bool {
	if l.Max <= 0 || l.WindowMs <= 0 {
		return true
	}
	key := "rl:go:" + q.name + ":" + sha(q.ip)
	if q.redis != nil {
		n, e := limitScript.Run(q.ctx, q.redis, []string{key}, l.WindowMs).Int()
		if e == nil {
			return n <= l.Max
		}
		return isPanel(q.name)
	}
	v, _ := q.limits.LoadOrStore(key, &counter{})
	n := v.(*counter)
	n.mu.Lock()
	defer n.mu.Unlock()
	now := time.Now().UnixMilli()
	if n.end <= now {
		n.n = 0
		n.end = now + int64(l.WindowMs)
	}
	n.n++
	return n.n <= l.Max
}
