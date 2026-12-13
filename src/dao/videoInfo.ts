import { db } from "../databases/databases";
import { VideoDetail } from "../service/api/getVideoDetails";

export async function saveVideoInfo(biliVideoDetail: VideoDetail) {
    for (const page of biliVideoDetail.page) {
        await db.prepare(
            "run",
            `INSERT INTO "videoInfo" ("videoID", "cid", "channelID", "title", "part", "partTitile", "published")
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT ("videoID", "cid") DO UPDATE SET
                "channelID" = CASE WHEN "videoInfo"."channelID" = '' THEN EXCLUDED."channelID" ELSE "videoInfo"."channelID" END,
                "title" = CASE WHEN "videoInfo"."title" = '' THEN EXCLUDED."title" ELSE "videoInfo"."title" END,
                "part" = CASE WHEN "videoInfo"."part" = 0 THEN EXCLUDED."part" ELSE "videoInfo"."part" END,
                "partTitile" = CASE WHEN "videoInfo"."partTitile" = '' THEN EXCLUDED."partTitile" ELSE "videoInfo"."partTitile" END,
                "published" = CASE WHEN "videoInfo"."published" = 0 THEN EXCLUDED."published" ELSE "videoInfo"."published" END
            WHERE ("videoInfo"."channelID"='' AND EXCLUDED."channelID"<>'') OR ("videoInfo".title='' AND EXCLUDED.title<>'')
                OR ("videoInfo".part=0 AND EXCLUDED.part<>0) OR ("videoInfo"."partTitile"='' AND EXCLUDED."partTitile"<>'')
                OR ("videoInfo".published=0 AND EXCLUDED.published<>0)`,
            [
                biliVideoDetail.videoId,
                page.cid,
                biliVideoDetail?.authorId || "",
                biliVideoDetail?.title || "",
                page?.page || 0,
                page?.part || "",
                biliVideoDetail?.published || 0,
            ]
        );
    }
}
