package server

import (
	"encoding/json"
	"time"
)

const maxLabelBatch = 100

func (q *request) batchLabels() result {
	values, _ := q.body["videoIDs"].([]any)
	if len(values) == 0 || len(values) > maxLabelBatch || len(q.body) != 1 || q.r.URL.RawQuery != "" {
		return bad("Expected a JSON object with 1 to 100 videoIDs.")
	}
	ids := make([]string, 0, len(values))
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		id, ok := value.(string)
		if !ok || !bvRE.MatchString(id) {
			return bad("Invalid videoID.")
		}
		if !seen[id] {
			ids = append(ids, id)
			seen[id] = true
		}
	}
	labels := q.cachedLabels(ids)
	out := make([]M, 0, len(ids))
	for _, id := range ids {
		out = append(out, M{"videoID": id, "segments": labels[id]})
	}
	return ok(out)
}

// Share individual entries (including empty arrays) with GET /api/videoLabels.
// Never cache a combination of IDs: a video change only invalidates its own key.
func (q *request) cachedLabels(ids []string) map[string]json.RawMessage {
	ttl := q.segmentTTL("")
	out := make(map[string]json.RawMessage, len(ids))
	missing := make([]string, 0, len(ids))
	keys := make([]string, 0, len(ids))
	generations := make(map[string]uint64, len(ids))
	for _, id := range ids {
		key := q.labelKey(id)
		data, gen := q.cache.get(key)
		if data != nil {
			out[id] = data
			continue
		}
		missing = append(missing, id)
		keys = append(keys, key)
		generations[id] = gen
	}
	if len(missing) > 0 && q.redis != nil {
		hits := q.cacheReadMany(q.ctx, keys)
		pending := missing[:0]
		for i, id := range missing {
			data := hits[keys[i]]
			if len(data) == 0 || data[0] != '[' || !json.Valid(data) {
				pending = append(pending, id)
				continue
			}
			out[id] = data
			q.cache.set(keys[i], data, min(ttl, 10*time.Second), generations[id])
		}
		missing = pending
	}
	if len(missing) == 0 {
		return out
	}

	// Reserve all misses before the single PostgreSQL read. Each key can be
	// invalidated independently while the query is in flight.
	var token string
	if q.redis != nil {
		token = uuid()
		pipe := q.redis.Pipeline()
		for _, id := range missing {
			pipe.Set(q.ctx, fillKey(q.labelKey(id)), token, 2*time.Minute)
		}
		if _, err := pipe.Exec(q.ctx); err != nil {
			token = ""
		}
	}
	rows := q.labelsByID(missing)
	for _, id := range missing {
		out[id] = encode(rows[id])
		q.cache.set(q.labelKey(id), out[id], ttl, generations[id])
	}
	if token != "" {
		pipe := q.redis.Pipeline()
		for _, id := range missing {
			q.cacheFill(q.ctx, pipe, q.labelKey(id), out[id], ttl, token)
		}
		_, _ = pipe.Exec(q.ctx)
	}
	return out
}
