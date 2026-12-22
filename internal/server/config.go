package server

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/titanous/json5"
)

//go:embed defaults.json
var defaults []byte

type Database struct {
	Weight                                                                   float64
	ReadTimeout, StopRetryThreshold                                          int
	FallbackOnFail                                                           bool
	Enabled                                                                  bool
	Host, User, Password, DB, SSLMode                                        string
	Port, Max, ConnectionTimeoutMillis, HighLoadThreshold, MaxActiveRequests int
}
type RedisConfig struct {
	Weight                                                   float64
	Enabled, DisableHashCache, UseCompression, DragonflyMode bool
	Database, ClientCacheSize, ExpiryTime, GetTimeout        int
	Username, Password                                       string
	Socket                                                   struct {
		Host string
		Port int
	}
}
type Limit struct {
	WindowMs, Max, StatusCode int
	Message                   string
}
type Category struct {
	Actions                                    []string
	Enabled, SponsorBlock, ExcludeFromCoverage bool
	MinimumSkipDuration                        float64
	FullVideoPriority                          int
}
type MirrorConfig struct {
	UploadBatchSize, UploadFlushIntervalMs, UploadQueueCapacity                         int
	PrimaryURLs                                                                         []string // Additional public directory entries, never used for synchronization.
	AdminUserID                                                                         string   // Local WebUI identity, never the upstream administrator.
	CleanupManagedBackups                                                               bool
	Enabled, BackupOnStartup, DirectoryEnabled                                          bool
	PrimaryURL, PublicURL, Name, Token, StateDirectory, BackupDirectory, BackupSchedule string
	IntervalMs, BackupDays, LogDays, ReceiptDays, RequestMaxBytes                       int
}
type Config struct {
	publishKey                                                                                                                 string
	PostgresPrivateMax                                                                                                         int
	RedisRead                                                                                                                  RedisConfig
	YoutubeDataAPIKey                                                                                                          string
	Mode, ListenHost, GlobalSalt, AdminUserID, SchemaFolder, BilibiliAPIURL, BilibiliFallbackAPIURL                            string
	TrustedProxies                                                                                                             []string
	trustedProxyPrefixes                                                                                                       []netip.Prefix
	Port, MinUserIDLength, MaximumPrefix, MaxNumberOfActiveWarnings, HoursAfterWarningExpires, MaxConnections, MaxResponseTime int
	MaxRewardTimePerSegmentInSeconds, PoiMinimumStartTime                                                                      float64
	CreateDatabaseIfNotExist, RedisRateLimit                                                                                   bool
	Postgres, PostgresReadOnly                                                                                                 Database
	Redis                                                                                                                      RedisConfig
	RateLimit                                                                                                                  struct{ Vote, View Limit }
	Categories                                                                                                                 map[string]Category
	Statistics                                                                                                                 struct {
		BatchWriteEnabled, RollupEnabled, RedisLeaderboardEnabled                                                                     bool
		FlushIntervalMs, MaxBatchEvents, MaxPendingEvents, RollupIntervalMs, RollupSeedBatchSize, RollupBatchSize, RollupBatchDelayMs int
	}
	Mirror         MirrorConfig
	Ota, Crons     struct{ Enabled bool }
	CIDReplacement struct {
		Enabled                                          bool
		APIProxyURL, CDNFallbackProxyURL, CacheDirectory string
		CacheMaxBytes, CacheMaxEntries                   int
	}
	DumpDatabase struct {
		Enabled  bool
		Schedule string
		S3Upload S3Config
	}
}

func Defaults() Config {
	var c Config
	if err := json.Unmarshal(defaults, &c); err != nil {
		panic(err)
	}
	return c
}

func (env dotEnv) overlay(dst, src map[string]any, prefix string) error {
	for k, val := range src {
		if sub, ok := val.(map[string]any); ok {
			if _, ok := dst[k].(map[string]any); ok {
				if err := env.overlay(dst[k].(map[string]any), sub, prefix+k+"_"); err != nil {
					return err
				}
				continue
			}
		}
		dst[k] = val
	}
	for k, val := range dst {
		if sub, ok := val.(map[string]any); ok {
			if err := env.overlay(sub, nil, prefix+k+"_"); err != nil {
				return err
			}
			continue
		}
		if s := env.get(prefix + k); s != "" {
			switch val.(type) {
			case bool, float64, []any:
				var v any
				if json.Unmarshal([]byte(s), &v) != nil {
					return fmt.Errorf("invalid %s", prefix+k)
				}
				dst[k] = v
			case string, nil:
				dst[k] = s
			}
		}
	}
	return nil
}

// Load uses the optional config.json5 in the working directory when path is empty.
// An explicit path must exist, even when it names the default file.
func Load(path string) (Config, error) {
	var c Config
	optional := path == ""
	if optional {
		path = "config.json5"
	}
	data, err := os.ReadFile(path)
	if optional && errors.Is(err, os.ErrNotExist) {
		data = []byte("{}")
	} else if err != nil {
		return c, err
	}
	var raw, base map[string]any
	if err = json5.Unmarshal(data, &raw); err != nil {
		return c, fmt.Errorf("parse config %s: %w", path, err)
	}
	if raw == nil {
		return c, fmt.Errorf("config %s must contain an object", path)
	}
	// Normalize JSON5 once so typed validation and environment overlays keep
	// using encoding/json. This also rejects non-finite configuration numbers.
	data, err = json.Marshal(raw)
	if err != nil {
		return c, fmt.Errorf("invalid config %s: %w", path, err)
	}
	if err = json.Unmarshal(data, new(Config)); err != nil {
		return c, err
	}
	if err = json.Unmarshal(defaults, &base); err != nil {
		return c, err
	}
	categoryOverrides := raw["categories"]
	delete(raw, "categories")
	env, err := readDotEnv(filepath.Join(filepath.Dir(path), ".env"))
	if err != nil {
		return c, err
	}
	// Never silently redirect a split database configuration to the public database.
	for _, name := range []string{"postgres", "postgresReadOnly"} {
		if env.get(name+"_privateDB") != "" {
			return c, fmt.Errorf("%s_privateDB is unsupported: use one database with public and private schemas", name)
		}
	}
	for name, section := range raw {
		if !strings.EqualFold(name, "postgres") && !strings.EqualFold(name, "postgresReadOnly") {
			continue
		}
		fields, _ := section.(map[string]any)
		for key := range fields {
			if strings.EqualFold(key, "privateDB") {
				return c, fmt.Errorf("%s.privateDB is unsupported: use one database with public and private schemas", name)
			}
		}
	}
	c.publishKey = env["UPDATE_PUBLISH_KEY"]
	if err = env.overlay(base, raw, ""); err != nil {
		return c, err
	}
	data, err = json.Marshal(base)
	if err != nil {
		return c, err
	}
	if err = json.Unmarshal(data, &c); err != nil {
		return c, err
	}
	// Mirrored writes run on the primary. Discard legacy primary settings after all overrides.
	if c.Mode == "mirror" {
		c.GlobalSalt, c.AdminUserID = "", ""
	}
	if categoryOverrides != nil {
		overrides, ok := categoryOverrides.(map[string]any)
		if !ok {
			return c, errors.New("invalid categories")
		}
		for k, b := range overrides {
			v, ok := c.Categories[k]
			if !ok {
				v.Enabled = true
				v.FullVideoPriority = 9007199254740991
			}
			j, _ := json.Marshal(b)
			dec := json.NewDecoder(strings.NewReader(string(j)))
			dec.DisallowUnknownFields()
			if dec.Decode(&v) != nil || v.Actions == nil {
				return c, fmt.Errorf("invalid category %q", k)
			}
			c.Categories[k] = v
		}
	}
	return c, c.Validate()
}
func mirrorOrigin(raw string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || strings.Trim(u.Path, "/") != "" {
		return nil
	}
	return &url.URL{Scheme: u.Scheme, Host: u.Host}
}

var listenHostname = regexp.MustCompile(`(?i)^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.?$`)
var categoryKeyRE = regexp.MustCompile(`^[a-z][a-z_-]*$`)

func parseTrustedProxies(list []string) ([]netip.Prefix, error) {
	if len(list) == 0 {
		return nil, nil
	}
	out := make([]netip.Prefix, 0, len(list))
	for _, raw := range list {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		if strings.Contains(raw, "/") {
			p, err := netip.ParsePrefix(raw)
			if err != nil {
				return nil, fmt.Errorf("invalid trustedProxies entry %q", raw)
			}
			out = append(out, p.Masked())
			continue
		}
		addr, err := netip.ParseAddr(raw)
		if err != nil {
			return nil, fmt.Errorf("invalid trustedProxies entry %q", raw)
		}
		addr = addr.Unmap()
		bits := 128
		if addr.Is4() {
			bits = 32
		}
		out = append(out, netip.PrefixFrom(addr, bits))
	}
	return out, nil
}

func (c Config) Validate() error {
	if !slices.Contains([]string{"", "production", "mirror", "development", "test", "init-db-and-exit"}, c.Mode) {
		return errors.New("invalid mode")
	}
	if c.Mode == "production" && strings.TrimSpace(c.GlobalSalt) == "" {
		return errors.New("globalSalt is required in production mode")
	}
	if !c.Postgres.Enabled || c.Postgres.DB == "" || c.Postgres.Max < 1 {
		return errors.New("invalid PostgreSQL configuration")
	}
	if r := c.PostgresReadOnly; r.Enabled && (r.Max < 1 || r.Weight < 0 || r.ReadTimeout < 1 || r.Host == "" || r.DB == "") {
		return errors.New("invalid PostgreSQL replica configuration")
	}
	if c.PostgresPrivateMax < 0 {
		return errors.New("invalid postgresPrivateMax")
	}
	if r := c.RedisRead; r.Enabled && (!c.Redis.Enabled || r.Socket.Host == "" || r.Socket.Port < 1 || r.Socket.Port > 65535 || r.Weight < 0) {
		return errors.New("invalid Redis replica configuration")
	}
	if _, err := parseTrustedProxies(c.TrustedProxies); err != nil {
		return err
	}
	for k, v := range c.Categories {
		if !categoryKeyRE.MatchString(k) || v.MinimumSkipDuration < 0 || v.FullVideoPriority < 0 {
			return cErr(k)
		}
		for _, a := range v.Actions {
			if !slices.Contains([]string{"skip", "mute", "full", "poi"}, a) {
				return cErr(k)
			}
		}
	}
	s := c.Statistics
	if s.MaxBatchEvents < 1 || s.MaxBatchEvents > 10000 || s.MaxPendingEvents < s.MaxBatchEvents || s.FlushIntervalMs < 1 || s.RollupSeedBatchSize < 1 || s.RollupSeedBatchSize > 10000 || s.RollupBatchSize < 1 || s.RollupBatchSize > 2000 || s.RollupBatchDelayMs < 1 || s.RollupIntervalMs < 1 {
		return errors.New("invalid statistics limits")
	}
	if c.Mirror.RequestMaxBytes < 16384 || c.Mirror.IntervalMs < 1 || c.Mirror.LogDays < 1 || c.Mirror.BackupDays < 1 {
		return errors.New("invalid mirror limits")
	}
	m := c.Mirror
	if m.UploadBatchSize < 1 || m.UploadBatchSize > maxUploadBatch || m.UploadQueueCapacity < 1 || m.UploadQueueCapacity > 65536 || m.UploadFlushIntervalMs < 1 || m.UploadFlushIntervalMs > 10000 {
		return errors.New("invalid mirror upload limits: batch 1..50, queue 1..65536, flush interval 1..10000 ms")
	}
	if c.Mirror.ReceiptDays < minReceiptRetentionDays {
		return fmt.Errorf("mirror.receiptDays must be at least %d", minReceiptRetentionDays)
	}
	for i, raw := range c.Mirror.PrimaryURLs {
		if mirrorOrigin(raw) == nil || !validServiceURL(raw) {
			return fmt.Errorf("mirror.primaryURLs[%d] requires an HTTPS origin", i)
		}
	}
	if c.Mode == "mirror" {
		if !c.Mirror.Enabled {
			return errors.New("mirror.enabled must be true in mirror mode")
		}
		if !validMirrorToken(c.Mirror.Token) {
			return errors.New("mirror.token requires a valid invitation from the primary")
		}
		for _, field := range []struct{ name, value string }{{"primaryURL", c.Mirror.PrimaryURL}, {"publicURL", c.Mirror.PublicURL}} {
			if mirrorOrigin(field.value) == nil {
				return fmt.Errorf("mirror.%s requires an HTTPS origin", field.name)
			}
		}
	}
	if c.DumpDatabase.Enabled {
		if !c.DumpDatabase.S3Upload.Enabled {
			return errors.New("dumpDatabase.enabled requires dumpDatabase.s3Upload.enabled")
		}
		if err := c.DumpDatabase.S3Upload.validate(); err != nil {
			return err
		}
	}
	if c.ListenHost != "" && net.ParseIP(c.ListenHost) == nil && !listenHostname.MatchString(c.ListenHost) {
		return errors.New("invalid listenHost: use an IP address or hostname without a port")
	}
	if c.Port < 0 || c.Port > 65535 {
		return errors.New("invalid port")
	}
	return nil
}
func cErr(key string) error { return fmt.Errorf("invalid category %q", key) }
