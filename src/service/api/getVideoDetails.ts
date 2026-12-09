import { BilibiliPagelistDetail } from "../../types/bilibiliPagelist.model";
import { BilibiliVideoDetailView } from "../../types/bilibiliViewApi.model";
import { Logger } from "../../utils/logger";
import { QueryCacher } from "../../utils/queryCacher";
import { videoDetailCacheKey } from "../redis/redisKeys";
import { BilibiliAPI } from "./bilibiliApi";

export interface VideoPageDetail {
    cid: string;
    page: number;
    part: string;
    duration: number;
}

export interface VideoDetail {
    videoId: string;
    authorId: string;
    authorName: string;
    title: string;
    published: number;
    page: VideoPageDetail[];
}

const mapPages = (pages: BilibiliPagelistDetail[]): VideoPageDetail[] =>
    pages.map((page) => ({ cid: `${page.cid}`, page: page.page, part: page.part, duration: page.duration }));

const convertFromVideoViewAPI = (videoId: string, input: BilibiliVideoDetailView): VideoDetail => {
    return {
        videoId: videoId,
        authorId: input.owner.mid.toString(),
        authorName: input.owner.name,
        title: input.title,
        published: input.pubdate,
        page: mapPages(input.pages),
    };
};

const convertFromPagelistAPI = (videoId: string, pages: BilibiliPagelistDetail[]): VideoDetail => ({
    videoId,
    authorId: "",
    authorName: "",
    title: "",
    published: 0,
    page: mapPages(pages),
});

export async function getVideoDetails(videoId: string, ignoreCache = false): Promise<VideoDetail | null> {
    if (ignoreCache) {
        QueryCacher.clearKey(videoDetailCacheKey(videoId));
    }

    async function getVideoDetailsFromAPI(videoId: string): Promise<VideoDetail> {
        const data = await BilibiliAPI.getVideoDetailView(videoId);
        return convertFromVideoViewAPI(videoId, data);
    }

    try {
        return await QueryCacher.get(() => getVideoDetailsFromAPI(videoId), videoDetailCacheKey(videoId), -1);
    } catch (viewError) {
        const viewErrorMessage = viewError instanceof Error ? viewError.message : String(viewError);
        Logger.warn("View API failed, falling back to pagelist", { videoID: videoId, error: viewErrorMessage });
        // Pagelist omits author/title/pubdate; return directly without poisoning permanent Redis cache.
        try {
            const pages = await BilibiliAPI.getVideoPageList(videoId);
            return convertFromPagelistAPI(videoId, pages);
        } catch (pagelistError) {
            Logger.error(pagelistError, { videoID: videoId, viewError: viewErrorMessage });
            return null;
        }
    }
}
