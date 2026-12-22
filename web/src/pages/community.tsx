import { useMemo, useState } from "react";
import {
  BarChart3,
  Layers3,
  RefreshCw,
  Table2,
  TrendingUp,
} from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { DataError, EmptyState } from "@/components/data-state";
import { StatsGrid } from "@/components/stats-grid";
import { Skeleton } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useApi } from "@/hooks/use-api";
import { isOverview } from "@/lib/api";
import {
  categoryColors,
  categoryNames,
  compactNumber,
  formatDuration,
  formatNumber,
} from "@/lib/format";

type Metric = "submissions" | "skips" | "savedMs";

const metricLabels: Record<Metric, string> = {
  submissions: "提交片段",
  skips: "跳过次数",
  savedMs: "节省时间",
};

export function CommunityPage() {
  const result = useApi("/api/overview", isOverview);
  const [metric, setMetric] = useState<Metric>("submissions");
  const [range, setRange] = useState(14);
  const [tableView, setTableView] = useState(false);

  const data = result.data;
  const history = useMemo(() => data?.history.slice(-range) ?? [], [data, range]);
  const categories = useMemo(
    () => [...(data?.categories ?? [])].sort((a, b) => b.segments - a.segments),
    [data],
  );
  const largestCategory = useMemo(
    () => Math.max(1, ...categories.map((row) => row.segments)),
    [categories],
  );
  const hasHistory = useMemo(
    () => history.some((row) => row[metric] !== null),
    [history, metric],
  );
  const formatValue = (value: number) =>
    metric === "savedMs" ? formatDuration(value) : formatNumber(value);

  return (
    <section className="page-width page-section">
      <div className="page-header">
        <h1>社区数据</h1>
        <p>实时公开的全站累计统计、每日趋势与片段分类分布。</p>
      </div>

      <div className="section-toolbar">
        <h2>全站累计</h2>
        <Button
          size="sm"
          variant="outline"
          onClick={result.refresh}
          disabled={result.loading}
        >
          <RefreshCw
            className={`size-3.5 ${result.loading ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          刷新数据
        </Button>
      </div>

      <StatsGrid data={data} loading={result.loading} />
      {result.error && (
        <DataError
          className="mt-4"
          message={result.error}
          onRetry={result.refresh}
        />
      )}

      <div className="mt-10" aria-labelledby="trend-title">
        <div className="section-toolbar">
          <h2 id="trend-title" className="flex items-center gap-2">
            <TrendingUp
              className="size-5 text-[var(--cyan)]"
              aria-hidden="true"
            />
            每日趋势
          </h2>

          <div className="chart-controls">
            <div className="mode-tabs" role="tablist" aria-label="趋势指标">
              {(Object.entries(metricLabels) as [Metric, string][]).map(
                ([value, label]) => (
                  <button
                    key={value}
                    id={`metric-tab-${value}`}
                    type="button"
                    role="tab"
                    className="mode-tab"
                    aria-selected={metric === value}
                    aria-controls="community-trend"
                    data-active={metric === value}
                    onClick={() => setMetric(value)}
                  >
                    {label}
                  </button>
                ),
              )}
            </div>

            <select
              aria-label="统计时间范围"
              value={range}
              onChange={(event) => setRange(Number(event.target.value))}
              className="filter-select"
            >
              <option value={14}>最近 14 天</option>
              <option value={7}>最近 7 天</option>
            </select>

            <Button
              variant="outline"
              size="icon"
              aria-label={tableView ? "切换到图表视图" : "切换到表格视图"}
              aria-pressed={tableView}
              onClick={() => setTableView((value) => !value)}
            >
              {tableView ? (
                <BarChart3 className="size-4" />
              ) : (
                <Table2 className="size-4" />
              )}
            </Button>
          </div>
        </div>

        <div
          id="community-trend"
          role="tabpanel"
          aria-labelledby={`metric-tab-${metric}`}
          tabIndex={0}
          className="surface-panel"
          aria-busy={result.loading}
        >
          <div className="surface-panel__head">
            <h3 className="surface-panel__title">
              {metricLabels[metric]}趋势
            </h3>
            <span className="surface-panel__meta">
              最近 {range} 天 · 北京时间
              {metric === "savedMs" ? " · 纵轴单位为小时" : ""} · 今日持续累计
            </span>
          </div>

          <div className="surface-panel__body">
            {result.loading && !data ? (
              <Skeleton className="h-72 w-full" />
            ) : tableView ? (
              <div className="data-table-scroll">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>日期</TableHead>
                      <TableHead className="text-right">提交片段</TableHead>
                      <TableHead className="text-right">跳过次数</TableHead>
                      <TableHead className="text-right">节省时间</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {history.map((row) => (
                      <TableRow key={row.date}>
                        <TableCell>{row.date}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          {formatNumber(row.submissions)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {row.skips === null
                            ? "未采集"
                            : formatNumber(row.skips)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {row.savedMs === null
                            ? "未采集"
                            : formatDuration(row.savedMs)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : !hasHistory ? (
              <EmptyState
                title={
                  metric === "submissions"
                    ? "暂无趋势数据"
                    : "每日使用数据尚未采集"
                }
                description="可以切换查看其他统计指标，或稍后再来看看。未采集的日期不会被当作零。"
              />
            ) : (
              <div
                className="trend-chart"
                role="figure"
                aria-label={`最近${range}天${metricLabels[metric]}趋势，可切换表格查看具体数值`}
              >
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart
                    accessibilityLayer
                    data={history}
                    margin={{ top: 14, right: 16, left: 0, bottom: 4 }}
                  >
                    <defs>
                      <linearGradient
                        id="trend-fill"
                        x1="0"
                        y1="0"
                        x2="0"
                        y2="1"
                      >
                        <stop
                          offset="0%"
                          stopColor="var(--series-1)"
                          stopOpacity={0.22}
                        />
                        <stop
                          offset="100%"
                          stopColor="var(--series-1)"
                          stopOpacity={0.01}
                        />
                      </linearGradient>
                    </defs>
                    <CartesianGrid stroke="var(--chart-grid)" vertical={false} />
                    <XAxis
                      dataKey="date"
                      tickFormatter={(value) =>
                        String(value).slice(5).replace("-", "/")
                      }
                      tickLine={false}
                      axisLine={false}
                      minTickGap={24}
                      tickMargin={12}
                      tick={{ fill: "var(--chart-ink)", fontSize: 12 }}
                    />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      width={56}
                      tickMargin={10}
                      tick={{ fill: "var(--chart-ink)", fontSize: 11 }}
                      tickFormatter={(value) =>
                        metric === "savedMs"
                          ? compactNumber(Number(value) / 3600000)
                          : compactNumber(Number(value))
                      }
                    />
                    <Tooltip
                      cursor={{ stroke: "var(--chart-ink)", strokeWidth: 1 }}
                      content={({ active, payload, label }) =>
                        active &&
                        payload?.length &&
                        payload[0].value != null ? (
                          <div className="chart-tooltip">
                            <span>{String(label)}</span>
                            <strong>
                              {formatValue(Number(payload[0].value))}
                            </strong>
                            <small>{metricLabels[metric]}</small>
                          </div>
                        ) : null
                      }
                    />
                    <Area
                      type="monotone"
                      dataKey={metric}
                      name={metricLabels[metric]}
                      stroke="var(--series-1)"
                      strokeWidth={2}
                      fill="url(#trend-fill)"
                      connectNulls={false}
                      dot={false}
                      activeDot={{
                        r: 4,
                        stroke: "var(--card)",
                        strokeWidth: 2,
                      }}
                      isAnimationActive={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="surface-panel mt-6">
        <div className="surface-panel__head">
          <h2 className="surface-panel__title">
            <Layers3
              className="size-4 text-[var(--brand)]"
              aria-hidden="true"
            />
            累计片段分类
          </h2>
          <span className="surface-panel__meta">
            公开有效片段的分类分布，配色与扩展进度条一致
          </span>
        </div>

        <div className="surface-panel__body">
          {result.loading && !data ? (
            <div className="space-y-5">
              {Array.from({ length: 5 }, (_, i) => (
                <Skeleton key={i} className="h-7 w-full" />
              ))}
            </div>
          ) : categories.length === 0 ? (
            <EmptyState />
          ) : (
            <div className="category-list">
              {categories.map((item) => {
                const color =
                  categoryColors[item.category] ?? "var(--series-1)";
                const label = categoryNames[item.category] ?? item.category;
                return (
                  <div key={item.category}>
                    <div className="category-row">
                      <span className="category-label">
                        <span
                          className="category-dot"
                          style={{ backgroundColor: color }}
                          aria-hidden="true"
                        />
                        {label}
                      </span>
                      <strong>
                        {formatNumber(item.segments)} <small>个</small>
                      </strong>
                    </div>
                    <div
                      className="category-track"
                      role="img"
                      aria-label={`${label}：${formatNumber(item.segments)}个片段`}
                      title={`${label}：${formatNumber(item.segments)}个片段`}
                    >
                      <div
                        className="category-fill"
                        style={{
                          width: `${(item.segments / largestCategory) * 100}%`,
                          backgroundColor: color,
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
