import { ArrowRight, Chrome, Compass, Download, Flame, Github, Sparkles, Zap, ShieldCheck, Users } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataError } from "@/components/data-state";
import { RankingTable } from "@/components/ranking-table";
import { StatsGrid } from "@/components/stats-grid";
import { GITHUB_ORG, GITHUB_PLUGIN, RELEASE_URL, isOverview, isLeaderboard } from "@/lib/api";
import { formatNumber } from "@/lib/format";
import { useApi } from "@/hooks/use-api";

const browsers = [
  { name: "Chrome", icon: Chrome, archive: "ChromeExtension.zip", className: "browser-chrome" },
  { name: "Edge", icon: Compass, archive: "EdgeExtension.zip", className: "browser-edge" },
  { name: "Firefox", icon: Flame, archive: "FirefoxExtension.zip", className: "browser-firefox" },
];
export function HomePage() {
  const overview = useApi("/api/overview", isOverview);
  const leaderboard = useApi("/api/leaderboard?sort=submissions&limit=5&page=1", isLeaderboard);
  return <>
    <section className="hero page-width">
      <div className="hero-orb orb-blue" /><div className="hero-orb orb-pink" />
      <div className="eyebrow"><Sparkles size={14} /> SponsorBlock for Bilibili</div>
      <h1>跳过<span className="gradient-text">恰饭广告</span>，<br />把时间还给自己。</h1>
      <p className="hero-copy">小电视空降助手，帮你精准空降到广告之后。<br className="hidden sm:block" />社区一起标记，自动跳过广告、片头片尾和互动提醒，让精彩继续。</p>
      <div className="browser-actions">{browsers.map(({ name, icon: Icon, archive, className }) => <Button asChild size="lg" variant="outline" className={`browser-button ${className}`} key={name}><a href={`${RELEASE_URL}/download/${archive}`} target="_blank" rel="noreferrer"><Icon />{name} 下载<Download className="download-icon" /></a></Button>)}</div>
      <p className="install-note">从 GitHub 获取扩展包 · <a href={`${GITHUB_PLUGIN}#readme`} target="_blank" rel="noreferrer">查看安装指南 <ArrowRight size={12} /></a></p>
      <div className="hero-promises"><span><ShieldCheck />自由开源</span><span><Users />社区共建</span><span><Zap />即装即用</span></div>
    </section>
    <section className="page-width" aria-label="全站累计数据">
      <StatsGrid data={overview.data} loading={overview.loading} />
      {overview.error && <DataError className="mt-4" message={overview.error} onRetry={overview.refresh} />}
      <div className="center-link"><Button asChild variant="ghost"><Link to="/community">看看社区一起省下了多少时间 <ArrowRight /></Link></Button></div>
    </section>
    <section className="page-width content-section">
      <div className="section-heading"><span className="section-kicker">LESS INTERRUPTION, MORE VIDEO</span><h2>少一点打扰，多一点喜欢。</h2><p>不只是跳过广告，更是一起改善观看体验。</p></div>
      <Card className="about-card"><CardContent><div className="about-icon"><Zap /></div><div><p>广告、片头片尾、互动提醒，还有你不想错过的精彩时刻。所有片段都由社区用户标记，你也可以贡献自己的标注，让下一位观众轻松一点。</p><p>项目源自 <a href="https://github.com/ajayyy/SponsorBlock" target="_blank" rel="noreferrer">SponsorBlock</a>，为 B 站的视频体验而持续改进。遇到问题或有新的想法？欢迎到 <a href={`${GITHUB_PLUGIN}/issues`} target="_blank" rel="noreferrer">GitHub 反馈</a>。</p><div className="about-tags"><span>广告跳过</span><span>片头片尾</span><span>互动提醒</span><span>精彩时刻</span></div><p className="about-footnote">已经有 <strong>{overview.data ? formatNumber(overview.data.totals.segments) : "—"}</strong> 个公开有效片段，由大家共同标记。</p></div></CardContent></Card>
    </section>
    <section className="page-width content-section ranking-preview">
      <div className="section-heading"><span className="section-kicker">MADE POSSIBLE BY YOU</span><h2>每一份贡献，都值得被看见。</h2><p>感谢这些让大家省下时间的社区贡献者。</p></div>
      <Card><CardHeader className="ranking-card-header"><CardTitle>贡献排行榜</CardTitle><span className="data-note">按有效提交数量排序</span></CardHeader><CardContent className="p-0"><RankingTable rows={leaderboard.data?.rows} loading={leaderboard.loading} compact /><div className="table-footer"><Link to="/rank">查看完整排行榜 <ArrowRight size={16} /></Link></div></CardContent></Card>
      {leaderboard.error && <DataError className="mt-4" message={leaderboard.error} onRetry={leaderboard.refresh} />}
    </section>
    <section className="page-width content-section">
      <Card className="thanks-card"><CardContent><div className="thanks-copy"><span className="section-kicker">OPEN SOURCE, OPEN COMMUNITY</span><h2>一个开源项目，<br className="sm:hidden" />一群热心的人。</h2><p>感谢 SponsorBlock 带来的灵感，也感谢每一位提交片段、反馈问题和贡献代码的朋友。这个项目，因为你们而变得更好。</p></div><div className="thanks-actions"><Button asChild><a href={GITHUB_ORG} target="_blank" rel="noreferrer"><Github />一起参与项目 <ArrowRight /></a></Button><a className="text-sm text-muted-foreground hover:text-foreground" href={`${GITHUB_PLUGIN}/graphs/contributors`} target="_blank" rel="noreferrer">致谢所有贡献者</a></div></CardContent></Card>
    </section>
  </>;
}
