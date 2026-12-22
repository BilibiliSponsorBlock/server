package server

import (
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/redis/go-redis/v9"
	"golang.org/x/crypto/argon2"
)

const (
	adminLifetime      = 48 * time.Hour
	adminRenewInterval = time.Hour
	adminMaxLifetime   = 30 * 24 * time.Hour
	setupLifetime      = 5 * time.Minute
)

// Bound Argon2 memory independently of the network rate limits.
var adminHashSlots = make(chan struct{}, 2)

type adminIdentity struct {
	role, id, prefix string
}

func (q *request) adminIdentity() adminIdentity {
	c := &q.C
	role, id := "primary", c.AdminUserID
	if c.Mode == "mirror" {
		role, id = "mirror", c.Mirror.AdminUserID
	}
	if a := q.adminID; a.role == role && a.id == id {
		return a
	}
	scope := strings.Join([]string{role, id, c.Postgres.Host, text(c.Postgres.Port), c.Postgres.DB, c.Mirror.PublicURL}, "\x00")
	return adminIdentity{role, id, "bsb:admin:" + sha(scope) + ":"}
}

func (a adminIdentity) configured() bool {
	_, err := hex.DecodeString(a.id)
	return len(a.id) == 64 && err == nil && a.id == strings.ToLower(a.id)
}

// IDs use the existing public user ID format. Never accept that public digest
// as a login credential and do not cache the raw ID or its intermediate hashes.
func (a adminIdentity) matches(raw string) bool {
	return raw != "" && len(raw) <= 1024 && subtle.ConstantTimeCompare([]byte(hash(raw, 5000)), []byte(a.id)) == 1
}

func adminSecret() string {
	var secret [32]byte
	_, _ = rand.Read(secret[:])
	return base64.RawURLEncoding.EncodeToString(secret[:])
}

// NewAdminID generates a bootstrap credential locally; only digest belongs in configuration.
func NewAdminID() (raw, digest string) {
	raw = adminSecret()
	return raw, hash(raw, 5000)
}

func adminPassword(password string, salt []byte) []byte {
	return argon2.IDKey([]byte(password), salt, 3, 64*1024, 1, 32)
}

func (a adminIdentity) cookie(kind string) string { return "bsb_" + a.role + "_" + kind }

func (q *request) adminCookie(a adminIdentity, kind, value string, lifetime time.Duration) {
	http.SetCookie(q.w, &http.Cookie{Name: a.cookie(kind), Value: value, Path: "/admin/", MaxAge: int(lifetime.Seconds()),
		HttpOnly: true, Secure: q.adminHTTPS(q.r), SameSite: http.SameSiteStrictMode})
}

func (q *request) adminKey(a adminIdentity, kind string) string {
	cookie, err := q.r.Cookie(a.cookie(kind))
	if err != nil || len(cookie.Value) != 43 {
		return ""
	}
	return a.prefix + kind + ":" + sha(cookie.Value)
}

func (q *request) adminSession(a adminIdentity) (bool, error) {
	key := q.adminKey(a, "session")
	if key == "" {
		return false, nil
	}
	value, err := q.redis.Get(q.ctx, key).Result()
	if errors.Is(err, redis.Nil) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	_, valid := adminSessionDeadline(value, q.now)
	return valid, nil
}

// Sessions issued before sliding expiration only have a Redis TTL.
func adminSessionDeadline(value string, now int64) (int64, bool) {
	if value == "1" {
		return 0, true
	}
	deadline, next, ok := strings.Cut(value, ":")
	expires, deadlineErr := strconv.ParseUint(deadline, 10, 53)
	renewAt, nextErr := strconv.ParseUint(next, 10, 53)
	return int64(expires), ok && deadlineErr == nil && nextErr == nil && renewAt <= expires && int64(expires) > now
}

// Only explicit activity renews a session. Check and update atomically so concurrent
// tabs cannot renew twice, and a late request cannot recreate a revoked session.
// Return the new cookie lifetime (0 if unchanged, -1 if invalid) and retry delay in ms.
var adminActivityScript = redis.NewScript(`
local value = redis.call('GET', KEYS[1])
if not value then return {-1, 0} end
local now, idle, interval = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
-- Old sessions lack an issuance time. Honor their original TTL without extending it.
if value == '1' then return {0, interval} end
local deadline, nextRenew = string.match(value, '^(%d+):(%d+)$')
deadline, nextRenew = tonumber(deadline), tonumber(nextRenew)
if not deadline or not nextRenew or deadline >= 2^53 or nextRenew > deadline or deadline <= now then return {-1, 0} end
if redis.call('EXISTS', KEYS[2]) == 1 then
    redis.call('HSET', KEYS[2], 'activity', now)
end
if now < nextRenew then return {0, nextRenew - now} end
local expires = math.min(now + idle, deadline)
nextRenew = expires == deadline and deadline or now + interval
redis.call('SET', KEYS[1], deadline .. ':' .. nextRenew, 'PXAT', expires, 'XX')
redis.call('PEXPIREAT', KEYS[2], expires)
redis.call('ZADD', KEYS[3], expires, KEYS[1])
redis.call('PEXPIRE', KEYS[3], ARGV[4])
return {expires - now, nextRenew - now}
`)

func (q *request) adminActivity(a adminIdentity) result {
	key := q.adminKey(a, "session")
	if key == "" {
		return problem(401, "登录已过期，请重新登录")
	}
	times, err := adminActivityScript.Run(q.ctx, q.redis, []string{key, key + ":info", a.prefix + "sessions"},
		q.now, adminLifetime.Milliseconds(), adminRenewInterval.Milliseconds(), adminMaxLifetime.Milliseconds()).Int64Slice()
	if err != nil {
		return problem(503, "管理会话服务不可用")
	}
	if times[0] < 0 {
		return problem(401, "登录已过期，请重新登录")
	}
	// MaxAge is in whole seconds. Zero would create a browser-session cookie.
	if times[0] >= time.Second.Milliseconds() {
		cookie, _ := q.r.Cookie(a.cookie("session")) // already validated by adminKey
		q.adminCookie(a, "session", cookie.Value, time.Duration(times[0])*time.Millisecond)
	}
	return ok(M{"retryAfterMs": times[1]})
}

func (q *request) adminGrant(a adminIdentity, kind string, lifetime time.Duration) result {
	secret := adminSecret()
	key := a.prefix + kind + ":" + sha(secret)
	var err error
	if kind == "session" {
		err = q.createAdminSession(a, key, lifetime)
	} else {
		err = q.redis.Set(q.ctx, key, "1", lifetime).Err()
	}
	if err != nil {
		return problem(503, "无法创建管理会话，请检查 Redis 后重试")
	}
	q.adminCookie(a, kind, secret, lifetime)
	return ok(M{"ok": true})
}

func (q *request) adminLogout(a adminIdentity) result {
	_, err := q.redis.TxPipelined(q.ctx, func(p redis.Pipeliner) error {
		if key := q.adminKey(a, "session"); key != "" {
			p.Del(q.ctx, key, key+":info")
			p.ZRem(q.ctx, a.prefix+"sessions", key)
		}
		if key := q.adminKey(a, "setup"); key != "" {
			p.Del(q.ctx, key)
		}
		return nil
	})
	if err != nil {
		return problem(503, "退出失败，请重试")
	}
	for _, kind := range []string{"session", "setup"} {
		q.adminCookie(a, kind, "", -time.Second)
	}
	return ok(M{"ok": true})
}

func (q *request) adminAuthenticate(a adminIdentity) result {
	// The shared ceiling also applies when a forwarding header is not trustworthy.
	for _, lim := range []struct {
		key string
		max int
	}{{"ip:" + sha(q.ip), 15}, {"total", 100}} {
		n, err := limitScript.Run(q.ctx, q.redis, []string{a.prefix + "attempts:" + lim.key}, 300000).Int()
		if err != nil {
			return problem(503, "登录服务不可用，请检查 Redis")
		}
		if n > lim.max {
			return problem(429, "尝试次数过多，请 5 分钟后重试")
		}
	}
	invalid := problem(401, "管理员 ID 或密码不正确")
	conflict := problem(409, "此管理员已设置密码，请直接登录")
	if q.name != "setup" {
		raw, _ := q.body["adminUserID"].(string)
		if !a.matches(raw) {
			return invalid
		}
	}
	if q.name == "verify" {
		if q.one(`SELECT 1 FROM private.admin_credentials WHERE role=$1 AND id_hash=$2`, a.role, a.id) != nil {
			return conflict
		}
		return q.adminGrant(a, "setup", setupLifetime)
	}
	password, _ := q.body["password"].(string)
	if len(password) > 512 || utf8.RuneCountInString(password) < 12 || strings.TrimSpace(password) == "" {
		if q.name == "login" {
			return invalid
		}
		return problem(400, "密码至少 12 个字符且不超过 512 字节")
	}
	select {
	case adminHashSlots <- struct{}{}:
		defer func() { <-adminHashSlots }()
	default:
		return problem(429, "登录服务繁忙，请稍后重试")
	}
	if q.name == "setup" {
		key := q.adminKey(a, "setup")
		if key == "" {
			return problem(401, "请重新验证管理员 ID")
		}
		err := q.redis.GetDel(q.ctx, key).Err()
		if errors.Is(err, redis.Nil) {
			return problem(401, "验证已过期，请重新验证管理员 ID")
		}
		if err != nil {
			return problem(503, "管理会话服务不可用")
		}
		q.adminCookie(a, "setup", "", -time.Second)
		salt := make([]byte, 16)
		_, _ = rand.Read(salt)
		if q.exec(`INSERT INTO private.admin_credentials(role,id_hash,salt,password_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, a.role, a.id, salt, adminPassword(password, salt)) != 1 {
			return conflict
		}
	} else {
		var salt, digest []byte
		err := q.d.QueryRowContext(q.ctx, `SELECT salt,password_hash FROM private.admin_credentials WHERE role=$1 AND id_hash=$2`, a.role, a.id).Scan(&salt, &digest)
		if errors.Is(err, sql.ErrNoRows) {
			return invalid
		}
		must(err)
		if len(salt) != 16 || subtle.ConstantTimeCompare(digest, adminPassword(password, salt)) != 1 {
			return invalid
		}
	}
	return q.adminGrant(a, "session", adminLifetime)
}
