package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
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
	s.diskMu.Lock()
	defer s.diskMu.Unlock()
	dir := filepath.Join(c.CacheDirectory, "go-previews")
	if os.MkdirAll(dir, 0700) != nil {
		return
	}
	ls, e := os.ReadDir(dir)
	if e != nil {
		return
	}
	n, size := 1, len(data)
	target := sha(key) + ".json"
	for _, f := range ls {
		if f.Name() == target || !userRE.MatchString(strings.TrimSuffix(f.Name(), ".json")) || !strings.HasSuffix(f.Name(), ".json") {
			continue
		}
		st, err := f.Info()
		if err != nil || !st.Mode().IsRegular() {
			continue
		}
		if st.ModTime().Before(time.Now()) && st.Size() <= 1<<20 {
			path := filepath.Join(dir, f.Name())
			b, err := os.ReadFile(path)
			var old diskPreview
			if err == nil && json.Unmarshal(b, &old) == nil && strings.HasPrefix(old.Key, "preview:") && sha(old.Key)+".json" == f.Name() && old.Expires > 0 && old.Expires < time.Now().UnixMilli() {
				if os.Remove(path) == nil {
					continue
				}
			}
		}
		n++
		size += int(st.Size())
	}
	if n > c.CacheMaxEntries || size > c.CacheMaxBytes {
		return
	}
	f, e := os.CreateTemp(dir, ".preview-")
	if e != nil {
		return
	}
	defer os.Remove(f.Name())
	_, e = f.Write(data)
	if f.Close() != nil || e != nil {
		return
	}
	if os.Chtimes(f.Name(), until, until) == nil {
		_ = os.Rename(f.Name(), filepath.Join(dir, target))
	}
}
