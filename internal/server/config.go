package server

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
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
	Host, User, Password, DB, PrivateDB, SSLMode                             string
	Port, Max, ConnectionTimeoutMillis, HighLoadThreshold, MaxActiveRequests int
}
type RedisConfig struct {
	Weight                                                   float64
	Enabled, DisableHashCache, UseCompression, DragonflyMode bool
	Database, ClientCacheSize, ExpiryTime, GetTimeout        int
	Username, Password, Host                                 string
	Port                                                     int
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
	CleanupManagedBackups                                                               bool
	Enabled, BackupOnStartup, RequireAuth, DirectoryEnabled                             bool
	PrimaryURL, PublicURL, Name, Token, StateDirectory, BackupDirectory, BackupSchedule string
	IntervalMs, BackupDays, LogDays, RequestMaxBytes, QueueMaxBytes                     int
}
type Config struct {
	PostgresPrivateMax                                                                                                                           int
	RedisRead                                                                                                                                    RedisConfig
	Otel                                                                                                                                         telemetryConfig
	YoutubeDataAPIKey                                                                                                                            string
	Mode, GlobalSalt, AdminUserID, SchemaFolder, BilibiliAPIURL, BilibiliFallbackAPIURL, UserCounterURL                                          string
	Port, MinUserIDLength, MaximumPrefix, MaxNumberOfActiveWarnings, HoursAfterWarningExpires, MaxConnections, MaxResponseTime, UserCounterRatio int
	MaxRewardTimePerSegmentInSeconds, PoiMinimumStartTime                                                                                        float64
	ReadOnly, CreateDatabaseIfNotExist, RedisRateLimit                                                                                           bool
	Postgres, PostgresReadOnly                                                                                                                   Database
	Redis                                                                                                                                        RedisConfig
	RateLimit                                                                                                                                    struct{ Vote, View Limit }
	Categories                                                                                                                                   map[string]Category
	CategoryList                                                                                                                                 []string
	CategorySupport                                                                                                                              map[string][]string
	ContributionStats                                                                                                                            struct {
		Enabled             bool
		CollectionStartedAt string
	}
	Statistics struct {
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
		Enabled                 bool
		Schedule, AppExportPath string
		S3Upload                S3Config
	}
}

func Defaults() Config {
	var c Config
	if err := json.Unmarshal(defaults, &c); err != nil {
		panic(err)
	}
	return c
}
func overlay(dst, src map[string]any, prefix string) error {
	for k, val := range src {
		if sub, ok := val.(map[string]any); ok {
			if _, ok := dst[k].(map[string]any); ok {
				if err := overlay(dst[k].(map[string]any), sub, prefix+k+"_"); err != nil {
					return err
				}
				continue
			}
		}
		dst[k] = val
	}
	for k, val := range dst {
		if sub, ok := val.(map[string]any); ok {
			if err := overlay(sub, nil, prefix+k+"_"); err != nil {
				return err
			}
			continue
		}
		if s, present := os.LookupEnv(prefix + k); present && (s != "" || prefix+k == "userCounterURL") {
			switch val.(type) {
			case bool, float64:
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

// DefaultConfigPath prefers JSON5, retaining the old filename only when the new one is absent.
func DefaultConfigPath() string {
	if _, err := os.Stat("config.json5"); errors.Is(err, os.ErrNotExist) {
		if _, err := os.Stat("config.json"); err == nil {
			return "config.json"
		}
	}
	return "config.json5"
}

func Load(path string) (Config, error) {
	var c Config
	data, err := os.ReadFile(path)
	if err != nil {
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
	var file Config
	if err = json.Unmarshal(data, &file); err != nil {
		return c, err
	}
	if err = json.Unmarshal(defaults, &base); err != nil {
		return c, err
	}
	categoryOverrides := raw["categories"]
	delete(raw, "categories")
	if err = overlay(base, raw, ""); err != nil {
		return c, err
	}
	data, err = json.Marshal(base)
	if err != nil {
		return c, err
	}
	if err = json.Unmarshal(data, &c); err != nil {
		return c, err
	}
	if c.RedisRead.Host != "" {
		c.RedisRead.Socket.Host = c.RedisRead.Host
	}
	if c.RedisRead.Port != 0 {
		c.RedisRead.Socket.Port = c.RedisRead.Port
	}
	if c.Redis.Host != "" {
		c.Redis.Socket.Host = c.Redis.Host
	}
	if c.Redis.Port != 0 {
		c.Redis.Socket.Port = c.Redis.Port
	}
	for k, a := range c.CategorySupport {
		v := c.Categories[k]
		v.Actions = a
		c.Categories[k] = v
	}
	if c.CategoryList != nil {
		for k, v := range c.Categories {
			v.Enabled = slices.Contains(c.CategoryList, k)
			c.Categories[k] = v
		}
	}
	if categoryOverrides != nil {
		overrides, ok := categoryOverrides.(map[string]any)
		if !ok {
			return c, errors.New("invalid categories")
		}
		for k, b := range overrides {
			v, ok := c.Categories[k]
			if !ok {
				v.Enabled = c.CategoryList == nil || slices.Contains(c.CategoryList, k)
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
	if err = c.checkServiceDestinations(file); err != nil {
		return c, err
	}
	return c, c.Validate()
}
func (c Config) Validate() error {
	if !slices.Contains([]string{"", "production", "mirror", "development", "test", "init-db-and-exit"}, c.Mode) {
		return errors.New("invalid mode")
	}
	if !c.Postgres.Enabled || c.Postgres.DB == "" || c.Postgres.Max < 1 || c.Postgres.PrivateDB != "" && c.Postgres.DB != c.Postgres.PrivateDB {
		return errors.New("invalid PostgreSQL configuration")
	}
	if r := c.PostgresReadOnly; r.Enabled && (r.Max < 1 || r.Weight < 0 || r.ReadTimeout < 1 || r.Host == "" || r.DB == "" || r.PrivateDB != "" && r.PrivateDB != r.DB) {
		return errors.New("invalid PostgreSQL replica configuration")
	}
	if c.PostgresPrivateMax < 0 {
		return errors.New("invalid postgresPrivateMax")
	}
	if r := c.RedisRead; r.Enabled && (!c.Redis.Enabled || r.Socket.Host == "" || r.Socket.Port < 1 || r.Socket.Port > 65535 || r.Weight < 0) {
		return errors.New("invalid Redis replica configuration")
	}
	for k, v := range c.Categories {
		if !regexp.MustCompile(`^[a-z][a-z_-]*$`).MatchString(k) || v.MinimumSkipDuration < 0 || v.FullVideoPriority < 0 {
			return cErr(k)
		}
		for _, a := range v.Actions {
			if !slices.Contains([]string{"skip", "mute", "full", "poi"}, a) {
				return cErr(k)
			}
		}
	}
	for _, k := range c.CategoryList {
		if _, ok := c.Categories[k]; !ok {
			return cErr(k)
		}
	}
	s := c.Statistics
	if s.MaxBatchEvents < 1 || s.MaxBatchEvents > 10000 || s.MaxPendingEvents < s.MaxBatchEvents || s.FlushIntervalMs < 1 || s.RollupSeedBatchSize < 1 || s.RollupSeedBatchSize > 10000 || s.RollupBatchSize < 1 || s.RollupBatchSize > 2000 || s.RollupBatchDelayMs < 1 || s.RollupIntervalMs < 1 {
		return errors.New("invalid statistics limits")
	}
	if c.Mirror.RequestMaxBytes < 16384 || c.Mirror.IntervalMs < 1 || c.Mirror.LogDays < 1 || c.Mirror.BackupDays < 1 {
		return errors.New("invalid mirror limits")
	}
	if c.Mode == "mirror" {
		if !c.Mirror.Enabled || c.ReadOnly {
			return errors.New("invalid mirror mode")
		}
		for _, addr := range []string{c.Mirror.PrimaryURL, c.Mirror.PublicURL} {
			u, e := url.Parse(addr)
			if e != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || strings.Trim(u.Path, "/") != "" {
				return errors.New("mirror URLs require HTTPS origins")
			}
		}
	}
	if c.UserCounterURL != "" && !validServiceURL(c.UserCounterURL) {
		return errors.New("invalid userCounterURL, use HTTPS for external services")
	}
	if c.DumpDatabase.Enabled && c.DumpDatabase.S3Upload.Enabled {
		if err := c.DumpDatabase.S3Upload.validate(); err != nil {
			return err
		}
	}
	if c.Port < 0 || c.Port > 65535 {
		return errors.New("invalid port")
	}
	return nil
}
func cErr(key string) error { return fmt.Errorf("invalid category %q", key) }
