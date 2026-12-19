package server

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"io"
	"math/rand/v2"
	"net"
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

// A complete LZ4 frame signals its own end. Reaching the end of the Redis
// value while the decoder is still reading a block or checksum is truncation.
type cacheFrameReader struct{ *bytes.Reader }

func (r cacheFrameReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

func decompressCache(data []byte) ([]byte, error) {
	// Bound decoded size independently of any size declared in the frame.
	src := cacheFrameReader{bytes.NewReader(data)}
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
func (s *Server) cacheRead(ctx context.Context, key string) ([]byte, error) {
	compressed := s.compressed(key)
	if compressed {
		key += compressedSuffix
	}
	get := func(client *redis.Client) ([]byte, error) {
		if ms := s.C.Redis.GetTimeout; ms > 0 {
			limited, cancel := context.WithTimeout(ctx, time.Duration(ms)*time.Millisecond)
			defer cancel()
			return client.Get(limited, key).Bytes()
		}
		return client.Get(ctx, key).Bytes()
	}
	var data []byte
	var err error
	if s.redisRead != nil && s.redisRetryAt.Load() <= time.Now().UnixMilli() && useReplica(s.C.RedisRead.Weight) {
		data, err = get(s.redisRead)
		if err != nil && err != redis.Nil && ctx.Err() == nil {
			s.redisRetryAt.Store(time.Now().Add(30 * time.Second).UnixMilli())
		}
	}
	if data == nil {
		data, err = get(s.redis)
	}
	if err == nil && compressed {
		return decompressCache(data)
	}
	return data, err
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
	if token == "" {
		return
	}
	reservation := fillKey(key)
	if s.compressed(key) {
		encoded, err := compressCache(data)
		if err != nil {
			return
		}
		key += compressedSuffix
		data = encoded
	}
	finishFill.Run(ctx, s.redis, []string{reservation, key}, token, max(1, ttl.Milliseconds()), data)
}
