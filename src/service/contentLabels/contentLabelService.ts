import { getHashCache, getHashedIP } from "../../utils/HashCacheUtil";
import { IPAddress } from "../../types/segments.model";
import { UserID } from "../../types/user.model";
import { config } from "../../config";
import { CONTENT_LABEL_DEFINITIONS, ContentLabelCategory, ContentLabelTargetType, isContentLabelCategory, supportsContentLabelTarget } from "../../config/contentLabelDefinitions";
import { ContentLabelRow, ContentLabelSubmission, getActiveContentLabelPage, getActiveContentLabels, getContentLabelFeedSnapshot, submitContentLabels, voteOnContentLabel } from "../../dao/contentLabelRepository";
import { getVideoDetails } from "../api/getVideoDetails";
import { validate as isBilibiliVideoID } from "../validate/bilibiliID";

export class ContentLabelError extends Error {
    constructor(readonly statusCode: number, message: string) {
        super(message);
        this.name = "ContentLabelError";
    }
}

export interface ParsedContentLabelSubmission {
    userID: UserID;
    video?: { videoID: string; categories: ContentLabelCategory[] };
    uploader?: { uid: string; categories: ContentLabelCategory[]; evidenceVideoIDs: string[] };
}

const validUid = (uid: unknown): uid is string => typeof uid === "string" && /^[1-9]\d{0,19}$/.test(uid);
export const isValidContentLabelUid = validUid;

function parseCategories(value: unknown): ContentLabelCategory[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > Object.keys(CONTENT_LABEL_DEFINITIONS).length
        || value.some((category) => typeof category !== "string" || !isContentLabelCategory(category))) {
        throw new ContentLabelError(400, "categories must contain one or more supported category names.");
    }
    const categories = [...new Set(value as ContentLabelCategory[])];
    if (categories.length !== value.length) throw new ContentLabelError(400, "categories must not contain duplicates.");
    return categories;
}

export function parseContentLabelSubmission(body: any): ParsedContentLabelSubmission {
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.userID !== "string") {
        throw new ContentLabelError(400, "userID is required.");
    }
    if (body.userID.length < config.minUserIDLength || body.userID.length > 512 || body.userID.trim() !== body.userID) {
        throw new ContentLabelError(400, "userID has an invalid length or format.");
    }

    let video: ParsedContentLabelSubmission["video"];
    if (body.video !== undefined) {
        if (!body.video || typeof body.video !== "object" || Array.isArray(body.video)
            || typeof body.video.videoID !== "string" || !isBilibiliVideoID(body.video.videoID)) {
            throw new ContentLabelError(400, "video.videoID must be a valid Bilibili BV id.");
        }
        const categories = parseCategories(body.video.categories);
        if (categories.some((category) => !supportsContentLabelTarget(category, "video"))) {
            throw new ContentLabelError(400, "A category does not support video labels.");
        }
        video = { videoID: body.video.videoID, categories };
    }

    let uploader: ParsedContentLabelSubmission["uploader"];
    if (body.uploader !== undefined) {
        if (!body.uploader || typeof body.uploader !== "object" || Array.isArray(body.uploader) || !validUid(body.uploader.uid)) {
            throw new ContentLabelError(400, "uploader.uid must be a positive decimal Bilibili UID.");
        }
        const categories = parseCategories(body.uploader.categories);
        if (categories.some((category) => !supportsContentLabelTarget(category, "uploader"))) {
            throw new ContentLabelError(400, "A category does not support uploader labels.");
        }
        const rawEvidence = body.uploader.evidenceVideoIDs;
        let evidenceVideoIDs = rawEvidence === undefined ? [] : rawEvidence;
        if (!Array.isArray(evidenceVideoIDs) || evidenceVideoIDs.some((id) => typeof id !== "string" || !isBilibiliVideoID(id))) {
            throw new ContentLabelError(400, "uploader.evidenceVideoIDs must contain valid Bilibili BV ids.");
        }
        if (video && !evidenceVideoIDs.includes(video.videoID)) evidenceVideoIDs = [...evidenceVideoIDs, video.videoID];
        evidenceVideoIDs = [...new Set(evidenceVideoIDs)];
        if (evidenceVideoIDs.length === 0) throw new ContentLabelError(400, "Uploader labels require at least one evidence video.");
        if (evidenceVideoIDs.length > config.contentLabels.maxEvidenceVideosPerSubmission) {
            throw new ContentLabelError(400, `At most ${config.contentLabels.maxEvidenceVideosPerSubmission} evidence videos may be submitted at once.`);
        }
        uploader = { uid: body.uploader.uid, categories, evidenceVideoIDs };
    }

    if (!video && !uploader) throw new ContentLabelError(400, "video or uploader labels are required.");
    return { userID: body.userID as UserID, video, uploader };
}

async function verifyVideoOwner(videoID: string): Promise<string> {
    const details = await getVideoDetails(videoID);
    if (!details) throw new ContentLabelError(422, `Could not verify evidence video ${videoID}.`);
    return details.authorId;
}

export async function submitLabels(input: ParsedContentLabelSubmission, ip: IPAddress): Promise<ContentLabelRow[]> {
    if (!config.contentLabels.enabled || config.readOnly) throw new ContentLabelError(503, "Content label submissions are disabled.");

    const submissions: ContentLabelSubmission[] = [];
    const videosToVerify = new Set<string>();
    if (input.video) {
        videosToVerify.add(input.video.videoID);
        for (const category of input.video.categories) {
            submissions.push({ targetType: "video", targetID: input.video.videoID, category, evidenceVideoIDs: [input.video.videoID] });
        }
    }
    if (input.uploader) {
        input.uploader.evidenceVideoIDs.forEach((videoID) => videosToVerify.add(videoID));
        for (const category of input.uploader.categories) {
            submissions.push({ targetType: "uploader", targetID: input.uploader.uid, category, evidenceVideoIDs: input.uploader.evidenceVideoIDs });
        }
    }

    const verifiedOwners = new Map<string, string>();
    await Promise.all([...videosToVerify].map(async (videoID) => verifiedOwners.set(videoID, await verifyVideoOwner(videoID))));
    if (input.uploader) {
        const mismatchedVideo = input.uploader.evidenceVideoIDs.find((videoID) => verifiedOwners.get(videoID) !== input.uploader.uid);
        if (mismatchedVideo) throw new ContentLabelError(422, `Evidence video ${mismatchedVideo} does not belong to uploader ${input.uploader.uid}.`);
    }

    const userID = await getHashCache(input.userID);
    const hashedIP = await getHashedIP(ip);
    return submitContentLabels(submissions, userID, hashedIP, Date.now(), config.contentLabels);
}

export async function voteForContentLabel(
    targetType: ContentLabelTargetType,
    targetID: string,
    category: ContentLabelCategory,
    userID: string,
    ip: IPAddress,
    vote: -1 | 0 | 1,
): Promise<ContentLabelRow | null> {
    if (!config.contentLabels.enabled || config.readOnly) throw new ContentLabelError(503, "Content label voting is disabled.");
    if (userID.length < config.minUserIDLength || userID.length > 512 || userID.trim() !== userID) {
        throw new ContentLabelError(400, "userID has an invalid length or format.");
    }
    return voteOnContentLabel(targetType, targetID, category, await getHashCache(userID as UserID), await getHashedIP(ip), vote, Date.now(), config.contentLabels);
}

export function getContentLabelCategories(): object[] {
    return Object.entries(CONTENT_LABEL_DEFINITIONS).map(([id, definition]) => ({ id, ...definition }));
}

export { getActiveContentLabelPage, getActiveContentLabels, getContentLabelFeedSnapshot };
