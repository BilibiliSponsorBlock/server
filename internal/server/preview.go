package server

import (
	"bytes"
	"encoding/binary"
	"errors"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"math"
	"net/url"
	"slices"
	"sort"
	"strings"
)

var lanczos = &draw.Kernel{Support: 3, At: func(x float64) float64 {
	if x == 0 {
		return 1
	}
	if math.Abs(x) >= 3 {
		return 0
	}
	x *= math.Pi
	return 3 * math.Sin(x) * math.Sin(x/3) / (x * x)
}}

type frame struct {
	Time   float64 `json:"time"`
	Pixels []byte  `json:"pixels"`
}
type preview struct {
	Duration float64  `json:"duration"`
	Frames   []frame  `json:"frames"`
	URLs     []string `json:"imageUrls"`
}
type pair struct {
	Old    float64 `json:"oldTime"`
	New    float64 `json:"newTime"`
	Kind   string  `json:"kind"`
	Info   bool    `json:"informative"`
	Corr   float64 `json:"correlation"`
	Diff   float64 `json:"difference"`
	Color  float64 `json:"colorSimilarity"`
	pixels []byte
}

func (p pair) structure() bool { return p.Kind == "strong" || p.Kind == "similar" }
func (p pair) anchor() bool    { return p.structure() && p.Info && p.Corr >= .82 }
func (p pair) at(side int) float64 {
	if side == 0 {
		return p.Old
	}
	return p.New
}
func difference(a, b []byte) float64 {
	sum := 0.
	for i, x := range a {
		sum += math.Abs(float64(x) - float64(b[i]))
	}
	return sum / float64(len(a))
}
func feature(a, b frame) pair {
	p := pair{Old: a.Time, New: b.Time, Kind: "different", pixels: a.Pixels}
	var hist [2][24]float64
	var gray [2][144]float64
	var avg [2]float64
	for k, x := range [][]byte{a.Pixels, b.Pixels} {
		for i, v := range x {
			f := float64(v) * 7 / 255
			low := int(f)
			offset := i % 3 * 8
			hist[k][low+offset] += (1 - f + float64(low)) / 144
			if low < 7 {
				hist[k][low+offset+1] += (f - float64(low)) / 144
			}
			gray[k][i/3] += float64(v) * [3]float64{.299, .587, .114}[i%3]
		}
		for _, v := range gray[k] {
			avg[k] += v / 144
		}
	}
	for i, v := range hist[0] {
		p.Color += math.Sqrt(v*hist[1][i]) / 3
	}
	aa, bb, ab := 0., 0., 0.
	for i := range 144 {
		x, y := gray[0][i]-avg[0], gray[1][i]-avg[1]
		aa += x * x
		bb += y * y
		ab += x * y
	}
	p.Info = aa >= 64*144 && bb >= 64*144
	p.Diff = difference(a.Pixels, b.Pixels)
	if p.Info {
		p.Corr = ab / math.Sqrt(aa*bb)
		switch {
		case p.Corr >= .9 && p.Diff <= 24:
			p.Kind = "strong"
		case p.Corr >= .75 && p.Diff <= 28:
			p.Kind = "similar"
		case p.Corr >= .25 && p.Diff <= 45 && p.Color >= .95:
			p.Kind = "appearance"
		}
	} else if p.Diff <= 3 {
		p.Kind = "similar"
	}
	return p
}

// Alignment depends exclusively on timestamps. Never shift a boundary to improve its visual score.
func align(a, b []frame) []pair {
	w := len(b) + 1
	trace := make([]byte, w*(len(a)+1))
	prev := make([]float64, w)
	cur := make([]float64, w)
	for i, x := range a {
		for j, y := range b {
			v, dir := prev[j+1], byte(1)
			if cur[j] > v {
				v, dir = cur[j], 2
			}
			d := math.Abs(x.Time - y.Time)
			score := prev[j] + 10000 - d
			if d == 0 {
				score = prev[j] + 1e8
			}
			if d <= 3 && score >= v {
				v, dir = score, 3
			}
			cur[j+1] = v
			trace[(i+1)*w+j+1] = dir
		}
		prev, cur = cur, prev
	}
	ls := []pair{}
	for i, j := len(a), len(b); i > 0 && j > 0; {
		switch trace[i*w+j] {
		case 1:
			i--
		case 2:
			j--
		case 3:
			i--
			j--
			ls = append(ls, feature(a[i], b[j]))
		}
	}
	slices.Reverse(ls)
	return ls
}

type window struct {
	n, informative, distinct                         int
	match, structure, coverage, gap, changed, offset float64
}

func summarize(ps []pair, start, end float64) window {
	var w window
	first, last := -1., 0.
	var offsets []float64
	var samples [][]byte
	var local []pair
	for _, p := range ps {
		if p.Old < start || p.Old > end || p.New < start || p.New > end {
			continue
		}
		local = append(local, p)
		w.n++
		if p.Kind != "different" {
			w.match++
		}
		if p.structure() {
			w.structure++
			if p.Info {
				w.informative++
				offsets = append(offsets, p.New-p.Old)
				if first < 0 {
					first = p.Old
				}
				last = p.Old
				if len(samples) < 12 && !slices.ContainsFunc(samples, func(s []byte) bool { return difference(s, p.pixels) < 12 }) {
					samples = append(samples, p.pixels)
				}
			}
		}
	}
	w.distinct = len(samples)
	if first >= 0 && end > start {
		w.coverage = (last - first) / (end - start)
	}
	if w.n > 0 {
		w.match /= float64(w.n)
		w.structure /= float64(w.n)
	}
	if n := len(offsets); n > 0 {
		slices.Sort(offsets)
		w.offset = (offsets[(n-1)/2] + offsets[n/2]) / 2
	}
	for side := range 2 {
		prev, run := start, 0.
		for i, p := range local {
			t := p.at(side)
			w.gap = max(w.gap, t-prev)
			left, right := start, end
			if i > 0 {
				left = (prev + t) / 2
			}
			if i+1 < w.n {
				right = (t + local[i+1].at(side)) / 2
			}
			if p.Kind == "different" {
				run += right - left
				w.changed = max(run, w.changed)
			} else {
				run = 0
			}
			prev = t
		}
		w.gap = max(w.gap, end-prev)
	}
	return w
}
func offsetProblem(ps []pair, start, end float64) bool {
	for t := start; t < end; t += 15 {
		w := summarize(ps, t, min(t+30, end))
		if w.informative >= 4 && math.Abs(w.offset) > 1.5 {
			return true
		}
	}
	return false
}
func region(a, b preview, ps []pair, start, end float64) string {
	w := summarize(ps, start, end)
	if w.informative == 0 || w.gap > 10 {
		return "insufficient_segment_coverage"
	}
	if w.match < .85 || w.structure < .65 {
		return "segment_region_changed"
	}
	prev := false
	for _, p := range ps {
		if p.Old < start || p.Old > end {
			continue
		}
		if prev && p.Kind == "different" {
			return "segment_region_changed"
		}
		prev = p.Kind == "different"
	}
	for side, src := range []preview{a, b} {
		for _, t := range []float64{start, end} {
			idx := sort.Search(len(src.Frames), func(i int) bool { return src.Frames[i].Time >= t })
			for _, pos := range []int{idx - 1, idx} {
				if pos < 0 && t <= 10 || pos >= len(src.Frames) && src.Duration-t <= 10 {
					continue
				}
				if pos < 0 || pos >= len(src.Frames) || math.Abs(src.Frames[pos].Time-t) > 10 {
					return "insufficient_segment_coverage"
				}
				at := src.Frames[pos].Time
				pi := sort.Search(len(ps), func(i int) bool { return ps[i].at(side) >= at })
				if pi == len(ps) || ps[pi].at(side) != at {
					return "segment_boundary_unverified"
				}
				p := ps[pi]
				other := p.at(1 - side)
				if at < t && other > t+1 || at >= t && other < t-1 {
					return "segment_boundary_unverified"
				}
				if !p.anchor() {
					ok := p.structure() && p.Diff <= 3 && (at == 0 || src.Duration-at <= 5)
					if !p.Info && p.structure() && p.Diff <= 3 && math.Abs(p.Old-p.New) <= 1 {
						left, right := false, false
						for _, q := range ps {
							if !q.anchor() {
								continue
							}
							left = left || q.Old < p.Old && q.New < p.New && q.Old >= p.Old-15 && q.New >= p.New-15
							right = right || q.Old > p.Old && q.New > p.New && q.Old <= p.Old+15 && q.New <= p.New+15
						}
						ok = ok || left && right
					}
					if !ok {
						return "segment_boundary_unverified"
					}
				}
			}
			n := 0
			for _, p := range ps {
				if p.anchor() && math.Abs(p.at(side)-t) <= 15 {
					n++
				}
			}
			if n < 2 {
				return "insufficient_segment_coverage"
			}
		}
	}
	return ""
}
func verifyPreview(a, b preview, segments []M) (map[string]bool, M) {
	accepted := map[string]bool{}
	e := M{"oldFrames": len(a.Frames), "newFrames": len(b.Frames), "segmentChecks": []M{}, "globalStatus": "inconclusive", "globalReason": "insufficient_previews"}
	for _, v := range []preview{a, b} {
		if len(v.Frames) < 24 || len(v.Frames) > 1200 || v.Duration < 60 || v.Duration > 7200 {
			return accepted, e
		}
		for i, f := range v.Frames {
			if len(f.Pixels) != 432 || f.Time < 0 || f.Time >= v.Duration || i > 0 && f.Time <= v.Frames[i-1].Time {
				return accepted, e
			}
		}
	}
	if math.Abs(a.Duration-b.Duration) >= 1 {
		e["globalReason"] = "duration_mismatch"
		e["globalStatus"] = "rejected"
		return accepted, e
	}
	for _, u := range a.URLs {
		if slices.Contains(b.URLs, u) {
			e["globalReason"] = "shared_preview_source"
			return accepted, e
		}
	}
	ps := align(a.Frames, b.Frames)
	w := summarize(ps, 0, a.Duration)
	e["pairs"] = ps
	e["matchRatio"] = w.match
	e["matchedFrames"] = math.Round(w.match * float64(w.n))
	e["structuralMatchRatio"] = w.structure
	e["comparedFrames"] = w.n
	e["informativeMatches"] = w.informative
	e["distinctMatches"] = w.distinct
	e["coverage"] = w.coverage
	e["medianOffset"] = w.offset
	reason := ""
	switch {
	case math.Abs(w.offset) > 1.5 || offsetProblem(ps, 0, a.Duration):
		reason = "timeline_offset"
	case w.n == 0:
		reason = "insufficient_aligned_evidence"
	case w.structure < .6 || w.changed > min(30, a.Duration*.05):
		reason = "visual_mismatch"
	case w.match < .85:
		reason = "insufficient_aligned_evidence"
	case w.informative < 24 || w.distinct < 8 || w.coverage < .9 || w.gap > max(15, a.Duration*.025):
		reason = "insufficient_visual_coverage"
	}
	if reason == "" {
		for i := range 4 {
			x := summarize(ps, float64(i)*a.Duration/4, float64(i+1)*a.Duration/4)
			if x.n == 0 || x.match < .7 || x.structure < .4 {
				reason = "visual_mismatch"
			}
		}
	}
	if reason == "" {
		e["globalStatus"] = "accepted"
		e["globalReason"] = "matching_content_and_boundaries"
	} else {
		e["globalReason"] = reason
		if reason == "visual_mismatch" {
			e["globalStatus"] = "rejected"
		}
	}
	checks := []M{}
	semanticAttempts := 0
	for _, s := range segments {
		key := str(s, "UUID")
		x, y := num(s["startTime"]), num(s["endTime"])
		why := reason
		scope := "global"
		if s["actionType"] != "full" {
			why = region(a, b, ps, x, y)
			if why == "" && reason != "" {
				for _, pad := range []float64{30, 60} {
					scope = "local" + text(pad)
					start, end := max(0, x-pad), min(a.Duration, y+pad)
					core := summarize(ps, start, end)
					before, after := summarize(ps, start, x), summarize(ps, y, end)
					if math.Abs(core.offset) > 1.5 || offsetProblem(ps, start, end) {
						why = "local_timeline_offset"
						break
					}
					if core.match < .85 || core.structure < .6 || core.changed > 15 || x-start >= 20 && before.n > 0 && (before.match < .7 || before.structure < .5) || end-y >= 20 && after.n > 0 && (after.match < .7 || after.structure < .5) {
						why = "local_context_mismatch"
						break
					}
					if core.informative >= 6 && core.distinct >= 3 && core.coverage >= .8 && core.gap <= 15 && (x-start < 20 || before.informative >= 2) && (end-y < 20 || after.informative >= 2) {
						why = ""
						break
					}
					why = "insufficient_local_evidence"
				}
			}
		} else if reason != "" {
			why = "full_requires_global_check"
		}
		check := pick(s, "UUID startTime endTime actionType")
		check["scope"] = scope
		check["status"] = "inconclusive"
		check["reason"] = why
		if why == "" {
			accepted[key] = true
			check["status"] = "accepted"
			check["reason"] = "matching_content_and_boundaries"
		} else if strings.Contains(why, "mismatch") || why == "segment_region_changed" {
			check["status"] = "rejected"
		}
		if why != "" && semanticAttempts < 100 {
			if detail, acceptedByContext := semanticSkip(a, b, ps, s); detail != nil {
				semanticAttempts++
				check["semantic"] = detail
				if acceptedByContext {
					accepted[key] = true
					check["scope"] = "semantic"
					check["reason"] = "matching_semantic_skip_context"
					check["status"] = "accepted"
				}
			}
		}
		checks = append(checks, check)
	}
	e["segmentChecks"] = checks
	return accepted, e
}
func (q *request) sheet(raw string, limit int64) ([]byte, error) {
	if strings.HasPrefix(raw, "//") {
		raw = "https:" + raw
	}
	u, e := url.Parse(raw)
	if e != nil || u.User != nil || u.Port() != "" || !strings.HasSuffix(u.Hostname(), ".hdslb.com") || u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("invalid_preview_host")
	}
	u.Scheme = "https"
	return q.cidFetch(u.String(), "cdn", limit)
}
func (q *request) fingerprint(id, cid string, duration float64) (preview, error) {
	v := preview{Duration: duration}
	var r struct {
		Code int
		Data struct {
			Cols   int `json:"img_x_len"`
			Rows   int `json:"img_y_len"`
			Width  int `json:"img_x_size"`
			Height int `json:"img_y_size"`
			Image  []string
			Index  []int
			PVData string
		}
	}
	if e := q.cidAPI("/x/player/videoshot", url.Values{"bvid": {id}, "cid": {cid}, "index": {"1"}}, &r.Data); e != nil {
		return v, e
	}
	d := r.Data
	if d.Cols < 1 || d.Cols > 20 || d.Rows < 1 || d.Rows > 20 || d.Height < 1 || d.Height > 20000 || d.Width < 1 || d.Width > 20000 || d.Height*d.Width*d.Rows*d.Cols > 20000000 || len(d.Image) == 0 || len(d.Image) > 12 {
		return v, errors.New("invalid_preview_layout")
	}
	if len(d.Index) == 0 {
		b, e := q.sheet(d.PVData, 8192)
		if e != nil || len(b)%2 != 0 {
			return v, errors.New("missing_preview_index")
		}
		for i := 0; i < len(b); i += 2 {
			d.Index = append(d.Index, int(binary.BigEndian.Uint16(b[i:])))
		}
	}
	if len(d.Index) < 25 || len(d.Index) > 1201 || d.Index[0] != 0 || d.Index[1] != 0 {
		return v, errors.New("invalid_preview_index")
	}
	times := d.Index[1:]
	remaining := int64(12 << 20)
	for _, uri := range d.Image {
		if slices.Contains(v.URLs, uri) || len(v.Frames) >= len(times) {
			return v, errors.New("duplicate_preview_sheets")
		}
		v.URLs = append(v.URLs, uri)
		b, e := q.sheet(uri, min(4<<20, remaining))
		if e != nil {
			return v, e
		}
		remaining -= int64(len(b))
		meta, _, e := image.DecodeConfig(bytes.NewReader(b))
		if e != nil || meta.Width != d.Width*d.Cols || meta.Height != d.Rows*d.Height {
			return v, errors.New("invalid_preview_image")
		}
		src, _, e := image.Decode(bytes.NewReader(b))
		if e != nil {
			return v, e
		}
		dst := image.NewRGBA(image.Rect(0, 0, 16*d.Cols, 9*d.Rows))
		lanczos.Scale(dst, dst.Bounds(), src, src.Bounds(), draw.Src, nil)
		for i := 0; i < d.Rows*d.Cols && len(v.Frames) < len(times); i++ {
			data := make([]byte, 0, 432)
			for y := range 9 {
				for x := range 16 {
					c := dst.RGBAAt(i%d.Cols*16+x, i/d.Cols*9+y)
					data = append(data, c.R, c.G, c.B)
				}
			}
			v.Frames = append(v.Frames, frame{float64(times[len(v.Frames)]), data})
		}
	}
	if len(v.Frames) != len(times) {
		return v, errors.New("invalid_preview_index")
	}
	q.savePreview("preview:"+id+":"+cid, v)
	return v, nil
}
