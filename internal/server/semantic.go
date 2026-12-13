package server

import (
	"math"
	"slices"
)

func median(samples []float64) float64 {
	if len(samples) == 0 {
		return 0
	}
	slices.Sort(samples)
	return (samples[(len(samples)-1)/2] + samples[len(samples)/2]) / 2
}
func within(ps []pair, start, end float64) []pair {
	a := []pair{}
	for _, p := range ps {
		if p.Old >= start && p.Old <= end && p.New >= start-1 && p.New <= end+1 {
			a = append(a, p)
		}
	}
	return a
}
func anchors(ps []pair) []pair {
	v := []pair{}
	for _, p := range ps {
		if p.anchor() {
			v = append(v, p)
		}
	}
	return v
}
func drift(ps []pair) float64 {
	v := []float64{}
	for _, p := range ps {
		v = append(v, p.New-p.Old)
	}
	return math.Abs(median(v))
}

// Weight by represented time on each side, rather than allowing many samples in a single shot to dominate.
type timelineStats struct {
	Count             int     `json:"comparedFrames"`
	Support           float64 `json:"support"`
	Structural        float64 `json:"structural"`
	Informative       int     `json:"informative"`
	Distinct          int     `json:"distinct"`
	LongestDifference float64 `json:"longestDifference"`
	LongestUncompared float64 `json:"longestUncompared"`
}

func timeline(ps []pair, start, end float64) timelineStats {
	r := timelineStats{Count: len(ps), Support: 1, Structural: 1}
	var samples [][]byte
	for _, p := range ps {
		if p.Info && p.structure() {
			r.Informative++
			if len(samples) < 3 && !slices.ContainsFunc(samples, func(s []byte) bool { return difference(s, p.pixels) < 12 }) {
				samples = append(samples, p.pixels)
			}
		}
	}
	r.Distinct = len(samples)
	for side := range 2 {
		total, support, structural, run, prev := 0., 0., 0., 0., start
		for i, p := range ps {
			t := max(start, min(end, p.at(side)))
			left, right := start, end
			if i > 0 {
				left = max(start, (ps[i-1].at(side)+t)/2)
			}
			if i+1 < len(ps) {
				right = min(end, (t+ps[i+1].at(side))/2)
			}
			weight := max(0, min(10, right-left))
			total += weight
			if p.Kind != "different" {
				support += weight
				run = 0
			} else {
				run += weight
				r.LongestDifference = max(run, r.LongestDifference)
			}
			if p.Info && p.structure() {
				structural += weight
			}
			r.LongestUncompared = max(r.LongestUncompared, t-prev)
			prev = t
		}
		r.LongestUncompared = max(r.LongestUncompared, end-prev)
		if total == 0 {
			r.Support = 0
			r.Structural = 0
		} else {
			r.Support = min(r.Support, support/total)
			r.Structural = min(r.Structural, structural/total)
		}
	}
	return r
}
func semanticSkip(a, b preview, ps []pair, s M) (M, bool) {
	start, end := num(s["startTime"]), num(s["endTime"])
	if s["actionType"] != "skip" || !slices.Contains([]string{"sponsor", "selfpromo", "intro", "outro"}, str(s, "category")) {
		return nil, false
	}
	from, to := max(0, start-30), min(a.Duration, end+30)
	corePairs, windowPairs := within(ps, start, end), within(ps, from, to)
	core, context := timeline(corePairs, start, end), timeline(windowPairs, from, to)
	var thirds [3]int
	for i := range thirds {
		for _, p := range corePairs {
			if p.Info && p.structure() && p.Old >= start+(end-start)*float64(i)/3 && p.Old <= start+(end-start)*float64(i+1)/3 {
				thirds[i]++
			}
		}
	}
	strong := anchors(windowPairs)
	maxOffset := drift(strong)
	for t := from; t < to; t += 15 {
		var set []pair
		for _, p := range strong {
			if p.Old >= t && p.Old < t+30 {
				set = append(set, p)
			}
		}
		if len(set) >= 3 {
			maxOffset = max(maxOffset, drift(set))
		}
	}
	boundaries := []M{}
	unsafe := false
	for i, t := range []float64{start, end} {
		var before, after *pair
		outside := []pair{}
		for _, p := range strong {
			if p.Old <= t && p.New <= t+1 && t-p.Old <= 15 && t-p.New <= 16 {
				before = &p
			}
			if after == nil && p.Old >= t && p.New >= t-1 && p.Old-t <= 15 && p.New-t <= 16 {
				after = &p
			}
			if i == 0 && p.Old <= t && p.New <= t+1 || i == 1 && p.Old >= t && p.New >= t-1 {
				outside = append(outside, p)
			}
		}
		if len(outside) >= 2 {
			maxOffset = max(maxOffset, drift(outside))
		}
		edge := i == 0 && start == 0 || i == 1 && end == a.Duration
		valid := (before != nil || t == 0) && (after != nil || t == a.Duration) && (edge || len(outside) >= 2)
		gap := 0.
		if before != nil && after != nil {
			gap = max(after.Old-before.Old, after.New-before.New)
		}
		cross := []M{}
		for _, p := range windowPairs {
			if p.anchor() || math.Abs(p.Old-t) > 8 || math.Abs(p.New-t) > 8 {
				continue
			}
			for side, src := range []preview{a, b} {
				dest := b
				if side == 1 {
					dest = a
				}
				tt := p.at(1 - side)
				idx := slices.IndexFunc(dest.Frames, func(f frame) bool { return f.Time == tt })
				if idx < 0 {
					continue
				}
				for _, f := range src.Frames {
					if math.Abs(f.Time-tt) > 10 || !(f.Time < t-1 && tt >= t || f.Time > t+1 && tt < t) {
						continue
					}
					x, y := f, dest.Frames[idx]
					if side == 1 {
						x, y = y, x
					}
					if feature(x, y).Kind == "strong" {
						cross = append(cross, M{"oldTime": x.Time, "newTime": y.Time})
					}
				}
			}
		}
		boundaries = append(boundaries, M{"time": t, "bracketed": valid, "before": before, "after": after, "gap": gap, "crossings": cross, "exteriorAnchors": len(outside)})
		unsafe = unsafe || !valid || gap > 20 || len(cross) > 0
	}
	reasons := []string{}
	check := func(v bool, reason string) {
		if v {
			reasons = append(reasons, reason)
		}
	}
	check(start < 0 || end > a.Duration || end-start < 20 || end-start > 300, "semantic_ineligible_interval")
	check(core.Count < 6 || core.Informative < 4 || core.Distinct < 3 || slices.Contains(thirds[:], 0), "semantic_insufficient_distributed_anchors")
	check(core.Support < .7 || core.Structural < .5, "semantic_core_mismatch")
	check(core.LongestDifference > 12, "semantic_sustained_difference")
	check(core.LongestUncompared > 12 || context.LongestUncompared > 15, "semantic_insufficient_coverage")
	check(context.Support < .7 || context.Structural < .6 || len(strong) < 6, "semantic_context_mismatch")
	check(maxOffset > 1.5, "semantic_timeline_offset")
	check(unsafe, "semantic_boundary_unverified")
	return M{"category": s["category"], "reasons": reasons, "core": core, "window": context, "thirds": thirds, "strictAnchors": len(strong), "maximumOffset": maxOffset, "boundaries": boundaries}, len(reasons) == 0
}
