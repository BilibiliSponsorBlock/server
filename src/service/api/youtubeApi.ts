import axios from "axios";
import { config } from "../../config";
import { VideoDuration } from "../../types/segments.model";
import { ISODurationRegex, parseISODurationToVideoDuration } from "../../utils/durationUtil";
import { Logger } from "../../utils/logger";

export class YouTubeAPI {
    static ytbTimeRegex = new RegExp(`"duration: ?(${ISODurationRegex.source}|no result)"`);

    /**
     * use YouTube Data API to get video information via shield.io
     */
    static getYoutubeVideoDuration(ytbID: string): Promise<VideoDuration | null> {
        // the video ID is assumed to be checked and clean
        Logger.info(`Retrieving YTB video duration ${ytbID} using Data API`);
        return axios
            .get(
                `https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fwww.googleapis.com%2Fyoutube%2Fv3%2Fvideos%3Fid%3D${ytbID}%26part%3DcontentDetails%26key%3D${config.youtubeDataApiKey}&query=%24.items%5B%3A1%5D.contentDetails.duration&label=duration`,
                { timeout: 10000 }
            )
            .then((res) => {
                const match = res.data.match(this.ytbTimeRegex);
                if (!match || match[1] === "no result") {
                    return null;
                }
                return parseISODurationToVideoDuration(match[1]);
            })
            .catch((e): null => {
                Logger.error(`Error when trying to retrieve YTB video duration ${ytbID}`);
                Logger.error(e.message);
                return null;
            });
    }
}

export const getMaxResThumbnail = (videoID: string): string =>
    `https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=${videoID}&redirectUrl=https://i.ytimg.com/vi/${videoID}/maxresdefault.jpg`;
