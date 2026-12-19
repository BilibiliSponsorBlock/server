package server

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestOptionalDefaultConfig(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("mode", "mirror")
	t.Setenv("mirror_enabled", "true")
	t.Setenv("mirror_token", "")
	t.Setenv("mirror_primaryURL", "")
	t.Setenv("mirror_publicURL", "")
	if _, err := Load(""); err == nil || !strings.Contains(err.Error(), "mirror.token") {
		t.Fatalf("missing invitation: %v", err)
	}
	t.Setenv("mirror_token", uuid()+"."+strings.Repeat("A", 43))
	if _, err := Load(""); err == nil || !strings.Contains(err.Error(), "mirror.publicURL") {
		t.Fatalf("missing public URL: %v", err)
	}
	t.Setenv("mirror_publicURL", "https://mirror.example.org")
	c, err := Load("")
	if err != nil || c.Mirror.PrimaryURL != Defaults().Mirror.PrimaryURL || c.GlobalSalt != "" || c.Mode != "mirror" {
		t.Fatalf("environment-only mirror: %v", err)
	}
	if _, err := os.Stat("config.json5"); !os.IsNotExist(err) {
		t.Fatal("loading defaults must not create a config file")
	}
	if err := os.Mkdir("config.json5", 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(""); err == nil {
		t.Fatal("directory at the config path was ignored")
	}
}

func TestListenHost(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("listenHost", "")
	check := func(want string) {
		t.Helper()
		c, err := Load("")
		if err != nil || c.ListenHost != want {
			t.Fatalf("listenHost = %q, want %q, error: %v", c.ListenHost, want, err)
		}
	}
	check("")
	if err := os.WriteFile("config.json5", []byte(`{listenHost: 'localhost'}`), 0600); err != nil {
		t.Fatal(err)
	}
	check("localhost")
	if err := os.WriteFile(".env", []byte("listenHost=127.0.0.1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Unsetenv("listenHost"); err != nil {
		t.Fatal(err)
	}
	check("127.0.0.1")
	t.Setenv("listenHost", "::1")
	check("::1")
	for _, host := range []string{"127.0.0.1:8080", "[::1]", "http://localhost", "bad host"} {
		t.Setenv("listenHost", host)
		if _, err := Load(""); err == nil || !strings.Contains(err.Error(), "listenHost") {
			t.Errorf("listenHost %q: %v", host, err)
		}
	}
}

func TestConfigurationJSON5(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("postgres_max", "8")
	// Integration runs override the database name; this test checks file defaults.
	t.Setenv("postgres_db", "")
	t.Setenv("port", "9912")
	var first Config
	for _, tc := range []struct {
		name, source string
	}{
		{"config.json", `{"mode":"development","port":9876,"globalSalt":"test // salt /* literal */","postgres":{"max":4},"bilibiliApiURL":"https://api.example.org/base","categories":{"sponsor":{"enabled":false},"custom":{"actions":["full"]}}}`},
		{"config.json5", `// 配置注释不应改变字符串里的 URL 或注释符号。
		{
			mode: 'development',
			port: 0x2694,
			globalSalt: 'test // salt /* literal */',
			postgres: { max: +4, },
			bilibiliApiURL: 'https://api.example.org/base',
			/* 分类与默认值合并，未设置的分类仍保留。 */
			categories: {
				sponsor: { enabled: false, },
				custom: { actions: ['full',], },
			},
		}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(dir, tc.name)
			if err := os.WriteFile(path, []byte(tc.source), 0600); err != nil {
				t.Fatal(err)
			}
			got, err := Load(path)
			if err != nil {
				t.Fatal(err)
			}
			if got.Port != 9912 || got.Postgres.Max != 8 || got.Postgres.DB != Defaults().Postgres.DB || got.Categories["sponsor"].Enabled || !got.supports("intro", "skip") || !got.supports("custom", "full") || got.GlobalSalt != "test // salt /* literal */" {
				t.Fatal("configuration values, defaults, categories or environment overrides changed")
			}
			if tc.name == "config.json" {
				first = got
			} else if !reflect.DeepEqual(got, first) {
				t.Fatal("JSON5 and JSON produced different configurations")
			}
		})
	}
}

func TestConfigurationJSON5RejectsInvalidInput(t *testing.T) {
	for _, source := range []string{
		`{port: 9876`,
		`{port: 9876} {port: 8080}`,
		`{port: '9876'}`,
		`{port: 9876.5}`,
		`{port: NaN}`,
		`{port: Infinity}`,
		`{port: undefined}`,
		`{port: (() => 9876)()}`,
		`{ /* unterminated comment`,
		`{categories: {sponsor: {unknown: true}}}`,
		`{dumpDatabase: {enabled: true, s3Upload: {enabled: false}}}`,
		`[]`,
		`null`,
	} {
		t.Run(source, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "invalid.json5")
			if err := os.WriteFile(path, []byte(source), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := Load(path); err == nil {
				t.Fatal("invalid configuration accepted")
			}
		})
	}
}

func TestRemovedConfigFields(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json5")
	for _, source := range []string{
		`{postgres:{privateDB:"sponsorTimes"}}`,
		`{postgresReadOnly:{privateDB:"other"}}`,
		`{Postgres:{PrivateDB:null}}`,
	} {
		if err := os.WriteFile(path, []byte(source), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(path); err == nil || !strings.Contains(err.Error(), "privateDB") {
			t.Fatalf("accepted split database setting %s: %v", source, err)
		}
	}
	if err := os.WriteFile(path, []byte(`{
		redis:{host:"old", port:9999, socket:{host:"primary",port:6379}},
		redisRead:{host:"old", port:9999, socket:{host:"reader",port:6380}},
		categoryList:[], categorySupport:{sponsor:["mute"]},
	}`), 0600); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"redis_socket_host", "redis_socket_port", "redisRead_socket_host", "redisRead_socket_port", "mirror_enabled"} {
		t.Setenv(k, "")
	}
	t.Setenv("redis_host", "ignored")
	c, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if c.Redis.Socket.Host != "primary" || c.Redis.Socket.Port != 6379 || c.RedisRead.Socket.Host != "reader" || c.RedisRead.Socket.Port != 6380 || !c.supports("sponsor", "skip") || c.Mirror.Enabled {
		t.Fatal("removed settings changed the current defaults or socket configuration")
	}
	for _, k := range []string{"postgres_privateDB", "postgresReadOnly_privateDB"} {
		t.Run(k, func(t *testing.T) {
			t.Setenv(k, "other")
			if _, err := Load(path); err == nil || !strings.Contains(err.Error(), k) {
				t.Fatalf("expected error for %s, got %v", k, err)
			}
		})
	}
}

func TestMirrorPrimaryURLs(t *testing.T) {
	t.Setenv("mode", "test")
	t.Setenv("mirror_primaryURL", "")
	path := filepath.Join(t.TempDir(), "config.json5")
	if err := os.WriteFile(path, []byte(`{mirror:{
		primaryURL: 'https://main.example.org',
		primaryURLs: ['https://main.example.org', 'https://alias.example.org/', 'https://alias.example.org:8443'],
	}}`), 0600); err != nil {
		t.Fatal(err)
	}
	c, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"https://main.example.org", "https://alias.example.org/", "https://alias.example.org:8443"}
	if c.Mirror.PrimaryURL != want[0] || !reflect.DeepEqual(c.Mirror.PrimaryURLs, want) {
		t.Fatalf("unexpected primary settings: %q %v", c.Mirror.PrimaryURL, c.Mirror.PrimaryURLs)
	}
	for _, invalid := range []string{"", "http://example.org", "https://example.org/api", "https://example.org:99999", "https://user@example.org", "https://example.org?q=1", "https://example.org/#test"} {
		c.Mirror.PrimaryURLs = []string{want[0], invalid}
		if err := c.Validate(); err == nil || !strings.Contains(err.Error(), "mirror.primaryURLs[1]") {
			t.Errorf("invalid primary alias %q: %v", invalid, err)
		}
	}
}

func TestMirrorConfigOmitsPrimarySettings(t *testing.T) {
	t.Setenv("mode", "")
	t.Setenv("mirror_enabled", "true")
	t.Setenv("mirror_primaryURL", "")
	t.Setenv("mirror_publicURL", "https://mirror.example.org")
	t.Setenv("globalSalt", "")
	t.Setenv("adminUserID", "")
	checkMirror := func(path, primary string) {
		t.Helper()
		c, err := Load(path)
		if err != nil {
			t.Fatal(err)
		}
		if c.Mode != "mirror" || c.GlobalSalt != "" || c.AdminUserID != "" {
			t.Fatal("mirror retained primary settings")
		}
		if c.Mirror.PrimaryURL != primary {
			t.Fatalf("mirror upstream = %q, want %q", c.Mirror.PrimaryURL, primary)
		}
	}
	const example = "../../config/mirror.json5.example"
	for _, token := range []string{"", strings.Repeat("A", 43), uuid() + ".invalid"} {
		t.Setenv("mirror_token", token)
		if _, err := Load(example); err == nil || !strings.Contains(err.Error(), "mirror.token") {
			t.Fatalf("expected invitation error, got %v", err)
		}
	}
	t.Setenv("mirror_token", uuid()+"."+strings.Repeat("A", 43))
	checkMirror(example, "https://bsb.prts.cc")
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json5")
	if err := os.WriteFile(path, []byte(`{mode:'production', globalSalt:'old', adminUserID:'old'}`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("mode", "mirror")
	checkMirror(path, "https://bsb.prts.cc")
	if err := os.WriteFile(path, []byte(`{mirror:{primaryURL:'https://custom.example.org'}}`), 0600); err != nil {
		t.Fatal(err)
	}
	checkMirror(path, "https://custom.example.org")
	t.Setenv("mirror_primaryURL", "https://override.example.org")
	t.Setenv("globalSalt", "test-salt")
	t.Setenv("adminUserID", "test-admin")
	checkMirror(path, "https://override.example.org")
	t.Setenv("mode", "production")
	c, err := Load(path)
	if err != nil || c.GlobalSalt != "test-salt" || c.AdminUserID != "test-admin" {
		t.Fatalf("primary settings lost on role change: %v", err)
	}
}

func TestMirrorRetentionDefaults(t *testing.T) {
	c := Defaults()
	if c.Mirror.LogDays != 7 || c.Mirror.ReceiptDays != 31 {
		t.Fatalf("unexpected retention defaults: log=%d receipt=%d", c.Mirror.LogDays, c.Mirror.ReceiptDays)
	}
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	c.Mirror.LogDays = 0
	if err := c.Validate(); err == nil {
		t.Fatal("zero mirror log retention accepted")
	}
	c = Defaults()
	c.Mirror.ReceiptDays = 30
	if err := c.Validate(); err == nil || !strings.Contains(err.Error(), "mirror.receiptDays") {
		t.Fatalf("unsafe receipt retention accepted: %v", err)
	}
	t.Setenv("mirror_logDays", "14")
	t.Setenv("mirror_receiptDays", "45")
	t.Chdir(t.TempDir())
	if c, err := Load(""); err != nil || c.Mirror.LogDays != 14 || c.Mirror.ReceiptDays != 45 {
		t.Fatalf("retention overrides: log=%d receipt=%d err=%v", c.Mirror.LogDays, c.Mirror.ReceiptDays, err)
	}
}

func TestConfigurationJSON5Examples(t *testing.T) {
	for _, path := range []string{
		"../../config/ci.json5",
		"../../config/config.json5.example",
	} {
		t.Run(path, func(t *testing.T) {
			if _, err := Load(path); err != nil {
				t.Fatalf("example cannot be loaded: %v", err)
			}
		})
	}
}

func TestMirrorUploadLimits(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("mirror_uploadBatchSize", "4")
	t.Setenv("mirror_uploadFlushIntervalMs", "100")
	t.Setenv("mirror_uploadQueueCapacity", "32")
	c, e := Load("")
	if e != nil || c.Mirror.UploadBatchSize != 4 || c.Mirror.UploadFlushIntervalMs != 100 || c.Mirror.UploadQueueCapacity != 32 || c.Statistics.FlushIntervalMs != 50 {
		t.Fatal(e)
	}
	for k, v := range map[string]string{"mirror_uploadBatchSize": "51", "mirror_uploadQueueCapacity": "0", "mirror_uploadFlushIntervalMs": "10001"} {
		t.Run(k, func(t *testing.T) {
			t.Setenv(k, v)
			if _, err := Load(""); err == nil {
				t.Fatal("invalid setting accepted")
			}
		})
	}
}
