import { Response } from "express";

export function setSegmentCacheHeaders(res: Response): void {
    res.set("Cache-Control", "no-cache");
}

export function setPrivateSegmentCacheHeaders(res: Response): void {
    res.set("Cache-Control", "no-store");
}

/** Expire statistics snapshots at their original cache window, including midnight. */
export function setContributionCacheHeaders(res: Response, remainingSeconds = 0): void {
    const remaining = Math.max(0, Math.min(300, Math.floor(remainingSeconds)));
    if (!remaining) {
        setPrivateSegmentCacheHeaders(res);
        return;
    }
    res.set("Cache-Control", `public, max-age=${Math.min(60, remaining)}, s-maxage=${remaining}`);
}
