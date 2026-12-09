import axios, { AxiosResponse } from "axios";
import { config } from "../../config";
import { BilibiliPagelistDetail, BilibiliPagelistResponse } from "../../types/bilibiliPagelist.model";
import { BilibiliVideoDetailView, BilibiliVideoDetailViewResponse } from "../../types/bilibiliViewApi.model";
import { Logger } from "../../utils/logger";
import { ApiQueue } from "./ApiRateQueue";

const VIEW_API_PATH = "/x/web-interface/view";
const PAGELIST_API_PATH = "/x/player/pagelist";
const REQUEST_TIMEOUT_MS = 20000;
const BILIBILI_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Referer: "https://www.bilibili.com/",
};

export type BilibiliApiRoute = "primary" | "fallback";

export interface BilibiliApiAttemptFailure {
    route: BilibiliApiRoute;
    code?: number;
    message: string;
}

export class BilibiliApiError extends Error {
    readonly videoID: string;
    readonly attempts: BilibiliApiAttemptFailure[];

    constructor(videoID: string, attempts: BilibiliApiAttemptFailure[]) {
        super(`Bilibili API failed for ${videoID}: ${attempts.map(formatAttemptFailure).join("; ")}`);
        this.name = "BilibiliApiError";
        this.videoID = videoID;
        this.attempts = attempts;
    }
}

export class BilibiliAPI {
    static apiQueue = new ApiQueue(3000, 100);

    static getVideoDetailView(videoID: string): Promise<BilibiliVideoDetailView> {
        return this.apiQueue.callApi(videoID, () =>
            callWithFallback<BilibiliVideoDetailViewResponse, BilibiliVideoDetailView>(
                videoID,
                VIEW_API_PATH,
                (body) => (body.code === 0 && body.data ? body.data : null)
            )
        );
    }

    static getVideoPageList(videoID: string): Promise<BilibiliPagelistDetail[]> {
        return this.apiQueue.callApi(`pagelist:${videoID}`, () =>
            callWithFallback<BilibiliPagelistResponse, BilibiliPagelistDetail[]>(
                videoID,
                PAGELIST_API_PATH,
                (body) => (body.code === 0 && Array.isArray(body.data) && body.data.length > 0 ? body.data : null)
            )
        );
    }
}

function formatAttemptFailure(attempt: BilibiliApiAttemptFailure): string {
    const code = attempt.code === undefined ? "" : ` code=${attempt.code}`;
    return `${attempt.route}${code} ${attempt.message}`;
}

async function callWithFallback<TResponse extends { code: number; message?: string }, TResult>(
    videoID: string,
    path: string,
    extractData: (body: TResponse) => TResult | null
): Promise<TResult> {
    let primaryError: BilibiliApiError;
    try {
        return await requestBilibiliEndpoint(config.bilibiliApiURL, path, videoID, "primary", extractData);
    } catch (error) {
        primaryError = normalizeBilibiliError(error, videoID, "primary");
    }

    const fallbackApiURL = config.bilibiliFallbackApiURL?.trim();
    if (!fallbackApiURL || normalizeBaseURL(fallbackApiURL) === normalizeBaseURL(config.bilibiliApiURL)) {
        throw primaryError;
    }

    Logger.warn(`Bilibili primary ${path} failed, trying fallback`, {
        videoID,
        primaryFailure: primaryError.message,
    });

    try {
        return await requestBilibiliEndpoint(fallbackApiURL, path, videoID, "fallback", extractData);
    } catch (error) {
        const fallbackError = normalizeBilibiliError(error, videoID, "fallback");
        throw new BilibiliApiError(videoID, [...primaryError.attempts, ...fallbackError.attempts]);
    }
}

async function requestBilibiliEndpoint<TResponse extends { code: number; message?: string }, TResult>(
    baseURL: string,
    path: string,
    videoID: string,
    route: BilibiliApiRoute,
    extractData: (body: TResponse) => TResult | null
): Promise<TResult> {
    Logger.info(`Getting video detail from ${route} ${path}: ${videoID}`);

    let result: AxiosResponse<TResponse>;
    try {
        result = await axios.get<TResponse>(buildApiURL(baseURL, path), {
            params: { bvid: videoID },
            headers: BILIBILI_HEADERS,
            timeout: REQUEST_TIMEOUT_MS,
        });
    } catch (error) {
        throw new BilibiliApiError(videoID, [{
            route,
            message: error instanceof Error ? error.message : String(error),
        }]);
    }

    const extracted = result.status === 200 ? extractData(result.data) : null;
    if (extracted !== null) {
        return extracted;
    }

    throw new BilibiliApiError(videoID, [{
        route,
        code: result.data?.code,
        message: result.data?.message || "response contained no video data",
    }]);
}

function buildApiURL(baseURL: string, path: string): string {
    return `${normalizeBaseURL(baseURL)}${path}`;
}

function normalizeBaseURL(baseURL: string): string {
    return baseURL.trim().replace(/\/+$/, "");
}

function normalizeBilibiliError(error: unknown, videoID: string, route: BilibiliApiRoute): BilibiliApiError {
    if (error instanceof BilibiliApiError) return error;
    return new BilibiliApiError(videoID, [{
        route,
        message: error instanceof Error ? error.message : String(error),
    }]);
}
