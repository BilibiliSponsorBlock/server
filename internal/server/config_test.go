package server

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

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

func TestDefaultConfigPath(t *testing.T) {
	t.Chdir(t.TempDir())
	if got := DefaultConfigPath(); got != "config.json5" {
		t.Fatalf("empty directory: %s", got)
	}
	if err := os.WriteFile("config.json", []byte(`{"port":9876}`), 0600); err != nil {
		t.Fatal(err)
	}
	if got := DefaultConfigPath(); got != "config.json" {
		t.Fatalf("legacy configuration: %s", got)
	}
	if err := os.WriteFile("config.json5", []byte(`{port: 8080,}`), 0600); err != nil {
		t.Fatal(err)
	}
	got, err := Load(DefaultConfigPath())
	if err != nil || got.Port != 8080 {
		t.Fatalf("JSON5 must take precedence: port=%d, err=%v", got.Port, err)
	}
	if err := os.WriteFile("config.json5", []byte(`{broken`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(DefaultConfigPath()); err == nil {
		t.Fatal("invalid JSON5 must not fall back to legacy JSON")
	}
	if _, err := Load("missing.json5"); err == nil {
		t.Fatal("explicit missing path must not fall back to legacy JSON")
	}
}

func TestMirrorConfigOmitsPrimarySettings(t *testing.T) {
	t.Setenv("mode", "")
	t.Setenv("mirror_enabled", "true")
	t.Setenv("mirror_primaryURL", "https://primary.example.org")
	t.Setenv("mirror_publicURL", "https://mirror.example.org")
	t.Setenv("globalSalt", "")
	t.Setenv("adminUserID", "")
	checkMirror := func(path string) {
		t.Helper()
		c, err := Load(path)
		if err != nil {
			t.Fatal(err)
		}
		if c.Mode != "mirror" || c.GlobalSalt != "" || c.AdminUserID != "" {
			t.Fatal("mirror retained primary settings")
		}
	}
	checkMirror("../../config/mirror.json5.example")
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json5")
	if err := os.WriteFile(path, []byte(`{mode:'production', globalSalt:'old', adminUserID:'old'}`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("mode", "mirror")
	checkMirror(path)
	t.Setenv("globalSalt", "test-salt")
	t.Setenv("adminUserID", "test-admin")
	checkMirror(path)
	t.Setenv("mode", "production")
	c, err := Load(path)
	if err != nil || c.GlobalSalt != "test-salt" || c.AdminUserID != "test-admin" {
		t.Fatalf("primary settings lost on role change: %v", err)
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
