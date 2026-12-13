import { findSegmentsForSearch } from "../../dao/segmentRepository";
import { ActionType, Category, DBSegment, Service, SortableFields, VideoID } from "../../types/segments.model";

export interface SegmentSearchSpec {
    videoID: VideoID;
    service: Service;
    categories: Category[];
    actionTypes: ActionType[];
    page: number;
    limit: number;
    sortBy: SortableFields;
    sortDir: string;
    minVotes: number;
    maxVotes: number;
    minViews: number;
    maxViews: number;
    locked: boolean;
    hidden: boolean;
    ignored: boolean;
}

export interface SegmentSearchResult {
    segmentCount: number;
    page: number;
    segments: DBSegment[];
}

export const searchSegments = findSegmentsForSearch;
