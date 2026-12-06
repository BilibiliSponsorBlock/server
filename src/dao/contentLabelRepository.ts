import { randomUUID } from "crypto";
import { db } from "../databases/databases";
import { QueryExecutor, withTransaction } from "../databases/transaction";
import { ContentLabelCategory, ContentLabelTargetType } from "../config/contentLabelDefinitions";
import { SBSConfig } from "../types/config.model";

export interface ContentLabelRow {
    id: string;
    targetType: ContentLabelTargetType;
    targetID: string;
    category: ContentLabelCategory;
    positiveVotes: number;
    negativeVotes: number;
    state: "pending" | "active" | "contested" | "rejected";
    source: "community" | "reference";
    sourceRef: string;
    createdAt: number;
    updatedAt: number;
    evidenceVideoIDs: string[];
    evidenceCount: number;
}

export interface ContentLabelSubmission {
    targetType: ContentLabelTargetType;
    targetID: string;
    category: ContentLabelCategory;
    evidenceVideoIDs: string[];
}

interface LabelConfig {
    minPositiveVotes: number;
    minNetVotes: number;
    minNegativeVotesToContest: number;
    uploaderMinimumEvidenceVideos: number;
}

function decideState(
    label: Pick<ContentLabelRow, "source" | "state" | "targetType">,
    positiveVotes: number,
    negativeVotes: number,
    evidenceCount: number,
    config: LabelConfig,
): ContentLabelRow["state"] {
    if (label.source === "reference") {
        return negativeVotes >= config.minNegativeVotesToContest ? "contested" : "active";
    }

    const requiredEvidence = label.targetType === "uploader" ? config.uploaderMinimumEvidenceVideos : 1;
    if (positiveVotes >= config.minPositiveVotes
        && positiveVotes - negativeVotes >= config.minNetVotes
        && evidenceCount >= requiredEvidence) {
        return "active";
    }
    if (negativeVotes >= config.minNegativeVotesToContest && negativeVotes - positiveVotes >= config.minNetVotes) {
        return "rejected";
    }
    return label.state === "active" || label.state === "contested" ? "contested" : "pending";
}

function loadLabel(connection: QueryExecutor,
    targetType: ContentLabelTargetType, targetID: string, category: ContentLabelCategory): Promise<ContentLabelRow | null> {
    return connection.prepare(
        "get",
        `SELECT "id", "targetType", "targetID", "category", "positiveVotes", "negativeVotes", "state", "source", "sourceRef", "createdAt", "updatedAt"
        FROM public."contentLabels" WHERE "targetType" = ? AND "targetID" = ? AND "category" = ?`,
        [targetType, targetID, category],
    ) as Promise<ContentLabelRow | null>;
}

async function listEvidence(connection: QueryExecutor,
    labelID: string): Promise<string[]> {
    const rows = await connection.prepare(
        "all", `SELECT "videoID" FROM public."contentLabelEvidence" WHERE "labelID" = ? ORDER BY "videoID" LIMIT 20`, [labelID],
    ) as { videoID: string }[];
    return rows.map(({ videoID }) => videoID);
}

async function addEvidence(
    connection: QueryExecutor,
    labelID: string,
    evidenceVideoIDs: string[],
    userID: string,
    hashedIP: string,
    now: number,
): Promise<number> {
    for (const videoID of evidenceVideoIDs) {
        await connection.prepare(
            "run",
            `INSERT INTO public."contentLabelEvidence" ("labelID", "videoID", "addedAt") VALUES (?, ?, ?)
            ON CONFLICT ("labelID", "videoID") DO NOTHING`,
            [labelID, videoID, now],
        );
        await connection.prepare(
            "run",
            `INSERT INTO private."contentLabelEvidenceSubmissions" ("labelID", "videoID", "userID", "hashedIP", "timeSubmitted")
            VALUES (?, ?, ?, ?, ?) ON CONFLICT ("labelID", "videoID", "userID") DO NOTHING`,
            [labelID, videoID, userID, hashedIP, now],
        );
    }
    const count = await connection.prepare(
        "get", `SELECT COUNT(*)::int AS "count" FROM public."contentLabelEvidence" WHERE "labelID" = ?`, [labelID],
    ) as { count: number };
    return Number(count.count);
}

async function getVoteCounts(connection: QueryExecutor,
    labelID: string): Promise<{ positiveVotes: number; negativeVotes: number }> {
    const counts = await connection.prepare(
        "get",
        `SELECT COUNT(*) FILTER (WHERE "type" = 1)::int AS "positiveVotes",
        COUNT(*) FILTER (WHERE "type" = -1)::int AS "negativeVotes"
        FROM private."contentLabelVotes" WHERE "labelID" = ?`,
        [labelID],
    ) as { positiveVotes: number; negativeVotes: number };
    return { positiveVotes: Number(counts.positiveVotes), negativeVotes: Number(counts.negativeVotes) };
}

async function saveLabelState(
    connection: QueryExecutor,
    label: ContentLabelRow,
    positiveVotes: number,
    negativeVotes: number,
    evidenceCount: number,
    config: LabelConfig,
    now: number,
): Promise<void> {
    const state = decideState(label, positiveVotes, negativeVotes, evidenceCount, config);
    await connection.prepare(
        "run",
        `UPDATE public."contentLabels" SET "positiveVotes" = ?, "negativeVotes" = ?, "state" = ?, "updatedAt" = ? WHERE "id" = ?`,
        [positiveVotes, negativeVotes, state, now, label.id],
    );
}

export function submitContentLabels(
    submissions: ContentLabelSubmission[],
    userID: string,
    hashedIP: string,
    now: number,
    config: SBSConfig["contentLabels"],
): Promise<ContentLabelRow[]> {
    return withTransaction(async (connection) => {
        const result: ContentLabelRow[] = [];
        for (const submission of submissions) {
            const proposedID = randomUUID();
            await connection.prepare(
                "run",
                `INSERT INTO public."contentLabels" ("id", "targetType", "targetID", "category", "source", "createdAt", "updatedAt")
                VALUES (?, ?, ?, ?, 'community', ?, ?)
                ON CONFLICT ("targetType", "targetID", "category") DO NOTHING`,
                [proposedID, submission.targetType, submission.targetID, submission.category, now, now],
            );
            const label = await connection.prepare(
                "get",
                `SELECT "id", "targetType", "targetID", "category", "positiveVotes", "negativeVotes", "state", "source", "sourceRef", "createdAt", "updatedAt"
                FROM public."contentLabels" WHERE "targetType" = ? AND "targetID" = ? AND "category" = ? FOR UPDATE`,
                [submission.targetType, submission.targetID, submission.category],
            ) as ContentLabelRow;

            const evidenceCount = await addEvidence(connection, label.id, submission.evidenceVideoIDs, userID, hashedIP, now);
            await connection.prepare(
                "run",
                `INSERT INTO private."contentLabelVotes" ("labelID", "userID", "hashedIP", "type", "timeSubmitted")
                VALUES (?, ?, ?, 1, ?) ON CONFLICT ("labelID", "userID") DO NOTHING`,
                [label.id, userID, hashedIP, now],
            );
            const counts = await getVoteCounts(connection, label.id);
            await saveLabelState(connection, label, counts.positiveVotes, counts.negativeVotes, evidenceCount, config, now);
            const updated = await loadLabel(connection, submission.targetType, submission.targetID, submission.category);
            result.push({ ...updated, evidenceVideoIDs: await listEvidence(connection, label.id), evidenceCount } as ContentLabelRow);
        }
        return result;
    });
}

export function voteOnContentLabel(
    targetType: ContentLabelTargetType,
    targetID: string,
    category: ContentLabelCategory,
    userID: string,
    hashedIP: string,
    vote: -1 | 0 | 1,
    now: number,
    config: SBSConfig["contentLabels"],
): Promise<ContentLabelRow | null> {
    return withTransaction(async (connection) => {
        const label = await connection.prepare(
            "get",
            `SELECT "id", "targetType", "targetID", "category", "positiveVotes", "negativeVotes", "state", "source", "sourceRef", "createdAt", "updatedAt"
            FROM public."contentLabels" WHERE "targetType" = ? AND "targetID" = ? AND "category" = ? FOR UPDATE`,
            [targetType, targetID, category],
        ) as ContentLabelRow | undefined;
        if (!label) return null;

        const oldVote = await connection.prepare(
            "get", `SELECT "type" FROM private."contentLabelVotes" WHERE "labelID" = ? AND "userID" = ?`, [label.id, userID],
        ) as { type: number } | undefined;
        if ((oldVote?.type ?? 0) === vote) {
            const evidenceCount = Number((await connection.prepare(
                "get", `SELECT COUNT(*)::int AS "count" FROM public."contentLabelEvidence" WHERE "labelID" = ?`, [label.id],
            ) as { count: number }).count);
            return { ...label, evidenceVideoIDs: await listEvidence(connection, label.id), evidenceCount };
        }

        if (vote === 0) {
            await connection.prepare(
                "run", `DELETE FROM private."contentLabelVotes" WHERE "labelID" = ? AND "userID" = ?`, [label.id, userID],
            );
        } else {
            await connection.prepare(
                "run",
                `INSERT INTO private."contentLabelVotes" ("labelID", "userID", "hashedIP", "type", "timeSubmitted")
                VALUES (?, ?, ?, ?, ?) ON CONFLICT ("labelID", "userID") DO UPDATE SET
                "hashedIP" = EXCLUDED."hashedIP", "type" = EXCLUDED."type", "timeSubmitted" = EXCLUDED."timeSubmitted"`,
                [label.id, userID, hashedIP, vote, now],
            );
        }

        const counts = await getVoteCounts(connection, label.id);
        const evidenceCount = Number((await connection.prepare(
            "get", `SELECT COUNT(*)::int AS "count" FROM public."contentLabelEvidence" WHERE "labelID" = ?`, [label.id],
        ) as { count: number }).count);
        await saveLabelState(connection, label, counts.positiveVotes, counts.negativeVotes, evidenceCount, config, now);
        const updated = await loadLabel(connection, targetType, targetID, category);
        return { ...updated, evidenceVideoIDs: await listEvidence(connection, label.id), evidenceCount } as ContentLabelRow;
    });
}

export async function getActiveContentLabels(
    targetType: ContentLabelTargetType,
    targetIDs: string[],
): Promise<ContentLabelRow[]> {
    const rows = await db.prepare(
        "all",
        `SELECT "id", "targetType", "targetID", "category", "positiveVotes", "negativeVotes", "state", "source", "sourceRef", "createdAt", "updatedAt"
        FROM public."contentLabels" WHERE "state" = 'active' AND "targetType" = ? AND "targetID" = ANY(?)
        ORDER BY "targetID", "category"`,
        [targetType, targetIDs],
    ) as ContentLabelRow[];
    return addEvidenceToRows(rows);
}

export async function getActiveContentLabelPage(
    targetType: ContentLabelTargetType,
    category: ContentLabelCategory,
    snapshot: number,
    afterTargetID: string,
    limit: number,
): Promise<ContentLabelRow[]> {
    const rows = await db.prepare(
        "all",
        `SELECT "id", "targetType", "targetID", "category", "positiveVotes", "negativeVotes", "state", "source", "sourceRef", "createdAt", "updatedAt"
        FROM public."contentLabels" WHERE "state" = 'active' AND "targetType" = ? AND "category" = ?
        AND "updatedAt" <= ? AND "targetID" > ? ORDER BY "targetID" LIMIT ?`,
        [targetType, category, snapshot, afterTargetID, limit],
    ) as ContentLabelRow[];
    return addEvidenceToRows(rows);
}

export async function getContentLabelFeedSnapshot(targetType: ContentLabelTargetType, category: ContentLabelCategory): Promise<number> {
    const result = await db.prepare(
        "get",
        `SELECT COALESCE(MAX("updatedAt"), 0)::bigint AS "snapshot" FROM public."contentLabels"
        WHERE "targetType" = ? AND "category" = ?`,
        [targetType, category],
    ) as { snapshot: number };
    return Number(result.snapshot);
}

async function addEvidenceToRows(rows: ContentLabelRow[]): Promise<ContentLabelRow[]> {
    if (rows.length === 0) return [];
    const evidence = await db.prepare(
        "all",
        `SELECT "labelID", "videoID", "evidenceCount" FROM (
            SELECT "labelID", "videoID", COUNT(*) OVER (PARTITION BY "labelID")::int AS "evidenceCount",
                ROW_NUMBER() OVER (PARTITION BY "labelID" ORDER BY "videoID") AS row_number
            FROM public."contentLabelEvidence" WHERE "labelID" = ANY(?)
        ) evidence WHERE row_number <= 20 ORDER BY "labelID", "videoID"`,
        [rows.map((row) => row.id)],
    ) as { labelID: string; videoID: string; evidenceCount: number }[];
    const byLabel = new Map<string, string[]>();
    const countByLabel = new Map<string, number>();
    for (const row of evidence) {
        byLabel.set(row.labelID, [...(byLabel.get(row.labelID) ?? []), row.videoID]);
        countByLabel.set(row.labelID, Number(row.evidenceCount));
    }
    return rows.map((row) => ({ ...row, evidenceVideoIDs: byLabel.get(row.id) ?? [], evidenceCount: countByLabel.get(row.id) ?? 0 }));
}

export async function importReferenceUploaderLabels(
    entries: { uid: string; category: ContentLabelCategory; sourceRef: string }[],
    now: number,
): Promise<number> {
    if (entries.length === 0) return 0;
    const ids = entries.map(() => randomUUID());
    const inserted = await db.prepare(
        "all",
        `INSERT INTO public."contentLabels" ("id", "targetType", "targetID", "category", "state", "source", "sourceRef", "createdAt", "updatedAt")
        SELECT data."id", 'uploader', data."uid", data."category", 'active', 'reference', data."sourceRef", ?, ?
        FROM unnest(?::uuid[], ?::text[], ?::text[], ?::text[]) AS data("id", "uid", "category", "sourceRef")
        ON CONFLICT ("targetType", "targetID", "category") DO NOTHING RETURNING "targetID"`,
        [now, now, ids, entries.map((entry) => entry.uid), entries.map((entry) => entry.category), entries.map((entry) => entry.sourceRef)],
    ) as { targetID: string }[];
    return inserted.length;
}
