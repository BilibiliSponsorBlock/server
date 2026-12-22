package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type diskPreview struct {
	Key     string  `json:"key"`
	Expires int64   `json:"expiresAt"`
	Value   preview `json:"value"`
}

func (s *Server) readPreview(key string, v *preview) bool {
	dir := s.C.CIDReplacement.CacheDirectory
	if dir == "" {
		return false
	}
	name := filepath.Join(dir, "go-previews", sha(key)+".json")
	st, e := os.Lstat(name)
	if e != nil || !st.Mode().IsRegular() || st.Size() > 1<<20 {
		return false
	}
	b, e := os.ReadFile(name)
	var entry diskPreview
	if e != nil || json.Unmarshal(b, &entry) != nil || entry.Key != key || entry.Expires < time.Now().UnixMilli() {
		return false
	}
	*v = entry.Value
	return true
}
func (s *Server) savePreview(key string, v preview) {
	c := s.C.CIDReplacement
	if c.CacheDirectory == "" || c.CacheMaxEntries <= 0 || c.CacheMaxBytes <= 0 {
		return
	}
	until := time.Now().Add(7 * 24 * time.Hour)
	data := encode(diskPreview{key, until.UnixMilli(), v})
	if len(data) > 1<<20 {
		return
	}
	dir := filepath.Join(c.CacheDirectory, "go-previews")
	if os.MkdirAll(dir, 0700) != nil {
		return
	}
	target := filepath.Join(dir, sha(key)+".json")
	f, e := os.CreateTemp(dir, ".preview-")
	if e != nil {
		return
	}
	defer os.Remove(f.Name())
	_, e = f.Write(data)
	if f.Close() != nil || e != nil {
		return
	}
	if os.Chtimes(f.Name(), until, until) != nil {
		return
	}
	// Preview writes are optional. Never queue writers behind a directory scan.
	quota := &s.previews
	if !quota.TryLock() {
		return
	}
	defer quota.Unlock()
	if quota.dir != dir || time.Now().After(quota.next) {
		if !quota.refresh(dir) {
			return
		}
	}
	size := quota.bytes + int64(len(data))
	count := quota.entries + 1
	if st, err := os.Lstat(target); err == nil && st.Mode().IsRegular() {
		count--
		size -= st.Size()
	}
	if count <= c.CacheMaxEntries && size <= int64(c.CacheMaxBytes) && os.Rename(f.Name(), target) == nil {
		quota.entries, quota.bytes = count, size
	}
}

type previewQuota struct {
	sync.Mutex
	dir     string
	next    time.Time
	entries int
	bytes   int64
}

func (q *previewQuota) refresh(dir string) bool {
	files, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	now := time.Now()
	q.entries, q.bytes = 0, 0
	for _, f := range files {
		name, ok := strings.CutSuffix(f.Name(), ".json")
		if !ok || !userRE.MatchString(name) {
			continue
		}
		st, err := f.Info()
		if err != nil || !st.Mode().IsRegular() {
			continue
		}
		if st.ModTime().Before(now) && st.Size() <= 1<<20 {
			path := filepath.Join(dir, f.Name())
			var header struct {
				Key     string
				Expires int64 `json:"expiresAt"`
			}
			data, err := os.ReadFile(path)
			if err == nil && json.Unmarshal(data, &header) == nil && strings.HasPrefix(header.Key, "preview:") && sha(header.Key) == name && header.Expires > 0 && header.Expires < now.UnixMilli() && os.Remove(path) == nil {
				continue
			}
		}
		q.entries++
		q.bytes += st.Size()
	}
	q.dir, q.next = dir, now.Add(time.Minute)
	return true
}
