package server

import (
	"encoding/json"
	"strconv"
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

	for _, id := range missing {
		key := q.labelKey(id)
		gen := generations[id]
		value, err, _ := q.flight.Do("labels:"+key+":"+strconv.FormatUint(gen, 10), func() (any, error) {
			if data, current := q.cache.get(key); data != nil && current == gen {
				return data, nil
			}
			var token string
			if q.redis != nil {
				token = uuid()
				if err := q.redis.Set(q.ctx, fillKey(key), token, 2*time.Minute).Err(); err != nil {
					token = ""
				}
			}
			data := encode(q.labelsByID([]string{id})[id])
			q.cache.set(key, data, ttl, gen)
			if token != "" {
				pipe := q.redis.Pipeline()
				fallback := q.cacheFill(q.ctx, pipe, key, data, ttl, token)
				_, _ = pipe.Exec(q.ctx)
				if fallback != nil {
					fallback()
				}
			}
			return data, nil
		})
		must(err)
		out[id] = value.([]byte)
	}
	return out
}
