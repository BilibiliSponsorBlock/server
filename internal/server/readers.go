package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"math/rand/v2"
	"net"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/pierrec/lz4/v4"
	"github.com/redis/go-redis/v9"
)

func useReplica(weight float64) bool { return weight > 0 && rand.Float64() < weight/(1+weight) }

// Transactions keep a single connection even when they span both schemas.
func (q *request) privateExecutor() executor {
	if q.d == q.db && q.privateDB != nil {
		return q.privateDB
	}
	return q.d
}

func (q *request) segmentRows(query string, args ...any) []M {
	cfg := q.C.PostgresReadOnly
	if q.d != q.db || q.replica == nil || q.pgRetryAt.Load() > time.Now().UnixMilli() || !useReplica(cfg.Weight) {
		return q.all(query, args...)
	}
	ctx, cancel := context.WithTimeout(q.ctx, time.Duration(cfg.ReadTimeout)*time.Millisecond)
	defer cancel()
	var out []M
	err := guard(func() error { out = rows(ctx, q.replica, query, args...); return nil })
	if err == nil {
		return out
	}
	if !cfg.FallbackOnFail || q.ctx.Err() != nil || cfg.StopRetryThreshold > 0 && q.db.Stats().InUse >= cfg.StopRetryThreshold {
		must(err)
	}
	q.pgRetryAt.Store(time.Now().Add(30 * time.Second).UnixMilli())
	return q.all(query, args...)
}

func openPool(d Database, readOnly bool) (*sql.DB, error) {
	dsn := d.dsn(d.DB)
	if readOnly {
		dsn += "&default_transaction_read_only=on"
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(d.Max)
	db.SetMaxIdleConns(d.Max)
	db.SetConnMaxIdleTime(time.Minute)
	return db, nil
}
func redisClient(r RedisConfig) *redis.Client {
	return redis.NewClient(&redis.Options{Addr: net.JoinHostPort(r.Socket.Host, strconv.Itoa(r.Socket.Port)), DB: r.Database, Username: r.Username, Password: r.Password, ReadTimeout: time.Duration(max(100, r.GetTimeout)) * time.Millisecond, WriteTimeout: time.Second, DialTimeout: 3 * time.Second, MaxRetries: -1, ContextTimeoutEnabled: true})
}

const (
	compressedSuffix = ".lz4"
	maxCacheValue    = 32 << 20
)

func compressCache(data []byte) ([]byte, error) {
	if len(data) > maxCacheValue {
		return nil, errors.New("oversize cache entry")
	}
	var buf bytes.Buffer
	w := lz4.NewWriter(&buf)
	if err := w.Apply(lz4.BlockSizeOption(lz4.Block64Kb)); err != nil {
		return nil, err
	}
	if _, err := w.Write(data); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

var lz4FrameMagic = []byte{0x04, 0x22, 0x4d, 0x18}

func decompressCache(data []byte) ([]byte, error) {
	if !bytes.HasPrefix(data, lz4FrameMagic) {
		return nil, errors.New("invalid LZ4 cache entry")
	}
	// Bound decoded size independently of any size declared in the frame.
	src := bytes.NewReader(data)
	r := lz4.NewReader(src)
	plain, err := io.ReadAll(io.LimitReader(r, maxCacheValue+1))
	if err != nil || len(plain) > maxCacheValue || src.Len() != 0 {
		return nil, errors.New("invalid LZ4 cache entry")
	}
	return plain, nil
}

func (s *Server) compressed(key string) bool {
	return s.C.Redis.UseCompression && !strings.HasPrefix(key, "sha.hash.")
}
func (s *Server) useRedisReplica() bool {
	return s.redisRead != nil && s.redisRetryAt.Load() <= time.Now().UnixMilli() && useReplica(s.C.RedisRead.Weight)
}

func (s *Server) redisReadContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if ms := s.C.Redis.GetTimeout; ms > 0 {
		return context.WithTimeout(ctx, time.Duration(ms)*time.Millisecond)
	}
	return ctx, func() {}
}

func (s *Server) cacheRead(ctx context.Context, key string) ([]byte, error) {
	compressed := s.compressed(key)
	if compressed {
		key += compressedSuffix
	}
	get := func(client *redis.Client) ([]byte, error) {
		limited, cancel := s.redisReadContext(ctx)
		defer cancel()
		data, err := client.Get(limited, key).Bytes()
		if err == nil && compressed {
			return decompressCache(data)
		}
		return data, err
	}
	if s.useRedisReplica() {
		data, err := get(s.redisRead)
		if err == nil || errors.Is(err, redis.Nil) {
			return data, err
		}
		if ctx.Err() == nil {
			s.redisRetryAt.Store(time.Now().Add(30 * time.Second).UnixMilli())
		}
	}
	return get(s.redis)
}

// Fall back to primary only on replica connection/timeout errors or corrupt entries, not normal misses.
func (s *Server) cacheReadMany(ctx context.Context, keys []string) map[string][]byte {
	hits := make(map[string][]byte, len(keys))
	read := func(client *redis.Client, target []string) ([]string, bool) {
		if len(target) == 0 {
			return nil, false
		}
		physical := make([]string, len(target))
		for i, key := range target {
			if s.compressed(key) {
				physical[i] = key + compressedSuffix
			} else {
				physical[i] = key
			}
		}
		limited, cancel := s.redisReadContext(ctx)
		values, err := client.MGet(limited, physical...).Result()
		cancel()
		if err != nil {
			if client == s.redisRead && ctx.Err() == nil {
				s.redisRetryAt.Store(time.Now().Add(30 * time.Second).UnixMilli())
			}
			return target, true
		}
		var corrupt []string
		for i, v := range values {
			value, ok := v.(string)
			if !ok {
				continue
			}
			key, data := target[i], []byte(value)
			if s.compressed(key) {
				data, err = decompressCache(data)
				if err != nil {
					corrupt = append(corrupt, key)
					continue
				}
			}
			hits[key] = data
		}
		return corrupt, false
	}
	if s.useRedisReplica() {
		retry, failed := read(s.redisRead, keys)
		if failed || len(retry) > 0 {
			read(s.redis, retry)
		}
		return hits
	}
	read(s.redis, keys)
	return hits
}

func fillKey(key string) string { return "go:fill:" + key }

var finishFill = redis.NewScript(`
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('PSETEX', KEYS[2], ARGV[2], ARGV[3])
redis.call('DEL', KEYS[1])
return 1`)

func (s *Server) cacheWrite(ctx context.Context, key string, data []byte, ttl time.Duration, token string) {
	if ttl <= 0 {
		return
	}
	if strings.HasPrefix(key, "sha.hash.") {
		s.redis.Set(ctx, key, data, ttl)
		return
	}
	s.cacheFill(ctx, nil, key, data, ttl, token)
}

func (s *Server) cacheFill(ctx context.Context, pipe redis.Pipeliner, key string, data []byte, ttl time.Duration, token string) func() {
	if token == "" || ttl <= 0 {
		return nil
	}
	reservation := fillKey(key)
	if s.compressed(key) {
		encoded, err := compressCache(data)
		if err != nil {
			return nil
		}
		key += compressedSuffix
		data = encoded
	}
	keys := []string{reservation, key}
	ms := max(1, ttl.Milliseconds())
	if pipe != nil {
		cmd := finishFill.EvalSha(ctx, pipe, keys, token, ms, data)
		return func() {
			if err := cmd.Err(); err != nil && redis.HasErrorPrefix(err, "NOSCRIPT") {
				finishFill.Eval(ctx, pipe, keys, token, ms, data)
			}
		}
	}
	finishFill.Run(ctx, s.redis, keys, token, ms, data)
	return nil
}

// Coalesce identical misses without changing SQL order. Reserve each key before
// reading PostgreSQL so invalidation can cancel just that key's Redis write.
func (q *request) fillBatch(scope string, ids []string, gens map[string]uint64, key func(string) string, ttl time.Duration, load func() map[string]json.RawMessage) map[string]json.RawMessage {
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = key(id) + ":" + strconv.FormatUint(gens[id], 10)
	}
	slices.Sort(parts)
	v, err, _ := q.flight.Do(scope+string(encode(parts)), func() (any, error) {
		var pipe redis.Pipeliner
		var token string
		if q.redis != nil {
			token = uuid()
			pipe = q.redis.Pipeline()
			for _, id := range ids {
				pipe.Set(q.ctx, fillKey(key(id)), token, 2*time.Minute)
			}
			if _, err := pipe.Exec(q.ctx); err != nil {
				pipe = nil
			}
		}
		var values map[string]json.RawMessage
		if err := guard(func() error { values = load(); return nil }); err != nil {
			return nil, err
		}
		var retries []func()
		for id, b := range values {
			k := key(id)
			q.cache.set(k, b, ttl, gens[id])
			if pipe != nil {
				if retry := q.cacheFill(q.ctx, pipe, k, b, ttl, token); retry != nil {
					retries = append(retries, retry)
				}
			}
		}
		if pipe != nil {
			if _, err := pipe.Exec(q.ctx); err != nil {
				// Exec drains the pipeline. Requeue only commands missing the script.
				for _, retry := range retries {
					retry()
				}
				if pipe.Len() > 0 {
					_, _ = pipe.Exec(q.ctx)
				}
			}
		}
		return values, nil
	})
	must(err)
	return v.(map[string]json.RawMessage)
}
