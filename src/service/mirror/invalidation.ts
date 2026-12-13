import redis from "../redis/redis";
import { getHash } from "../../utils/HashCacheUtil";
import { Logger } from "../../utils/logger";
import * as keys from "../redis/redisKeys";

export const cachedTables = new Set(["public.sponsorTimes", "private.sponsorTimes", "public.portVideo", "public.userFeatures",
    "public.videoInfo", "public.lockCategories", "private.tempVipLog", "public.shadowBannedUsers"]);

/** Invalidate both sides of key/visibility changes, only after the cursor transaction commits. */
export function addCacheKeys(target: Set<string>, table: string, row: any): void {
    if (!row) return;
    if (table === "private.sponsorTimes") {
        target.add(keys.shadowHiddenIPKey(row.videoID, row.cid, row.timeSubmitted, row.service));
    } else if (table === "public.sponsorTimes") {
        const hash = row.hashedVideoID || getHash(row.videoID, 1);
        target.add(keys.skipSegmentsKey(row.videoID, row.service));
        target.add(keys.skipSegmentsHashKey(hash, row.service));
        target.add(keys.skipSegmentGroupsKey(row.videoID, row.cid, row.service));
        target.add(keys.videoLabelsKey(row.videoID, row.service));
        target.add(keys.videoLabelsHashKey(hash.slice(0,4), row.service));
        target.add(keys.ratingHashKey(hash, row.service));
        target.add(keys.reputationKey(row.userID));
        target.add(keys.cidListKey(row.videoID));
    } else if (table === "public.portVideo") {
        target.add(keys.portVideoCacheKey(row.bvID));
        target.add(keys.portVideoByHashCacheKey(getHash(row.bvID, 1)));
    } else if (table === "public.userFeatures") target.add(keys.userFeatureKey(row.userID,row.feature));
    else if (table === "public.videoInfo") target.add(keys.videoDetailCacheKey(row.videoID));
    else if (table === "private.tempVipLog" && row.targetUserID) target.add(keys.tempVIPKey(row.targetUserID));
    else if (row.userID) target.add(keys.reputationKey(row.userID));
}

export async function invalidateKeys(keys: Set<string>): Promise<void> {
    const all = [...keys];
    for (let i = 0; i < all.length; i += 128) {
        await redis.del(...all.slice(i, i + 128)).catch(error => Logger.error(error));
    }
}
