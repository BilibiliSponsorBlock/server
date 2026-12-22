package server

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/redis/go-redis/v9"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// A shared TTL prevents simultaneous CID reports from sending concurrent upstream requests.
var claim = redis.NewScript(`local n=redis.call('PTTL',KEYS[1]); if n==-1 then return -600000 end; if n>0 then return -n end; if redis.call('SET',KEYS[2],'1','NX','PX',ARGV[1]) then return 0 end; return math.max(1,redis.call('PTTL',KEYS[2]))`)
var cooldownScript = redis.NewScript(`local n=redis.call('PTTL',KEYS[1]);if n~=-1 and n<tonumber(ARGV[1]) then redis.call('SET',KEYS[1],'1','PX',ARGV[1]) end return 1`)

const cooldown = "cidMigration.bilibili.cooldown.v1"

var cidProxyClients sync.Map

func cidProxyClient(proxy string, checkRedirect func(*http.Request, []*http.Request) error) (*http.Client, error) {
	if client, ok := cidProxyClients.Load(proxy); ok {
		return client.(*http.Client), nil
	}
	u, err := url.Parse(proxy)
	if err != nil || u.Host == "" || u.Scheme != "https" && u.Scheme != "http" || strings.Trim(u.Path, "/") != "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("invalid_bilibili_proxy")
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = http.ProxyURL(u)
	client := &http.Client{Transport: tr, Timeout: 10 * time.Second, CheckRedirect: checkRedirect}
	actual, _ := cidProxyClients.LoadOrStore(proxy, client)
	if actual != client {
		tr.CloseIdleConnections()
	}
	return actual.(*http.Client), nil
}

func (q *request) pace(kind string) error {
	if q.redis == nil {
		return errors.New("redis_required")
	}
	delay := 8000
	if kind == "cdn" {
		delay = 500
	}
	for {
		ms, e := claim.Run(q.ctx, q.redis, []string{cooldown, "cidMigration.bilibili." + kind + ".v1"}, delay).Int()
		if e != nil {
			return errors.New("bilibili_rate_limit_unavailable")
		}
		if ms < 0 {
			return errors.New("bilibili_rate_limited")
		}
		if ms == 0 {
			return nil
		}
		select {
		case <-q.ctx.Done():
			return q.ctx.Err()
		case <-time.After(time.Duration(ms) * time.Millisecond):
		}
	}
}
func (q *request) cooldown(hint string) {
	delay := 10 * time.Minute
	if n, e := strconv.Atoi(hint); e == nil && n > 0 {
		delay = max(delay, time.Duration(n)*time.Second)
	} else if d, e := http.ParseTime(hint); e == nil {
		delay = max(delay, time.Until(d))
	}
	cooldownScript.Run(q.ctx, q.redis, []string{cooldown}, delay.Milliseconds())
}
func (q *request) cidFetch(addr, kind string, limit int64) ([]byte, error) {
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			select {
			case <-q.ctx.Done():
				return nil, q.ctx.Err()
			case <-time.After(800 * time.Millisecond):
			}
		}
		if e := q.pace(kind); e != nil {
			return nil, e
		}
		budget := min(limit, (12<<20)-q.downloaded)
		if budget <= 0 {
			return nil, errors.New("preview_byte_budget_exceeded")
		}
		r, e := http.NewRequestWithContext(q.ctx, "GET", addr, nil)
		if e != nil {
			return nil, e
		}
		r.Header.Set("Referer", "https://www.bilibili.com/")
		r.Header.Set("User-Agent", "Mozilla/5.0")
		client := q.client
		proxy := ""
		if kind == "api" {
			proxy = q.C.CIDReplacement.APIProxyURL
		} else if attempt > 0 {
			proxy = q.C.CIDReplacement.CDNFallbackProxyURL
		}
		if proxy != "" {
			client, e = cidProxyClient(proxy, q.client.CheckRedirect)
			if e != nil {
				return nil, e
			}
		}
		res, e := client.Do(r)
		if e != nil {
			q.downloaded += budget
			continue
		}
		b, e := io.ReadAll(io.LimitReader(res.Body, budget+1))
		res.Body.Close()
		q.downloaded += int64(len(b))
		if int64(len(b)) > budget {
			return nil, errors.New("preview_byte_budget_exceeded")
		}
		switch res.StatusCode {
		case 401, 403, 412, 429:
			q.cooldown(res.Header.Get("Retry-After"))
			return nil, errors.New("bilibili_rate_limited")
		case 500, 502, 503, 504:
			continue
		case 200:
			if e == nil {
				return b, nil
			}
		default:
			return nil, errors.New("preview_unavailable")
		}
	}
	return nil, errors.New("preview_unavailable")
}
func (q *request) cidAPI(route string, params url.Values, dst any) error {
	bases := []string{q.C.BilibiliAPIURL, q.C.BilibiliFallbackAPIURL}
	if q.C.CIDReplacement.APIProxyURL != "" {
		bases = []string{"https://api.bilibili.com"}
	}
	for _, base := range bases {
		if base == "" {
			continue
		}
		data, e := q.cidFetch(strings.TrimSuffix(base, "/")+route+"?"+params.Encode(), "api", 512<<10)
		if e != nil {
			if strings.HasPrefix(e.Error(), "bilibili_rate_") {
				return e
			}
			continue
		}
		var r struct {
			Code int
			Data json.RawMessage
		}
		if json.Unmarshal(data, &r) != nil {
			continue
		}
		switch r.Code {
		case -101, -352, -401, -403, -412, -509, -799:
			q.cooldown("")
			return errors.New("bilibili_rate_limited")
		case 0:
			if json.Unmarshal(r.Data, dst) == nil {
				return nil
			}
		}
	}
	return errors.New("bilibili_api_unavailable")
}
func (q *request) cidPages(id string) (videoDetail, error) {
	var a []M
	v := videoDetail{ID: id}
	if e := q.cidAPI("/x/player/pagelist", url.Values{"bvid": {id}}, &a); e != nil {
		return v, e
	}
	for _, r := range a {
		cid := strconv.FormatFloat(num(r["cid"]), 'f', -1, 64)
		if !cidRE.MatchString(cid) || num(r["duration"]) <= 0 || num(r["page"]) < 1 {
			return v, errors.New("invalid_video_metadata")
		}
		v.Pages = append(v.Pages, videoPage{cid, int(num(r["page"])), str(r, "part"), num(r["duration"])})
	}
	if len(a) == 0 {
		return v, errors.New("invalid_video_metadata")
	}
	return v, nil
}
func (s *Server) waitVideo(ctx context.Context) error {
	if s.C.Mode == "test" {
		return nil
	}
	s.apiMu.Lock()
	defer s.apiMu.Unlock()
	if delay := time.Until(s.nextAPI); delay > 0 {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
	}
	s.nextAPI = time.Now().Add(3 * time.Second)
	return nil
}
