package server

import (
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// File values belong to one configuration. Never export them to other loads or child processes.
type dotEnv map[string]string

func (env dotEnv) get(key string) string {
	if value, ok := os.LookupEnv(key); ok {
		return value
	}
	return env[key]
}

var envAssignment = regexp.MustCompile(`^(?:export\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*=(.*)$`)

func readDotEnv(path string) (dotEnv, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	env := make(dotEnv)
	for i, line := range strings.Split(strings.TrimPrefix(string(data), "\xEF\xBB\xBF"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if m := envAssignment.FindStringSubmatch(line); m != nil {
			if value, ok := envValue(m[2]); ok {
				env[m[1]] = value
				continue
			}
		}
		// Never include the source line in startup errors: it may contain a secret.
		return nil, fmt.Errorf("invalid dotenv assignment at %s:%d", path, i+1)
	}
	return env, nil
}

func envValue(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	var value, rest string
	switch {
	case strings.HasPrefix(trimmed, "'"):
		var closed bool
		value, rest, closed = strings.Cut(trimmed[1:], "'")
		if !closed {
			return "", false
		}
	case strings.HasPrefix(trimmed, `"`):
		quoted, err := strconv.QuotedPrefix(trimmed)
		if err != nil {
			return "", false
		}
		value, err = strconv.Unquote(quoted)
		if err != nil {
			return "", false
		}
		rest = trimmed[len(quoted):]
	default:
		for i, ch := range raw {
			if ch == '#' && i > 0 && (raw[i-1] == ' ' || raw[i-1] == '\t') {
				return strings.TrimSpace(raw[:i]), true
			}
		}
		return trimmed, true
	}
	rest = strings.TrimSpace(rest)
	return value, rest == "" || strings.HasPrefix(rest, "#")
}
