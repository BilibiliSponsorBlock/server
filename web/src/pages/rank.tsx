import { ChevronLeft, ChevronRight, Trophy } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { DataError } from "@/components/data-state";
import { RankingTable } from "@/components/ranking-table";
import { Button } from "@/components/ui/button";
import { useApi } from "@/hooks/use-api";
import { isLeaderboard, type RankingSort } from "@/lib/api";
import { categoryColors, categoryNames, formatNumber, formatUpdated } from "@/lib/format";

const sortOptions: { value: RankingSort; label: string }[] = [
  { value: "submissions", label: "提交片段" },
  { value: "saved", label: "节省时间" },
  { value: "skips", label: "跳过次数" },
];

const rankCategories = Object.keys(categoryNames);

export function RankPage() {
  const [params, setParams] = useSearchParams();
  const selectedSort = params.get("sort");
  const sort: RankingSort =
    selectedSort === "saved" || selectedSort === "skips"
      ? selectedSort
      : "submissions";

  const selectedCategory = params.get("category");
  const category =
    selectedCategory && rankCategories.includes(selectedCategory)
      ? selectedCategory
      : null;

  const selectedPage = Number(params.get("page") ?? 1);
  const page =
    Number.isInteger(selectedPage) &&
    selectedPage >= 1 &&
    selectedPage <= 10000
      ? selectedPage
      : 1;

  const result = useApi(
    `/api/leaderboard?sort=${sort}&page=${page}&limit=20${
      category ? `&category=${encodeURIComponent(category)}` : ""
    }`,
    isLeaderboard,
  );
  const totalPages = Math.max(1, result.data?.pagination.totalPages ?? 1);

  function update(next: { sort?: RankingSort; page?: number; category?: string | null }) {
    const nextCategory = next.category === undefined ? category : next.category;
    setParams({
      sort: next.sort ?? sort,
      page: String(next.page ?? 1),
      ...(nextCategory ? { category: nextCategory } : {}),
    });
  }

  function changeSort(value: RankingSort) {
    update({ sort: value });
  }

  function changePage(value: number) {
    update({ page: value });
  }

  function changeCategory(value: string | null) {
    update({ category: value });
  }

  return (
    <section className="page-width page-section">
      <div className="page-header">
        <h1>贡献排行榜</h1>
        <p>每一份公开标记，都在为下一位观众省下时间。</p>
      </div>

      <div className="surface-panel">
        <div className="surface-panel__head">
          <div>
            <h2 className="surface-panel__title">
              <Trophy className="size-4 text-[var(--brand)]" aria-hidden="true" />
              社区贡献者
            </h2>
            <p className="surface-panel__meta mt-1">
              {category ? `${categoryNames[category]} · ` : ""}
              按公开有效片段统计 · 约 5 分钟更新
            </p>
          </div>

          <div className="mode-tabs" role="tablist" aria-label="排行榜排序">
            {sortOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                role="tab"
                className="mode-tab"
                aria-selected={sort === option.value}
                data-active={sort === option.value}
                onClick={() => changeSort(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="category-chips" role="group" aria-label="按类别筛选">
          <button
            type="button"
            className="category-chip"
            aria-pressed={category === null}
            data-active={category === null}
            onClick={() => changeCategory(null)}
          >
            全部类别
          </button>
          {rankCategories.map((value) => (
            <button
              key={value}
              type="button"
              className="category-chip"
              aria-pressed={category === value}
              data-active={category === value}
              onClick={() => changeCategory(value)}
            >
              <span
                className="category-chip__dot"
                style={{ background: categoryColors[value] }}
                aria-hidden="true"
              />
              {categoryNames[value]}
            </button>
          ))}
        </div>

        <div>
          <RankingTable
            rows={result.data?.rows}
            loading={result.loading}
            sort={sort}
          />

          {result.error && (
            <DataError
              className="m-5"
              message={result.error}
              onRetry={result.refresh}
            />
          )}

          <div className="pagination-bar">
            <span>
              共{" "}
              {result.data ? formatNumber(result.data.pagination.total) : "—"}{" "}
              位贡献者
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="icon"
                disabled={page <= 1 || result.loading}
                onClick={() => changePage(page - 1)}
                aria-label="上一页"
              >
                <ChevronLeft className="size-4" />
              </Button>
              <span className="min-w-16 text-center text-sm tabular-nums">
                {page} / {result.data ? totalPages : "—"}
              </span>
              <Button
                variant="outline"
                size="icon"
                disabled={!result.data || page >= totalPages || result.loading}
                onClick={() => changePage(page + 1)}
                aria-label="下一页"
              >
                <ChevronRight className="size-4" />
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div className="ranking-note">
        <p>榜单用于记录贡献，感谢每一位让观看体验变得更好的社区成员。</p>
        {result.data && (
          <span>更新于 {formatUpdated(result.data.generatedAt)}（北京时间）</span>
        )}
      </div>
    </section>
  );
}
