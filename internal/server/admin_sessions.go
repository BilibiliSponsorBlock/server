package server

import (
	"cmp"
	"errors"
	"math"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// Device descriptions are hints only. Keep neither the raw User-Agent nor a full IP.
func adminDevice(agent string) string {
	pick := func(fallback string, pairs ...string) string {
		for i := 0; i < len(pairs); i += 2 {
			if strings.Contains(agent, pairs[i]) {
				return pairs[i+1]
			}
		}
		return fallback
	}
	browser := pick("未知浏览器", "Edg/", "Edge", "EdgA/", "Edge", "EdgiOS/", "Edge", "OPR/", "Opera",
		"Firefox/", "Firefox", "FxiOS/", "Firefox", "Chrome/", "Chrome", "CriOS/", "Chrome", "Safari/", "Safari")
	os := pick("未知系统", "iPhone", "iOS", "iPad", "iPadOS", "Android", "Android", "Windows", "Windows",
		"Macintosh", "macOS", "CrOS", "ChromeOS", "Linux", "Linux")
	return browser + " · " + os
}

func adminNetwork(ip string) string {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return ""
	}
	addr = addr.Unmap()
	bits := 48
	if addr.Is4() {
		bits = 24
	}
	return netip.PrefixFrom(addr, bits).Masked().String()
}

func (q *request) createAdminSession(a adminIdentity, key string, lifetime time.Duration) error {
	now := time.Now()
	value := text(now.Add(adminMaxLifetime).UnixMilli()) + ":" + text(now.Add(adminRenewInterval).UnixMilli())
	index := a.prefix + "sessions"
	_, err := q.redis.TxPipelined(q.ctx, func(p redis.Pipeliner) error {
		if old := q.adminKey(a, "session"); old != "" {
			p.Del(q.ctx, old, old+":info")
			p.ZRem(q.ctx, index, old)
		}
		p.Set(q.ctx, key, value, lifetime)
		p.HSet(q.ctx, key+":info", "device", adminDevice(q.r.UserAgent()), "network", adminNetwork(q.ip), "activity", now.UnixMilli())
		p.PExpire(q.ctx, key+":info", lifetime)
		p.ZRemRangeByScore(q.ctx, index, "-inf", text(now.UnixMilli()))
		p.ZAdd(q.ctx, index, redis.Z{Score: float64(now.Add(lifetime).UnixMilli()), Member: key})
		p.Expire(q.ctx, index, adminMaxLifetime)
		return nil
	})
	return err
}

// Older releases did not index sessions. Backfill on first management access,
// using SCAN outside Lua. A marker in the same sorted set also covers index eviction.
func (q *request) adminSessionKeys(a adminIdentity) ([]string, error) {
	index, prefix := a.prefix+"sessions", a.prefix+"session:"
	valid := func(key string) bool { return strings.HasPrefix(key, prefix) && userRE.MatchString(key[len(prefix):]) }
	if _, err := q.redis.ZScore(q.ctx, index, "indexed").Result(); errors.Is(err, redis.Nil) {
		var found []string
		iter := q.redis.Scan(q.ctx, 0, prefix+"*", 512).Iterator()
		for iter.Next(q.ctx) {
			key := iter.Val()
			if valid(key) {
				found = append(found, key)
			}
		}
		if err := iter.Err(); err != nil {
			return nil, err
		}
		var items []redis.Z
		if len(found) > 0 {
			ttls := make([]*redis.DurationCmd, len(found))
			_, err := q.redis.Pipelined(q.ctx, func(p redis.Pipeliner) error {
				for i, key := range found {
					ttls[i] = p.PTTL(q.ctx, key)
				}
				return nil
			})
			if err != nil {
				return nil, err
			}
			now := time.Now()
			for i, cmd := range ttls {
				if ttl := cmd.Val(); ttl > 0 {
					items = append(items, redis.Z{Score: float64(now.Add(ttl).UnixMilli()), Member: found[i]})
				}
			}
		}
		_, err = q.redis.TxPipelined(q.ctx, func(p redis.Pipeliner) error {
			if len(items) > 0 {
				p.ZAddNX(q.ctx, index, items...)
			}
			p.ZAdd(q.ctx, index, redis.Z{Score: math.Inf(1), Member: "indexed"})
			p.Expire(q.ctx, index, adminMaxLifetime)
			return nil
		})
		if err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	var rangeCmd *redis.StringSliceCmd
	_, err := q.redis.Pipelined(q.ctx, func(p redis.Pipeliner) error {
		p.ZRemRangeByScore(q.ctx, index, "-inf", text(q.now))
		rangeCmd = p.ZRange(q.ctx, index, 0, -1)
		return nil
	})
	if err != nil {
		return nil, err
	}
	keys := rangeCmd.Val()
	keys = slices.DeleteFunc(keys, func(key string) bool { return !valid(key) })
	if current := q.adminKey(a, "session"); !slices.Contains(keys, current) {
		keys = append(keys, current)
	}
	return keys, nil
}

type adminSessionInfo struct {
	ID         string `json:"id"`
	Current    bool   `json:"current"`
	Device     string `json:"device"`
	Network    string `json:"network"`
	CreatedAt  int64  `json:"createdAt,omitempty"`
	ActivityAt int64  `json:"activityAt,omitempty"`
	ExpiresAt  int64  `json:"expiresAt"`
	Deadline   int64  `json:"deadline,omitempty"`
}

func (q *request) listAdminSessions(current string, keys []string) result {
	type lookup struct {
		value *redis.StringCmd
		ttl   *redis.DurationCmd
		info  *redis.MapStringStringCmd
	}
	reads := make([]lookup, len(keys))
	_, err := q.redis.Pipelined(q.ctx, func(p redis.Pipeliner) error {
		for i, key := range keys {
			reads[i] = lookup{p.Get(q.ctx, key), p.PTTL(q.ctx, key), p.HGetAll(q.ctx, key+":info")}
		}
		return nil
	})
	if err != nil && !errors.Is(err, redis.Nil) {
		return problem(503, "无法读取登录会话")
	}
	checkedAt := time.Now().UnixMilli()
	items := make([]adminSessionInfo, 0, len(keys))
	for i, r := range reads {
		if r.ttl.Err() != nil || r.info.Err() != nil || r.value.Err() != nil && !errors.Is(r.value.Err(), redis.Nil) {
			return problem(503, "无法读取登录会话")
		}
		deadline, valid := adminSessionDeadline(r.value.Val(), checkedAt)
		if !valid || r.ttl.Val() <= 0 {
			continue
		}
		info := r.info.Val()
		// The display ID is a second, scoped hash. It cannot authenticate a request.
		item := adminSessionInfo{
			ID: sha(keys[i]), Current: keys[i] == current,
			Device: info["device"], Network: info["network"],
			ExpiresAt: checkedAt + r.ttl.Val().Milliseconds(), Deadline: deadline,
		}
		if deadline > 0 {
			item.CreatedAt = deadline - adminMaxLifetime.Milliseconds()
			item.ExpiresAt = min(item.ExpiresAt, deadline)
		}
		item.ActivityAt, _ = strconv.ParseInt(info["activity"], 10, 64)
		items = append(items, item)
	}
	slices.SortFunc(items, func(a, b adminSessionInfo) int {
		if a.Current != b.Current {
			if a.Current {
				return -1
			}
			return 1
		}
		return cmp.Compare(b.ActivityAt, a.ActivityAt)
	})
	if len(items) == 0 || !items[0].Current {
		return problem(401, "登录已过期，请重新登录")
	}
	return ok(M{"items": items})
}

// Check the caller again in the same atomic step as deletion. The server chooses
// all keys from the authenticated scope, never from request-supplied Redis keys.
var adminRevokeScript = redis.NewScript(`
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
local n = 0
for i = 3, #KEYS, 2 do
    if KEYS[i] ~= KEYS[1] then
        n = n + redis.call('DEL', KEYS[i])
        redis.call('DEL', KEYS[i+1])
        redis.call('ZREM', KEYS[2], KEYS[i])
    end
end
return n
`)

func (q *request) adminSessions(a adminIdentity) result {
	current := q.adminKey(a, "session")
	id, _ := q.body["id"].(string)
	others := q.body["others"] == true
	if len(q.query) != 0 || q.name == "sessions/revoke" && (len(q.body) != 1 || !others && !userRE.MatchString(id)) {
		return problem(400, "会话参数无效")
	}
	if id == sha(current) {
		return problem(400, "请使用退出登录结束当前会话")
	}
	keys, err := q.adminSessionKeys(a)
	if err != nil {
		return problem(503, "无法读取登录会话")
	}
	if q.name == "sessions" {
		return q.listAdminSessions(current, keys)
	}
	targets := []string{current, a.prefix + "sessions"}
	for _, key := range keys {
		if key != current && (others || sha(key) == id) {
			targets = append(targets, key, key+":info")
		}
	}
	n, err := adminRevokeScript.Run(q.ctx, q.redis, targets).Int()
	if err != nil {
		return problem(503, "撤销会话失败，请重试")
	}
	if n < 0 {
		return problem(401, "登录已过期，请重新登录")
	}
	return ok(M{"revoked": n})
}
