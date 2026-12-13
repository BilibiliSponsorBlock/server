package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"errors"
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

// lz4-napi encodes the original length in little-endian order, followed by
// one raw LZ4 block. Bound allocations even for malformed Redis values.
const maxCacheValue = 32 << 20

func compressCache(data []byte) ([]byte, error) {
	if len(data) > maxCacheValue {
		return nil, errors.New("oversize cache entry")
	}
	buf := make([]byte, 4+lz4.CompressBlockBound(len(data)))
	binary.LittleEndian.PutUint32(buf, uint32(len(data)))
	var compressor lz4.Compressor
	n, err := compressor.CompressBlock(data, buf[4:])
	if err != nil {
		return nil, err
	}
	if n == 0 {
		return nil, errors.New("empty LZ4 block")
	}
	return []byte(base64.StdEncoding.EncodeToString(buf[:n+4])), nil
}
func decompressCache(data []byte) ([]byte, error) {
	if len(data) > base64.StdEncoding.EncodedLen(lz4.CompressBlockBound(maxCacheValue)+4) {
		return nil, errors.New("oversize compressed entry")
	}
	block, err := base64.StdEncoding.DecodeString(string(data))
	if err != nil || len(block) < 5 {
		return nil, errors.New("invalid LZ4 header")
	}
	size := binary.LittleEndian.Uint32(block)
	if size > maxCacheValue {
		return nil, errors.New("invalid LZ4 length")
	}
	plain := make([]byte, size)
	n, err := lz4.UncompressBlock(block[4:], plain)
	if err != nil || n != len(plain) {
		return nil, errors.New("invalid LZ4 data")
	}
	return plain, nil
}
func (s *Server) compressed(key string) bool {
	return s.C.Redis.UseCompression && !strings.HasPrefix(key, "sha.hash.")
}
func (s *Server) cacheRead(ctx context.Context, key string) ([]byte, error) {
	compressed := s.compressed(key)
	if compressed {
		key += ".c"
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
func (s *Server) cacheWrite(ctx context.Context, key string, data []byte, ttl time.Duration) {
	if s.compressed(key) {
		encoded, err := compressCache(data)
		if err != nil {
			return
		}
		key += ".c"
		data = encoded
	}
	s.redis.Set(ctx, key, data, ttl)
}
