package server

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"math"
	"os"
	osexec "os/exec"
	"testing"
	"time"
)

func TestLZ4Compatibility(t *testing.T) {
	// Raw lz4-napi output for the fixture below, including its size prefix.
	expected := []byte("一个测试" + string(bytes.Repeat([]byte("abc"), 15)))
	block, _ := hex.DecodeString("39000000ff00e4b880e4b8aae6b58be8af9561626303001160616263616263")
	got, err := decompressCache([]byte(base64.StdEncoding.EncodeToString(block)))
	if err != nil || !bytes.Equal(got, expected) {
		t.Fatal("Node block", err)
	}
	for _, sample := range [][]byte{expected, {}, []byte("abc"), bytes.Repeat(expected, 3000)} {
		b, err := compressCache(sample)
		if err != nil {
			t.Fatal(err)
		}
		got, err := decompressCache(b)
		if err != nil || !bytes.Equal(got, sample) {
			t.Fatal("round trip", len(sample), err)
		}
	}
	for _, bad := range []string{"broken", "/////wA=", "BgAAADB4eXo="} {
		if _, err := decompressCache([]byte(bad)); err == nil {
			t.Fatal("bad entry accepted")
		}
	}
	if os.Getenv("BSB_GO_NODE") == "1" {
		b, err := compressCache(expected)
		if err != nil {
			t.Fatal(err)
		}
		cmd := osexec.Command("node", "-e", `require('lz4-napi').uncompress(Buffer.from(process.argv[1],'base64')).then(b=>process.stdout.write(b))`, string(b))
		cmd.Dir = "../.."
		v, err := cmd.Output()
		if err != nil || !bytes.Equal(v, expected) {
			t.Fatal("Go to Node LZ4", err)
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
	s.cacheWrite(s.ctx, key, []byte("primary"), time.Minute)
	b, err := compressCache([]byte("replica"))
	if err != nil {
		t.Fatal(err)
	}
	if err = s.redisRead.Set(s.ctx, key+".c", b, time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if v, err := s.cacheRead(s.ctx, key); err != nil || string(v) != "replica" {
		t.Fatal("read replica", err)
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
	if s.redis.Exists(s.ctx, key+".c").Val() != 0 {
		t.Fatal("compressed key survived invalidation")
	}
	_, gen := s.cache.get(key)
	s.cache.set(key, []byte("cached"), time.Minute, gen)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		s.redis.Publish(s.ctx, channel, key+".c")
		if cached, _ := s.cache.get(key); cached == nil {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("Dragonfly invalidation did not reach local cache")
}
