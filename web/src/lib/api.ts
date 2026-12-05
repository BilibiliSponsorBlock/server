export interface Overview {
  apiVersion: number;
  generatedAt: string;
  totals: { contributors: number; segments: number; videos: number; skips: number; savedMs: number };
  collection: { enabled: boolean; startedAt: string | null };
  history: { date: string; submissions: number; skips: number | null; savedMs: number | null }[];
  categories: { category: string; segments: number }[];
}
export type RankingSort = "submissions" | "saved" | "skips";
export interface RankingRow { rank: number; publicUserID: string; userName: string; submissions: number; skips: number; savedMs: number }
export interface Leaderboard {
  apiVersion: number;
  generatedAt: string;
  sort: RankingSort;
  rows: RankingRow[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
export function isOverview(value: unknown): value is Overview {
  return record(value) && typeof value.generatedAt === "string" && record(value.totals)
    && ["contributors", "segments", "videos", "skips", "savedMs"].every(key => count((value.totals as Record<string, unknown>)[key]))
    && record(value.collection) && typeof value.collection.enabled === "boolean"
    && Array.isArray(value.history) && value.history.every(row => record(row) && typeof row.date === "string" && count(row.submissions) && (row.skips === null || count(row.skips)) && (row.savedMs === null || count(row.savedMs)))
    && Array.isArray(value.categories) && value.categories.every(row => record(row) && typeof row.category === "string" && count(row.segments));
}
export function isLeaderboard(value: unknown): value is Leaderboard {
  return record(value) && typeof value.generatedAt === "string" && record(value.pagination)
    && ["page", "limit", "total", "totalPages"].every(key => count((value.pagination as Record<string, unknown>)[key]))
    && Array.isArray(value.rows) && value.rows.every(row => record(row) && typeof row.publicUserID === "string" && typeof row.userName === "string" && ["rank", "submissions", "skips", "savedMs"].every(key => count(row[key])));
}
export const GITHUB_ORG = "https://github.com/BilibiliSponsorBlock/";
export const GITHUB_PLUGIN = "https://github.com/BilibiliSponsorBlock/plugin";
export const RELEASE_URL = `${GITHUB_PLUGIN}/releases/latest`;
