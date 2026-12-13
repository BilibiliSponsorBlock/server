import { reputationKey } from "../redis/redisKeys";
import { QueryCacher } from "../../utils/queryCacher";
import { UserID } from "../../types/user.model";
import { config } from "../../config";
import { operationContext, operationTime } from "../../databases/operationContext";
import { Batch } from "../statistics/batch";
import { QueryExecutor, withTransaction } from "../../databases/transaction";
import { ActionType } from "../../types/segments.model";

interface ViewedSegment {
    UUID: string;
    userID: UserID;
    crossed: boolean;
    service: string;
    category: string;
    actionType: string;
    startTime: number;
    endTime: number;
}

const dayFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});

export interface ViewReport { uuid: string; receivedAt: number }

export function groupReports(reports: ViewReport[]) {
    const groups = new Map<string, Map<string, { count: number; latest: number }>>();
    for (const { uuid, receivedAt } of reports) {
        const date = dayFormatter.format(receivedAt);
        const days = groups.get(uuid) ?? new Map<string, { count: number; latest: number }>();
        const group = days.get(date) ?? { count: 0, latest: receivedAt };
        group.count++;
        group.latest = Math.max(receivedAt, group.latest);
        days.set(date, group);
        groups.set(uuid, days);
    }
    return groups;
}

const updateViews = `WITH amounts AS (
    SELECT * FROM unnest(?::text[], ?::bigint[]) AS a(uuid, amount)
), locked AS MATERIALIZED (
    SELECT s."UUID", a.amount FROM public."sponsorTimes" s JOIN amounts a ON s."UUID"=a.uuid
    WHERE s."shadowHidden" != 1 ORDER BY s."UUID" FOR UPDATE OF s
)
UPDATE public."sponsorTimes" s SET views = s.views + l.amount FROM locked l WHERE s."UUID"=l."UUID"
RETURNING s."UUID", s."userID", s.service, s.category, s."actionType", s."startTime", s."endTime",
    (s.views > 5 AND s.views - l.amount <= 5) AS crossed`;

const recordDailySkip = `INSERT INTO private.segment_daily_stats
    (stat_date, service, segment_uuid, contributor_public_id, category, action_type, skip_count, saved_ms, updated_at)
    SELECT * FROM unnest(?::date[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::bigint[], ?::bigint[], ?::bigint[])
    ORDER BY 1,2,3,5,6
    ON CONFLICT (stat_date, service, segment_uuid, category, action_type) DO UPDATE SET
        skip_count = segment_daily_stats.skip_count + excluded.skip_count,
        saved_ms = segment_daily_stats.saved_ms + excluded.saved_ms,
        updated_at = GREATEST(segment_daily_stats.updated_at, excluded.updated_at)`;

export async function writeViewBatch(connection: QueryExecutor, reports: ViewReport[], affected = new Set<UserID>()): Promise<void> {
    if (!reports.length) return;
    const groups = groupReports(reports);
    const ids = [...groups.keys()];
    const amounts = ids.map(id => [...groups.get(id).values()].reduce((sum, day) => sum + day.count, 0));
    const segments: ViewedSegment[] = await connection.prepare("all", updateViews, [ids, amounts]);
    const rows: (number | string)[][] = [];
    for (const segment of segments) {
        if (segment.crossed) affected.add(segment.userID);
        if (segment.actionType !== ActionType.Skip) continue;
        const duration = segment.endTime - segment.startTime;
        const cap = config.maxRewardTimePerSegmentInSeconds;
        const saved = Number.isFinite(duration) && Number.isFinite(cap)
            ? Math.round(Math.max(0, Math.min(duration, cap)) * 1000) : 0;
        for (const [date, day] of groups.get(segment.UUID)) {
            rows.push([date, segment.service, segment.UUID, segment.userID, segment.category, segment.actionType,
                day.count, saved * day.count, day.latest]);
        }
    }
    if (rows.length) await connection.prepare("run", recordDailySkip, rows[0].map((_, i) => rows.map(row => row[i])));
}

export function invalidateViews(affected: Set<UserID>) {
    for (const user of affected) QueryCacher.clearKey(reputationKey(user));
}

async function commitViews(reports: ViewReport[]) {
    const affected = new Set<UserID>();
    await withTransaction(async connection => {
        await connection.prepare("run", "SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='2s'");
        await writeViewBatch(connection, reports, affected);
    });
    const context = operationContext.getStore();
    if (context) context.afterCommit.push(() => Promise.resolve(invalidateViews(affected)));
    else invalidateViews(affected);
}

const settings = config.statistics;
export const viewBuffer = new Batch<ViewReport, void>(settings.flushIntervalMs, settings.maxBatchEvents,
    settings.maxPendingEvents, async reports => {
        await commitViews(reports);
        return reports.map(() => undefined);
    });

export function recordSegmentView(uuid: string): Promise<void> {
    const report = { uuid, receivedAt: operationTime() };
    // Replays and simulations must stay inside the receipt/savepoint transaction.
    const context = operationContext.getStore();
    if (context?.views) { context.views.push(report); return Promise.resolve(); }
    if (context || !settings.batchWriteEnabled) return commitViews([report]);
    return viewBuffer.push(report);
}
