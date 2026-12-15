package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

func TestDotEnvLoad(t *testing.T) {
	dir := t.TempDir()
	config := filepath.Join(dir, "settings.json5")
	if err := os.WriteFile(config, []byte(`{port: 8100, redis: {database: 2}, adminUserID: 'keep', globalSalt: 'file', categories: {intro: {enabled: true}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("port", "8102")
	t.Setenv("adminUserID", "")
	for _, key := range []string{"redis_database", "redis_password", "globalSalt", "youtubeDataAPIKey", "categories_intro_enabled", "categories_sponsor_enabled", "dumpDatabase_s3Upload_path"} {
		t.Setenv(key, "") // restore the previous environment when this test ends
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	file := filepath.Join(dir, ".env")
	source := "\xEF\xBB\xBF# comment\r\nport=8101\r\n" + `
export redis_database = 3
redis_database=4 # last value wins
redis_password=' a # $secret=1\x ' # literal
adminUserID=ignored
globalSalt=  # empty
youtubeDataAPIKey="a\"b\t#c"
UPDATE_PUBLISH_KEY=abc#123==
categories_intro_enabled=false
categories_sponsor_enabled=false
dumpDatabase_s3Upload_path=daily
`
	if err := os.WriteFile(file, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	got, err := Load(config)
	if err != nil {
		t.Fatal(err)
	}
	if got.Port != 8102 || got.Redis.Database != 4 || got.AdminUserID != "keep" || got.GlobalSalt != "file" || got.DumpDatabase.S3Upload.Path != "daily" {
		t.Fatal("incorrect process, dotenv or JSON5 precedence")
	}
	if got.Redis.Password != ` a # $secret=1\x ` || got.YoutubeDataAPIKey != "a\"b\t#c" || got.publishKey != "abc#123==" {
		t.Fatal("dotenv string values did not round trip")
	}
	if !got.Categories["intro"].Enabled || got.Categories["sponsor"].Enabled {
		t.Fatal("explicit category settings must take precedence")
	}
	if _, exists := os.LookupEnv("redis_password"); exists {
		t.Fatal("dotenv leaked into process environment")
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	got, err = Load(config)
	if err != nil || got.Redis.Database != 2 || got.Redis.Password != "" || got.publishKey != "" {
		t.Fatalf("missing file must not retain previous values: %v", err)
	}
}

func TestDotEnvInvalid(t *testing.T) {
	dir := t.TempDir()
	config := filepath.Join(dir, "config.json")
	if err := os.WriteFile(config, []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"secret", "bad name=secret", "key='secret", `key="secret`, `key='secret' extra`, `key="secret\q"`} {
		if err := os.WriteFile(filepath.Join(dir, ".env"), []byte("# comment\n"+line), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(config); err == nil || !strings.Contains(err.Error(), ".env:2") || strings.Contains(err.Error(), "secret") {
			t.Fatal("expected a redacted error with file and line number")
		}
	}
}

func TestDotEnvExample(t *testing.T) {
	data, err := os.ReadFile("../../.env.example")
	if err != nil {
		t.Fatal(err)
	}
	var active strings.Builder
	keys := map[string]bool{}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !strings.HasPrefix(line, "#") {
			t.Fatal("copying the template must not activate any overrides")
		}
		line = strings.TrimPrefix(line, "# ")
		if m := envAssignment.FindStringSubmatch(line); m != nil {
			if keys[m[1]] || !strings.Contains(m[2], " # ") {
				t.Errorf("duplicate or undocumented variable %s", m[1])
			}
			keys[m[1]] = true
			active.WriteString(line + "\n")
		}
	}
	if !keys["UPDATE_PUBLISH_KEY"] {
		t.Error("missing UPDATE_PUBLISH_KEY")
	}
	// Every embedded default must map to a Go configuration field.
	var check func(string, map[string]any, reflect.Type)
	check = func(prefix string, values map[string]any, typ reflect.Type) {
		for name, value := range values {
			fieldType := typ
			if typ.Kind() == reflect.Map {
				fieldType = typ.Elem()
			} else {
				field, ok := typ.FieldByNameFunc(func(s string) bool { return strings.EqualFold(s, name) })
				if !ok {
					t.Errorf("unused default %s%s", prefix, name)
					continue
				}
				fieldType = field.Type
			}
			switch v := value.(type) {
			case map[string]any:
				check(prefix+name+"_", v, fieldType)
			case []any:
			default:
				if !keys[prefix+name] {
					t.Errorf("missing %s", prefix+name)
				}
			}
		}
	}
	var base map[string]any
	if err := json.Unmarshal(defaults, &base); err != nil {
		t.Fatal(err)
	}
	check("", base, reflect.TypeOf(Config{}))
	variable := regexp.MustCompile(`\$\{(\w+)`)
	for _, role := range []string{"prod", "mirror", "config"} {
		yml, err := os.ReadFile("../../docker/compose." + role + ".yml")
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range variable.FindAllStringSubmatch(string(yml), -1) {
			if !keys[m[1]] {
				t.Errorf("missing Compose variable %s", m[1])
			}
		}
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, ".env"), []byte(active.String()), 0600); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(dir, "config.json5")
	if err := os.WriteFile(config, []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(config); err != nil {
		t.Fatal(err)
	}
	t.Logf("checked %d documented variables", len(keys))
}
