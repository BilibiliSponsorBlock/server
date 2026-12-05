import { useState } from "react";
import { ArrowLeft, BarChart3, CalendarDays, Layers3, RefreshCw, Table2, TrendingUp } from "lucide-react";
import { Link } from "react-router-dom";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/badge";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DataError, EmptyState } from "@/components/data-state";
import { StatsGrid } from "@/components/stats-grid";
import { isOverview } from "@/lib/api";
import { categoryNames, compactNumber, formatDuration, formatNumber, formatUpdated } from "@/lib/format";
import { useApi } from "@/hooks/use-api";

type Metric = "submissions" | "skips" | "savedMs";
const metricLabels: Record<Metric, string> = { submissions: "提交片段", skips: "跳过次数", savedMs: "节省时间" };
export function CommunityPage() {
  const result = useApi("/api/overview", isOverview);
  const [metric, setMetric] = useState<Metric>("submissions");
  const [range, setRange] = useState(14);
  const [table, setTable] = useState(false);
  const data = result.data;
  const history = data?.history.slice(-range) ?? [];
  const categories = [...(data?.categories ?? [])].sort((a, b) => b.segments - a.segments);
  const largestCategory = Math.max(1, ...categories.map(row => row.segments));
  const hasHistory = history.some(row => row[metric] !== null);
  const formatValue = (value: number) => metric === "savedMs" ? formatDuration(value) : formatNumber(value);
  return <section className="page-width page-content">
    <div className="page-topline"><div><span className="section-kicker">EVERY SECOND COUNTS</span><h1 className="page-title">社区数据</h1><p className="page-subtitle">每一段被跳过的广告，都变成了更多自由的时间。</p></div><Button asChild variant="ghost"><Link to="/"><ArrowLeft />返回首页</Link></Button></div>
    <div className="section-toolbar"><h2 className="font-medium">全站累计</h2><Button size="sm" variant="ghost" onClick={result.refresh} disabled={result.loading}><RefreshCw className={result.loading ? "animate-spin" : ""} />刷新数据</Button></div>
    <StatsGrid data={data} loading={result.loading} />
    {result.error && <DataError className="mt-4" message={result.error} onRetry={result.refresh} />}
    <section className="trend-section" aria-labelledby="trend-title">
      <div className="section-toolbar flex-wrap gap-4"><h2 id="trend-title" className="flex items-center gap-2 text-xl font-semibold"><TrendingUp size={20} />社区的每一天</h2><div className="chart-filters"><Tabs value={metric} onValueChange={value => setMetric(value as Metric)}><TabsList aria-label="趋势指标">{Object.entries(metricLabels).map(([value, label]) => <TabsTrigger key={value} value={value} id={`metric-tab-${value}`} aria-controls="community-trend">{label}</TabsTrigger>)}</TabsList></Tabs><select aria-label="统计时间范围" value={range} onChange={event => setRange(Number(event.target.value))} className="filter-select"><option value={14}>最近 14 天</option><option value={7}>最近 7 天</option></select><Button variant="outline" size="icon" aria-label={table ? "切换到图表视图" : "切换到表格视图"} aria-pressed={table} onClick={() => setTable(value => !value)}>{table ? <BarChart3 /> : <Table2 />}</Button></div></div>
      <Card id="community-trend" role="tabpanel" aria-labelledby={`metric-tab-${metric}`} tabIndex={0} className="trend-card" aria-busy={result.loading}><CardHeader><CardTitle>{metricLabels[metric]}趋势</CardTitle><CardDescription>最近 {range} 天 · 按北京时间统计{metric === "savedMs" ? " · 时间轴单位为小时" : ""} · 今日数据持续累计</CardDescription></CardHeader><CardContent>
        {result.loading && !data ? <Skeleton className="h-72 w-full" /> : table ? <div className="data-table-scroll"><Table><TableHeader><TableRow><TableHead>日期</TableHead><TableHead className="text-right">提交片段</TableHead><TableHead className="text-right">跳过次数</TableHead><TableHead className="text-right">节省时间</TableHead></TableRow></TableHeader><TableBody>{history.map(row => <TableRow key={row.date}><TableCell>{row.date}</TableCell><TableCell className="text-right tabular-nums">{formatNumber(row.submissions)}</TableCell><TableCell className="text-right tabular-nums">{row.skips === null ? "未采集" : formatNumber(row.skips)}</TableCell><TableCell className="text-right tabular-nums">{row.savedMs === null ? "未采集" : formatDuration(row.savedMs)}</TableCell></TableRow>)}</TableBody></Table></div> : !hasHistory ? <EmptyState title={metric === "submissions" ? "暂无趋势数据" : "每日使用数据尚未采集"} description="你可以查看其他统计指标，或稍后再来看看。未采集的日期不会被当作零。" /> : <div className="trend-chart" role="figure" aria-label={`最近${range}天${metricLabels[metric]}趋势，可切换表格查看具体数值`}><ResponsiveContainer width="100%" height="100%"><AreaChart accessibilityLayer data={history} margin={{ top: 16, right: 16, left: 0, bottom: 4 }}><defs><linearGradient id="trend-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="var(--series-1)" stopOpacity={0.18} /><stop offset="100%" stopColor="var(--series-1)" stopOpacity={0.01} /></linearGradient></defs><CartesianGrid stroke="var(--chart-grid)" vertical={false} /><XAxis dataKey="date" tickFormatter={value => String(value).slice(5).replace("-", "/")} tickLine={false} axisLine={false} minTickGap={24} tickMargin={12} tick={{ fill: "var(--chart-ink)", fontSize: 12 }} /><YAxis tickLine={false} axisLine={false} width={56} tickMargin={10} tick={{ fill: "var(--chart-ink)", fontSize: 11 }} tickFormatter={value => metric === "savedMs" ? compactNumber(Number(value) / 3600000) : compactNumber(Number(value))} /><Tooltip cursor={{ stroke: "var(--chart-ink)", strokeWidth: 1 }} content={({ active, payload, label }) => active && payload?.length && payload[0].value != null ? <div className="chart-tooltip"><span>{String(label)}</span><strong>{formatValue(Number(payload[0].value))}</strong><small>{metricLabels[metric]}</small></div> : null} /><Area type="monotone" dataKey={metric} name={metricLabels[metric]} stroke="var(--series-1)" strokeWidth={2} fill="url(#trend-fill)" connectNulls={false} dot={false} activeDot={{ r: 4, stroke: "var(--card)", strokeWidth: 2 }} isAnimationActive={false} /></AreaChart></ResponsiveContainer></div>}
      </CardContent></Card>
    </section>
    <div className="community-grid">
      <Card><CardHeader><CardTitle className="flex items-center gap-2"><Layers3 size={18} />累计片段分类</CardTitle><CardDescription>公开有效片段的分类分布，与上方每日统计独立。</CardDescription></CardHeader><CardContent>{result.loading && !data ? <div className="space-y-5">{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-8 w-full" />)}</div> : categories.length === 0 ? <EmptyState /> : <div className="category-list">{categories.map(item => <div className="category-entry" key={item.category}><div className="category-row"><span>{categoryNames[item.category] ?? item.category}</span><strong>{formatNumber(item.segments)} <small>个</small></strong></div><div className="category-track" role="img" aria-label={`${categoryNames[item.category] ?? item.category}：${formatNumber(item.segments)}个片段`} title={`${categoryNames[item.category] ?? item.category}：${formatNumber(item.segments)}个片段`}><div className="category-fill" style={{ width: `${item.segments / largestCategory * 100}%` }} /></div></div>)}</div>}</CardContent></Card>
      <Card className="collection-note"><CardHeader><CardTitle className="flex items-center gap-2"><CalendarDays size={18} />关于这些数字</CardTitle></CardHeader><CardContent><div className="method-item"><span>01</span><div><h3>来自社区的真实贡献</h3><p>累计统计基于当前公开有效的片段。跳过次数由插件上报，不代表 B 站播放量或独立用户数。</p></div></div><div className="method-item"><span>02</span><div><h3>时间不会被凭空补齐</h3><p>{data?.collection.enabled ? `每日使用记录从 ${data.collection.startedAt?.slice(0, 10) ?? "采集开始"} 起采集，未覆盖的日期显示为空。` : "每日使用统计尚未开启。累计数据和投稿趋势仍然可以正常查看。"}</p></div></div><div className="method-item"><span>03</span><div><h3>每一份贡献都会被珍惜</h3><p>数据定期更新，隐藏或无效片段不会进入公开榜单。累计记录与每日采集的统计范围可能不同。</p></div></div>{data && <p className="updated-note">数据更新于 {formatUpdated(data.generatedAt)}（北京时间）</p>}</CardContent></Card>
    </div>
  </section>;
}
