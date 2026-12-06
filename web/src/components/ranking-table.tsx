import { EmptyState } from "@/components/data-state";
import { Skeleton } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { RankingRow, RankingSort } from "@/lib/api";
import { formatDuration, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

export function RankingTable({
  rows,
  loading = false,
  sort = "submissions",
  compact = false,
}: {
  rows?: RankingRow[];
  loading?: boolean;
  sort?: RankingSort;
  compact?: boolean;
}) {
  if (!loading && rows?.length === 0) {
    return (
      <EmptyState
        title="榜单等待第一位贡献者"
        description="安装插件，标记一个片段，就能为社区贡献一份力量。"
      />
    );
  }

  return (
    <>
      <div className="data-table-scroll">
        <Table className="min-w-[620px]">
          <TableCaption className="sr-only">
            社区贡献排行榜，节省时间来自片段使用记录。
          </TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead className="w-20 pl-6">排名</TableHead>
              <TableHead>贡献者</TableHead>
              <TableHead className="text-right">提交片段</TableHead>
              <TableHead className="text-right">节省时间</TableHead>
              <TableHead className="pr-6 text-right">跳过次数</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && !rows
              ? Array.from({ length: compact ? 5 : 8 }, (_, index) => (
                  <TableRow key={index}>
                    <TableCell className="pl-6">
                      <Skeleton className="size-7 rounded-lg" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-5 w-36" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="ml-auto h-5 w-14" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="ml-auto h-5 w-16" />
                    </TableCell>
                    <TableCell className="pr-6">
                      <Skeleton className="ml-auto h-5 w-16" />
                    </TableCell>
                  </TableRow>
                ))
              : rows?.map((row) => {
                  const name =
                    row.userName && row.userName !== row.publicUserID
                      ? row.userName
                      : `贡献者 ${row.publicUserID.slice(0, 8)}`;
                  return (
                    <TableRow key={row.publicUserID}>
                      <TableCell className="pl-6">
                        <span
                          className={cn(
                            "rank-number",
                            row.rank <= 3 && `rank-${row.rank}`,
                          )}
                        >
                          {row.rank}
                        </span>
                      </TableCell>
                      <TableCell>
                        <div className="flex min-w-40 items-center gap-3">
                          <span className="user-avatar" aria-hidden="true">
                            {[...name][0]}
                          </span>
                          <div className="min-w-0">
                            <p
                              className="max-w-44 truncate font-medium sm:max-w-64"
                              title={name}
                            >
                              {name}
                            </p>
                            {!compact && (
                              <p
                                className="mt-0.5 font-mono text-xs text-muted-foreground"
                                title={row.publicUserID}
                              >
                                {row.publicUserID.slice(0, 8)}…
                                {row.publicUserID.slice(-4)}
                              </p>
                            )}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell
                        className={cn(
                          "text-right tabular-nums",
                          sort === "submissions" &&
                            "font-semibold text-[var(--brand)]",
                        )}
                      >
                        {formatNumber(row.submissions)}
                      </TableCell>
                      <TableCell
                        className={cn(
                          "whitespace-nowrap text-right tabular-nums",
                          sort === "saved" &&
                            "font-semibold text-[var(--brand)]",
                        )}
                      >
                        {formatDuration(row.savedMs)}
                      </TableCell>
                      <TableCell
                        className={cn(
                          "pr-6 text-right tabular-nums",
                          sort === "skips" &&
                            "font-semibold text-[var(--brand)]",
                        )}
                      >
                        {formatNumber(row.skips)}
                      </TableCell>
                    </TableRow>
                  );
                })}
          </TableBody>
        </Table>
      </div>
      <p className="border-t border-border px-5 py-2 text-center text-xs text-muted-foreground sm:hidden">
        左右滑动查看完整数据
      </p>
    </>
  );
}
