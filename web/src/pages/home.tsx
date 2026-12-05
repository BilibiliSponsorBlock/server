import { ArrowRight, ExternalLink, Globe2, Sparkles, Zap, ShieldCheck, Users } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { DataError } from "@/components/data-state";
import { StatsGrid } from "@/components/stats-grid";
import { GITHUB_PLUGIN, isOverview } from "@/lib/api";
import { formatNumber } from "@/lib/format";
import { useApi } from "@/hooks/use-api";

const EDGE_STORE_URL = "https://microsoftedge.microsoft.com/addons/detail/%E5%B0%8F%E7%94%B5%E8%A7%86%E7%A9%BA%E9%99%8D%E5%8A%A9%E6%89%8B/cijfppphclkccmodoeibogbfdmheojae";

export function HomePage() {
  const overview = useApi("/api/overview", isOverview);
  return <>
    <section className="hero page-width">
      <div className="eyebrow"><Sparkles size={14} /> SponsorBlock for Bilibili</div>
      <h1>跳过<span className="gradient-text">恰饭广告</span>，<br />把时间还给自己。</h1>
      <p className="hero-copy">小电视空降助手，帮你精准空降到广告之后。<br className="hidden sm:block" />社区一起标记，自动跳过广告、片头片尾和互动提醒，让精彩继续。</p>
      <div className="hero-promises"><span><ShieldCheck />自由开源</span><span><Users />社区共建</span><span><Zap />即刻生效</span></div>
      <div className="hero-store-action"><Button asChild size="lg"><a href={EDGE_STORE_URL} target="_blank" rel="noreferrer"><Globe2 />Edge 应用商店安装<ExternalLink /></a></Button><Button asChild size="lg" variant="outline"><Link to="/install">其他安装方式<ArrowRight /></Link></Button></div>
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
  </>;
}
