import { ArrowLeft, ChevronLeft, ChevronRight, Trophy } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DataError } from "@/components/data-state";
import { RankingTable } from "@/components/ranking-table";
import { isLeaderboard, type RankingSort } from "@/lib/api";
import { formatNumber, formatUpdated } from "@/lib/format";
import { useApi } from "@/hooks/use-api";

export function RankPage() {
  const [params, setParams] = useSearchParams();
  const selectedSort = params.get("sort");
  const sort: RankingSort = selectedSort === "saved" || selectedSort === "skips" ? selectedSort : "submissions";
  const selectedPage = Number(params.get("page") ?? 1);
  const page = Number.isInteger(selectedPage) && selectedPage >= 1 && selectedPage <= 10000 ? selectedPage : 1;
  const result = useApi(`/api/leaderboard?sort=${sort}&page=${page}&limit=20`, isLeaderboard);
  const totalPages = Math.max(1, result.data?.pagination.totalPages ?? 1);
  function changeSort(value: string) { setParams({ sort: value, page: "1" }); }
  function changePage(value: number) { setParams({ sort, page: String(value) }); }
  return <section className="page-width page-content">
    <div className="page-topline"><div><span className="section-kicker">SMALL ACTIONS, BIG IMPACT</span><h1 className="page-title">贡献排行榜</h1><p className="page-subtitle">每一份标记，都在为更多人省下时间。</p></div><Button asChild variant="ghost"><Link to="/"><ArrowLeft />返回首页</Link></Button></div>
    <Card><Tabs value={sort} onValueChange={changeSort}>
      <CardHeader className="gap-5"><div className="flex flex-wrap items-center justify-between gap-2"><CardTitle className="flex items-center gap-2"><Trophy size={18} />社区贡献者</CardTitle><span className="text-xs text-muted-foreground">按公开有效片段统计 · 约 5 分钟更新</span></div><TabsList aria-label="排行榜排序"><TabsTrigger value="submissions">提交片段</TabsTrigger><TabsTrigger value="saved">节省时间</TabsTrigger><TabsTrigger value="skips">跳过次数</TabsTrigger></TabsList></CardHeader>
      <TabsContent value={sort} className="mt-0"><CardContent className="p-0"><RankingTable rows={result.data?.rows} loading={result.loading} sort={sort} />{result.error && <DataError className="m-5" message={result.error} onRetry={result.refresh} />}<div className="pagination"><span>共 {result.data ? formatNumber(result.data.pagination.total) : "—"} 位贡献者</span><div className="flex items-center gap-2"><Button variant="outline" size="icon" disabled={page <= 1 || result.loading} onClick={() => changePage(page - 1)} aria-label="上一页"><ChevronLeft /></Button><span className="min-w-16 text-center text-sm">{page} / {result.data ? totalPages : "—"}</span><Button variant="outline" size="icon" disabled={!result.data || page >= totalPages || result.loading} onClick={() => changePage(page + 1)} aria-label="下一页"><ChevronRight /></Button></div></div></CardContent></TabsContent>
    </Tabs></Card>
    <div className="ranking-note"><p>榜单展示贡献，而非评价。感谢每一位愿意花时间，让下一位观众看得更轻松的人。</p>{result.data && <span>更新于 {formatUpdated(result.data.generatedAt)}（北京时间）</span>}</div>
  </section>;
}
