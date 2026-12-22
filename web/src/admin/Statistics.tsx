import { useEffect, useMemo, useState } from "react";
import { ChartColumn, Check, RefreshCw, Table2 } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "./api";
import { Feedback, Loading } from "./shared";

const hour = 3600000;
const numbers = new Intl.NumberFormat("zh-CN");
const compact = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 });
function date(ms: number) {
  return new Date(ms + 8 * hour).toISOString().slice(5, 16).replace("T", " ");
}

const trafficMetrics = {
  requests: "API 请求", skips: "跳过片段查询", labels: "视频标签查询",
  views: "跳过上报", submissions: "片段提交请求", votes: "投票请求",
};
const communityMetrics = {
  newSegments: "新增片段", newUsers: "新增用户", activeUsers: "活跃用户",
  voteActions: "发起投票", totalSegments: "总片段", totalUsers: "总用户",
};
type Traffic = { hour: number; firstMs: number } & Record<keyof typeof trafficMetrics, number>;
type Activity = { hour: number; newSegments: number; newUsers: number; activeUsers: number; voteActions: number };
type Report = {
  start: number; hours: number; generatedAt: number; traffic: Traffic[];
  community?: { hourly: Activity[]; totalSegments: number; totalUsers: number; activeUsers: number; voteRecords: number };
};
type Row = { hour: number; [key: string]: number | undefined };

function Trend({ rows, metric, label }: { rows: Row[]; metric: string; label: string }) {
  const long = rows.length > 24;
  const line = long || metric === "totalUsers" || metric === "totalSegments";
  const Chart = line ? LineChart : BarChart;
  const { observed, peak, tickValues } = useMemo(() => {
    const obs = rows.filter(row => row[metric] != null);
    let maxVal = -Infinity;
    for (const row of obs) {
      const val = row[metric]!;
      if (val > maxVal) maxVal = val;
    }
    const ticks = rows
      .filter((row, i) => long ? (row.hour + 8 * hour) % (24 * hour) === 0 : i % 3 === 0)
      .map(row => row.hour);
    return { observed: obs, peak: maxVal, tickValues: ticks };
  }, [rows, metric, long]);
  const fill = "var(--color-series)";
  return <figure className="min-w-0">
    <figcaption className="mb-3 flex flex-wrap items-center justify-between gap-1 text-sm">
      <span className="font-medium">{label} · 每小时</span>
      <span className="text-xs text-muted-foreground">{observed.length ? `最高 ${numbers.format(peak)}` : "暂无采集数据"}</span>
    </figcaption>
    <div className="h-52 w-full min-w-0 sm:h-60" role="img" aria-label={`${label}的每小时趋势，可切换到明细表查看数值`}>
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <Chart data={rows} margin={{ top: 8, right: 18, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--color-border)" strokeDasharray="3 4" />
          <XAxis dataKey="hour" axisLine={false} tickLine={false} tickMargin={9} minTickGap={14}
            ticks={tickValues} tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }}
            tickFormatter={ms => long ? date(ms).slice(0, 5) : date(ms).slice(6)} />
          <YAxis axisLine={false} tickLine={false} allowDecimals={false} width={52} tickCount={5}
            domain={[0, peak > 0 ? "auto" : 1]} tickFormatter={v => compact.format(v)} tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} />
          <Tooltip isAnimationActive={false} filterNull={false} cursor={line ? { stroke: "var(--color-muted-foreground)", strokeDasharray: "3 3" } : { fill: "var(--color-muted)" }}
            content={({ active, label: ms, payload }) => {
              if (!active || ms == null) return null;
              const value = payload?.[0]?.value;
              return <div className="rounded-lg border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
                <div className="text-muted-foreground">{date(Number(ms))}</div>
                <div className="mt-1 flex gap-3">{label}<strong>{typeof value === "number" ? numbers.format(value) : "未采集"}</strong></div>
              </div>;
            }} />
          {line ? <Line type="linear" dataKey={metric} stroke={fill} strokeWidth={2} isAnimationActive={false}
            dot={observed.length < 2 ? { r: 4, fill } : false} activeDot={{ r: 4, stroke: "var(--color-card)", strokeWidth: 2 }} /> :
            <Bar dataKey={metric} fill={fill} radius={[4, 4, 0, 0]} maxBarSize={32} isAnimationActive={false} />}
        </Chart>
      </ResponsiveContainer>
    </div>
  </figure>;
}

function Panel({ title, note, labels, rows, totals, initial }: {
  title: string; note: string; labels: Record<string, string>; rows: Row[]; totals?: Record<string, number>; initial: string;
}) {
  const [metric, setMetric] = useState(initial);
  const [table, setTable] = useState(false);
  const fields = useMemo(() => Object.entries(labels), [labels]);
  const reversedRows = useMemo(() => [...rows].reverse(), [rows]);
  const summary = useMemo(() => {
    const out: Record<string, { total: number; present: boolean }> = {};
    for (const [key] of fields) {
      let sum = 0;
      let present = false;
      for (const row of rows) {
        if (row[key] != null) {
          present = true;
          sum += row[key]!;
        }
      }
      out[key] = { total: totals?.[key] ?? sum, present };
    }
    return out;
  }, [fields, rows, totals]);
  return <Card className="min-w-0 space-y-5 p-4 sm:p-5">
    <div className="flex items-center justify-between gap-2">
      <CardTitle className="text-base">{title}</CardTitle>
      <Button size="sm" variant="outline" onClick={() => setTable(!table)}>
        {table ? <><ChartColumn />查看图表</> : <><Table2 />小时明细</>}
      </Button>
    </div>
    {table ? <div className="[&_[data-slot=table-container]]:max-h-[430px]">
      <Table className="whitespace-nowrap text-right text-xs tabular-nums [&_td]:px-3 [&_td]:py-2 [&_th]:px-3">
        <TableHeader className="sticky top-0 z-10 bg-muted"><TableRow>
          <TableHead className="sticky left-0 bg-muted">北京时间</TableHead>
          {fields.map(([key, name]) => <TableHead key={key} className="text-right">{name}</TableHead>)}
        </TableRow></TableHeader>
        <TableBody>{reversedRows.map(row => <TableRow key={row.hour}>
          <TableCell className="sticky left-0 bg-card text-left">{date(row.hour)}</TableCell>
          {fields.map(([key]) => <TableCell key={key}>{row[key] == null ? "未采集" : numbers.format(row[key])}</TableCell>)}
        </TableRow>)}</TableBody>
      </Table>
    </div> : <>
      <div role="group" aria-label={`${title}趋势指标`} className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        {fields.map(([key, name]) => {
          const item = summary[key];
          return <button type="button" key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}
            className="min-w-0 space-y-1 rounded-xl border p-3 text-left transition-colors hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-series aria-pressed:bg-series/8">
            <span className="flex items-center justify-between gap-1 text-xs text-muted-foreground">{name}{metric === key && <Check className="size-3.5 shrink-0" />}</span>
            <span className="block text-lg font-semibold tracking-tight tabular-nums wrap-anywhere sm:text-xl">{item?.present ? numbers.format(item.total) : "—"}</span>
          </button>;
        })}
      </div>
      <Trend rows={rows} metric={metric} label={labels[metric]} />
    </>}
    <CardDescription className="border-t pt-3 text-xs leading-5">{note}</CardDescription>
  </Card>;
}

function Panels({ data }: { data: Report }) {
  const c = data.community;
  const { rows, community, first, incomplete } = useMemo(() => {
    const counts = new Map(data.traffic.map(t => [t.hour, t]));
    const nextRows = Array.from({ length: data.hours }, (_, index) => {
      const ms = data.start + index * hour;
      return counts.get(ms) ?? { hour: ms };
    });
    let segments = c?.totalSegments ?? 0, users = c?.totalUsers ?? 0;
    const nextCommunity = c && [...c.hourly].reverse().map(row => {
      const point = { ...row, totalSegments: segments, totalUsers: users,
        voteActions: counts.has(row.hour) || row.voteActions > 0 ? row.voteActions : undefined };
      segments -= row.newSegments;
      users -= row.newUsers;
      return point;
    }).reverse();
    const firstMs = data.traffic[0]?.firstMs;
    const isIncomplete = data.traffic.length < data.hours || firstMs > data.start;
    return { rows: nextRows, community: nextCommunity, first: firstMs, incomplete: isIncomplete };
  }, [data, c]);
  const communityTotals = useMemo(
    () => c ? { activeUsers: c.activeUsers, totalSegments: c.totalSegments, totalUsers: c.totalUsers } : undefined,
    [c],
  );
  return <>
    {c && community && <Panel title="社区贡献" labels={communityMetrics} initial="newSegments" rows={community}
      totals={communityTotals}
      note={`用户按首次投稿统计。活跃用户按投稿或投票去重，时段总数跨小时去重。发起投票统计已写入的操作，含改票和撤票。当前共保留 ${numbers.format(c.voteRecords)} 条投票记录。${incomplete ? "未采集投票的时段，活跃用户仅含已知贡献者。" : ""}`} />}
    <Panel title="本节点请求" labels={trafficMetrics} initial="skips" rows={rows}
      note={`仅统计到达本节点的 API 请求，含缓存命中和失败请求，不含管理端、静态资源和预检。已采集 ${data.traffic.length} / ${data.hours} 个小时段。${incomplete && first ? `最早记录于 ${date(first)}，未采集时段不计入合计。` : ""}`} />
  </>;
}

export default function Statistics({ mirror }: { mirror: boolean }) {
  const [period, setPeriod] = useState("24h");
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<Report>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError("");
    api<Report>(`statistics?range=${period}`, undefined, controller.signal).then(next => {
      if (!controller.signal.aborted) setData(next);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "统计数据加载失败");
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [period, revision]);
  const switching = data && data.hours !== (period === "24h" ? 24 : 168);
  return <div className="grid min-w-0 gap-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Tabs value={period} onValueChange={setPeriod}><TabsList aria-label="统计范围">
        <TabsTrigger value="24h">最近 24 小时</TabsTrigger><TabsTrigger value="7d">最近 7 天</TabsTrigger>
      </TabsList></Tabs>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => setRevision(n => n + 1)}><RefreshCw className={busy ? "animate-spin" : ""} />刷新</Button>
    </div>
    {error && <Feedback kind="error">{error}</Feedback>}
    {busy && (!data || switching) && <Loading>正在读取统计数据…</Loading>}
    {data && <div hidden={switching} className="min-w-0 space-y-4">
      <div className="text-xs leading-5 text-muted-foreground">北京时间 {date(data.start)} 至 {date(data.generatedAt)} · 含当前小时{mirror ? " · 仅本镜像站" : " · 社区统计最多延迟 1 分钟"}</div>
      <Panels data={data} />
    </div>}
  </div>;
}
