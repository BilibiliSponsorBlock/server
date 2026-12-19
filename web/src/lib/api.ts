export interface Overview {
  apiVersion: number;
  generatedAt: string;
  totals: { contributors: number; segments: number; videos: number; skips: number; savedMs: number };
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
    && Array.isArray(value.history) && value.history.every(row => record(row) && typeof row.date === "string" && count(row.submissions) && (row.skips === null || count(row.skips)) && (row.savedMs === null || count(row.savedMs)))
    && Array.isArray(value.categories) && value.categories.every(row => record(row) && typeof row.category === "string" && count(row.segments));
}
export function isLeaderboard(value: unknown): value is Leaderboard {
  return record(value) && typeof value.generatedAt === "string" && record(value.pagination)
    && ["page", "limit", "total", "totalPages"].every(key => count((value.pagination as Record<string, unknown>)[key]))
    && Array.isArray(value.rows) && value.rows.every(row => record(row) && typeof row.publicUserID === "string" && typeof row.userName === "string" && ["rank", "submissions", "skips", "savedMs"].every(key => count(row[key])));
}
export interface MirrorList {
  updatedAt: string;
  mirrors: { id: string; type?: "primary" | "mirror"; name: string; url: string; lastSeen: string; version?: string | null; commit?: string | null }[];
}

function isMirrorOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export function isMirrorList(value: unknown): value is MirrorList {
  return record(value) && typeof value.updatedAt === "string" &&
    Array.isArray(value.mirrors) && value.mirrors.every(node =>
      record(node) && typeof node.id === "string" && typeof node.name === "string" &&
      (node.type === undefined || node.type === "primary" || node.type === "mirror") &&
      (node.version == null || typeof node.version === "string") &&
      (node.commit == null || typeof node.commit === "string") &&
      isMirrorOrigin(node.url) && typeof node.lastSeen === "string",
    );
}

export const GITHUB_ORG = "https://github.com/BilibiliSponsorBlock/";
export const GITHUB_PLUGIN = "https://github.com/BilibiliSponsorBlock/plugin";
export const RELEASE_URL = `${GITHUB_PLUGIN}/releases/latest`;
export const CHROME_STORE_URL =
  "https://chromewebstore.google.com/detail/%E6%88%91%E5%B0%86%E5%A6%82%E9%97%AA%E7%94%B5%E8%88%AC%E7%A9%BA%E9%99%8D/bpheenkkpfbnibpaigfbpgpdgegicnlk";
export const EDGE_STORE_URL =
  "https://microsoftedge.microsoft.com/addons/detail/%E5%B0%8F%E7%94%B5%E8%A7%86%E7%A9%BA%E9%99%8D%E5%8A%A9%E6%89%8B/cijfppphclkccmodoeibogbfdmheojae";
export const FIREFOX_STORE_URL =
  "https://addons.mozilla.org/zh-TW/firefox/addon/biliflashdrop/";
export const NKBE_URL = "https://nkbe.top";
