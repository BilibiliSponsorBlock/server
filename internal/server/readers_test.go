package server

import (
	"bytes"
	"math"
	"testing"
	"time"
)

func TestLZ4CacheCodec(t *testing.T) {
	expected := []byte("一个测试abc")
	for _, sample := range [][]byte{expected, {}, []byte("abc"), bytes.Repeat(expected, 10000)} {
		b, err := compressCache(sample)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.HasPrefix(b, []byte{0x04, 0x22, 0x4d, 0x18}) {
			t.Fatal("missing LZ4 frame magic")
		}
		got, err := decompressCache(b)
		if err != nil || !bytes.Equal(got, sample) {
			t.Fatal("round trip", len(sample), err)
		}
	}
	if _, err := compressCache(make([]byte, maxCacheValue+1)); err == nil {
		t.Fatal("oversized entry accepted")
	}
	frame, err := compressCache(expected)
	if err != nil {
		t.Fatal(err)
	}
	for i := range frame {
		if _, err := decompressCache(frame[:i]); err == nil {
			t.Errorf("accepted frame truncated at byte %d", i)
		}
	}
	corruptChecksum := bytes.Clone(frame)
	corruptChecksum[len(corruptChecksum)-1] ^= 0xff
	for _, bad := range [][]byte{
		[]byte("broken"),
		[]byte("AwAAADB4eXo="),
		append(bytes.Clone(frame), 0),
		append(bytes.Clone(frame), 1, 2, 3, 4),
		corruptChecksum,
		{0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0},
	} {
		if _, err := decompressCache(bad); err == nil {
			t.Fatalf("bad entry accepted: %x", bad)
		}
	}
}

func TestReplicaRouting(t *testing.T) {
	reader := fixture(t)
	seed(t, reader, "on-replica")
	c := testConfig(t)
	c.Postgres.DB += "_routing"
	c.PostgresPrivateMax = 2
	c.PostgresReadOnly = reader.C.Postgres
	c.PostgresReadOnly.Enabled = true
	c.PostgresReadOnly.Weight = math.MaxFloat64
	c.PostgresReadOnly.ReadTimeout = 1000
	c.PostgresReadOnly.FallbackOnFail = true
	c.Redis.Enabled = true
	c.Redis.DragonflyMode = true
	c.Redis.UseCompression = true
	c.RedisRead = c.Redis
	c.RedisRead.Database = 13
	c.RedisRead.Weight = math.MaxFloat64
	s, err := New(c)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	q := request{Server: s, d: s.db, ctx: s.ctx}
	if q.privateExecutor() != s.privateDB || s.privateDB.Stats().MaxOpenConnections != 2 {
		t.Fatal("private pool")
	}
	if v := q.segmentRows(`SELECT current_database() AS db,current_setting('transaction_read_only') AS ro`)[0]; v["db"] != reader.C.Postgres.DB || v["ro"] != "on" {
		t.Fatal(v)
	}
	q.transaction(func() result {
		if q.privateExecutor() != q.d || q.segmentRows("SELECT current_database() AS db")[0]["db"] != c.Postgres.DB {
			t.Fatal("transaction escaped")
		}
		return status(200)
	})
	s.replica.Close()
	if q.segmentRows("SELECT current_database() AS db")[0]["db"] != c.Postgres.DB || s.pgRetryAt.Load() <= time.Now().UnixMilli() {
		t.Fatal("postgres fallback")
	}
	key := "go:fixture:" + uuid()
	if err := s.redis.Set(s.ctx, key+".c", "obsolete", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if data, err := s.cacheRead(s.ctx, key); err == nil || data != nil {
		t.Fatal("obsolete key read")
	}
	if err := s.redis.Set(s.ctx, key+compressedSuffix, "broken", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if got := s.cached(s.ctx, key, time.Minute, func() []byte { return []byte("primary") }); string(got) != "primary" {
		t.Fatal("corrupt entry did not fall back")
	}
	b, err := compressCache([]byte("replica"))
	if err != nil {
		t.Fatal(err)
	}
	if err = s.redisRead.Set(s.ctx, key+compressedSuffix, b, time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if v, err := s.cacheRead(s.ctx, key); err != nil || string(v) != "replica" {
		t.Fatal("read replica", err)
	}
	other := key + ":other"
	s.cached(s.ctx, other, time.Minute, func() []byte { return []byte("primary only") })
	if hits := s.cacheReadMany(s.ctx, []string{key, other, key + ":absent"}); len(hits) != 2 || string(hits[key]) != "replica" || string(hits[other]) != "primary only" {
		t.Fatal("batch must keep replica hits and retry misses on primary", hits)
	}
	s.redisRead.Close()
	if v, err := s.cacheRead(s.ctx, key); err != nil || string(v) != "primary" || s.redisRetryAt.Load() <= time.Now().UnixMilli() {
		t.Fatal("redis fallback", err)
	}
	channel := "__redis__:invalidate"
	sub := s.redis.Subscribe(s.ctx, channel)
	defer sub.Close()
	if _, err = sub.Receive(s.ctx); err != nil {
		t.Fatal(err)
	}
	s.invalidate(key)
	if v, err := sub.ReceiveTimeout(s.ctx, 2*time.Second); err != nil || v == nil {
		t.Fatal("missing notification", err)
	}
	if s.redis.Exists(s.ctx, key+compressedSuffix).Val() != 0 {
		t.Fatal("compressed key survived invalidation")
	}
	_, gen := s.cache.get(key)
	s.cache.set(key, []byte("cached"), time.Minute, gen)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		s.redis.Publish(s.ctx, channel, key+compressedSuffix)
		if cached, _ := s.cache.get(key); cached == nil {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("Dragonfly invalidation did not reach local cache")
}

func TestRedisLateFill(t *testing.T) {
	s := redisFixture(t)
	for _, compressed := range []bool{false, true} {
		s.C.Redis.UseCompression = compressed
		key := "go:video:" + uuid()
		if err := s.redis.Set(s.ctx, fillKey(key), "old", time.Minute).Err(); err != nil {
			t.Fatal(err)
		}
		s.invalidate(key)
		s.cacheWrite(s.ctx, key, []byte("stale"), time.Minute, "old")
		if b, _ := s.cacheRead(s.ctx, key); b != nil {
			t.Fatal("invalidated fill survived")
		}
		s.cached(s.ctx, key, time.Minute, func() []byte { return []byte("fresh") })
		s.cacheWrite(s.ctx, key, []byte("stale"), time.Minute, "old")
		if b, err := s.cacheRead(s.ctx, key); err != nil || string(b) != "fresh" {
			t.Fatal(string(b), err)
		}
	}
}
