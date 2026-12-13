import { Request, Response } from "express";
import { config } from "../config";
import { getCategoryNames } from "../config/categories";
import { db } from "../databases/databases";
import { isUserBanned } from "../service/checkBan";
import { isUserVIP } from "../service/VIPUserService";
import { Category, SegmentUUID } from "../types/segments.model";
import { HashedUserID, UserID } from "../types/user.model";
import { getHashCache } from "../utils/HashCacheUtil";
import { Logger } from "../utils/logger";
import { canSubmit } from "../utils/permissions";
import { getReputation } from "../service/reputationService";
const maxRewardTime = config.maxRewardTimePerSegmentInSeconds;

const summaryFields = ["minutesSaved", "segmentCount", "ignoredSegmentCount", "viewCount", "ignoredViewCount"];
async function getSegmentSummary(userID: HashedUserID, includeTotals: boolean): Promise<Record<string, number>> {
    const excluded = includeTotals && await isUserBanned(userID) ? 2 : 1;
    return db.prepare("get", `SELECT
        COALESCE(SUM(CASE WHEN "shadowHidden"=1 THEN 0 ELSE (LEAST(?,"endTime"-"startTime")/60)*views END)
            FILTER (WHERE votes > -2 AND "shadowHidden"<>?),0) AS "minutesSaved",
        COUNT(*) FILTER (WHERE votes > -2 AND "shadowHidden"<>?) AS "segmentCount",
        COUNT(*) FILTER (WHERE votes<=-2 OR "shadowHidden"=1) AS "ignoredSegmentCount",
        COALESCE(SUM(views) FILTER (WHERE votes > -2 AND "shadowHidden"<>1),0) AS "viewCount",
        COALESCE(SUM(views) FILTER (WHERE votes<=-2 OR "shadowHidden"=1),0) AS "ignoredViewCount"
        FROM "sponsorTimes" WHERE "userID"=?`, [maxRewardTime,excluded,excluded,userID], { useReplica: true });
}

async function dbGetUsername(userID: HashedUserID) {
    try {
        const row = await db.prepare("get", `SELECT "userName" FROM "userNames" WHERE "userID" = ?`, [userID]);
        return row?.userName ?? userID;
    } catch (err) /* istanbul ignore next */ {
        return false;
    }
}

async function dbGetWarningsForUser(userID: HashedUserID): Promise<number> {
    try {
        const row = await db.prepare("get", `SELECT COUNT(*) as total FROM "warnings" WHERE "userID" = ? AND "enabled" = 1 AND "type" = 0`, [userID], { useReplica: true });
        return row?.total ?? 0;
    } catch (err) /* istanbul ignore next */ {
        Logger.error(`Couldn't get warnings for user ${userID}. returning 0`);
        return 0;
    }
}

async function dbGetDeArrowWarningReasonForUser(userID: HashedUserID): Promise<number> {
    try {
        const row = await db.prepare("get", `SELECT reason FROM "warnings" WHERE "userID" = ? AND "enabled" = 1 AND "type" = 1`, [userID], { useReplica: true });
        return row?.reason ?? 0;
    } catch (err) /* istanbul ignore next */ {
        Logger.error(`Couldn't get warnings for user ${userID}. returning 0`);
        return 0;
    }
}

async function dbGetLastSegmentForUser(userID: HashedUserID): Promise<SegmentUUID> {
    try {
        const row = await db.prepare("get", `SELECT "UUID" FROM "sponsorTimes" WHERE "userID" = ? ORDER BY "timeSubmitted" DESC LIMIT 1`, [userID], { useReplica: true });
        return row?.UUID ?? null;
    } catch (err) /* istanbul ignore next */ {
        return null;
    }
}

async function dbGetActiveWarningReasonForUser(userID: HashedUserID): Promise<string> {
    try {
        const row = await db.prepare("get", `SELECT reason FROM "warnings" WHERE "userID" = ? AND "enabled" = 1 AND "type" = 0 ORDER BY "issueTime" DESC LIMIT 1`, [userID], { useReplica: true });
        return row?.reason ?? "";
    } catch (err) /* istanbul ignore next */ {
        Logger.error(`Couldn't get reason for user ${userID}. returning blank`);
        return "";
    }
}

async function dbGetBanned(userID: HashedUserID): Promise<boolean> {
    try {
        return await isUserBanned(userID);
    } catch (err) /* istanbul ignore next */ {
        return false;
    }
}

async function getPermissions(userID: HashedUserID): Promise<Record<string, boolean>> {
    const result: Record<string, boolean> = {};
    for (const category of getCategoryNames()) {
        result[category] = (await canSubmit(userID, category as Category)).canSubmit;
    }

    return result;
}

type cases = Record<string, any>

const executeIfFunction = (f: any) =>
    typeof f === "function" ? f() : f;

const objSwitch = (cases: cases) => (defaultCase: string) => (key: string) =>
    Object.prototype.hasOwnProperty.call(cases, key) ? cases[key] : defaultCase;

const functionSwitch = (cases: cases) => (defaultCase: string) => (key: string) =>
    executeIfFunction(objSwitch(cases)(defaultCase)(key));

const dbGetValue = (userID: HashedUserID, property: string): Promise<string | SegmentUUID | number> => {
    return functionSwitch({
        userID,
        userName: () => dbGetUsername(userID),
        warnings: () => dbGetWarningsForUser(userID),
        warningReason: () => dbGetActiveWarningReasonForUser(userID),
        deArrowWarningReason: () => dbGetDeArrowWarningReasonForUser(userID),
        banned: () => dbGetBanned(userID),
        reputation: () => getReputation(userID),
        vip: () => isUserVIP(userID),
        lastSegmentID: () => dbGetLastSegmentForUser(userID),
        permissions: () => getPermissions(userID),
    })("")(property);
};

async function getUserInfo(req: Request, res: Response): Promise<Response> {
    const userID = req.query.userID as UserID;
    const hashedUserID: HashedUserID = userID ? await getHashCache(userID) : req.query.publicUserID as HashedUserID;
    const defaultProperties: string[] = ["userID", "userName", "minutesSaved", "segmentCount", "ignoredSegmentCount",
        "viewCount", "ignoredViewCount", "warnings", "warningReason", "reputation",
        "vip", "lastSegmentID"];
    const allProperties: string[] = [...defaultProperties, "banned", "permissions",
        "ignoredSegmentCount", "titleSubmissionCount", "thumbnailSubmissionCount", "deArrowWarningReason"];
    let paramValues: string[] = req.query.values
        ? JSON.parse(req.query.values as string)
        : req.query.value
            ? Array.isArray(req.query.value)
                ? req.query.value
                : [req.query.value]
            : defaultProperties;
    if (!Array.isArray(paramValues)) {
        return res.status(400).send("Invalid values");
    }
    // filter array to only include from allProperties
    paramValues = paramValues.filter(param => allProperties.includes(param));
    if (paramValues.length === 0) {
        // invalid values
        return res.status(400).send("No valid values specified");
    }

    if (hashedUserID == undefined) {
        //invalid request
        return res.status(400).send("Invalid userID or publicUserID parameter");
    }

    try {
        const responseObj = {} as Record<string, string | SegmentUUID | number>;
        const fields = new Set(paramValues);
        const totals = fields.has("minutesSaved") || fields.has("segmentCount");
        if (totals) { fields.add("minutesSaved"); fields.add("segmentCount"); }
        const summary = summaryFields.some(key => fields.has(key)) ? await getSegmentSummary(hashedUserID, totals) : {};
        for (const field of fields) {
            responseObj[field] = summaryFields.includes(field) ? summary[field] : await dbGetValue(hashedUserID, field);
        }

        return res.send(responseObj);
    } catch (err) {
        Logger.error(err as string);
        return res.sendStatus(500);
    }
}

export async function endpoint(req: Request, res: Response): Promise<Response> {
    try {
        return await getUserInfo(req, res);
    } catch (err) /* istanbul ignore next */ {
        if (err instanceof SyntaxError) { // catch JSON.parse error
            return res.status(400).send("Invalid values JSON");
        } else return res.sendStatus(500);
    }
}
