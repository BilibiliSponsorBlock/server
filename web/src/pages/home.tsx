import {
  ArrowRight,
  BarChart3,
  FastForward,
  Github,
  Globe2,
  Layers3,
  MessageSquare,
  ShieldCheck,
  Sparkles,
  Trophy,
  Users,
} from "lucide-react";
import { Link } from "react-router-dom";
import { DataError } from "@/components/data-state";
import { PlayerDemo } from "@/components/player-demo";
import { GITHUB_ORG, GITHUB_PLUGIN, isOverview } from "@/lib/api";
import { useApi } from "@/hooks/use-api";

const features = [
  {
    icon: FastForward,
    tone: "pink",
    title: "精准跳过恰饭广告",
    body: "自动识别并跳过视频中植入的赞助商广告与软广段落，无需手动拖动进度条试探。",
  },
  {
    icon: Layers3,
    tone: "cyan",
    title: "多类型片段覆盖",
    body: "支持片头片尾、一键三连互动提醒、自我推广、预告回顾与高能精彩时刻，各类行为均可独立设置。",
  },
  {
    icon: Users,
    tone: "pink",
    title: "社区众包与投票校对",
    body: "所有时间段由观众共同提交与投票验证，高质量片段即时生效，让下一位观众直接受益。",
  },
  {
    icon: Globe2,
    tone: "cyan",
    title: "多浏览器全覆盖",
    body: "支持 Chrome、Edge、Firefox、macOS Safari 及主流 Chromium 内核浏览器，装上即可使用。",
  },
  {
    icon: Sparkles,
    tone: "pink",
    title: "原生融入播放器",
    body: "在 B 站进度条上直观展示各分类色块，提供可撤销的轻提示，不遮挡画面、不干扰观看。",
  },
  {
    icon: ShieldCheck,
    tone: "cyan",
    title: "完全开源与隐私友好",
    body: "客户端与服务端全部以 AGPL-3.0 开源，采用匿名哈希识别与公开数据统计，可随时自建节点。",
  },
] as const;

export function HomePage() {
  const overview = useApi("/api/overview", isOverview);

  return (
    <div>
      <section className="bsb-hero">
        <div className="bsb-hero__bg" aria-hidden="true" />

        <div className="bsb-hero__copy">
          <a
            className="bsb-badge"
            href={GITHUB_PLUGIN}
            target="_blank"
            rel="noopener noreferrer"
          >
            <img src="/logo.png" alt="" width="20" height="20" />
            基于 SponsorBlock · 社区驱动的 B 站片段跳过扩展
          </a>

          <h1>
            <span>跳过恰饭广告</span>
            <span>把时间还给视频</span>
          </h1>

          <p className="bsb-hero__sub">
            我将如闪电般空降由社区共同标记时间段，自动跳过 B 站视频中的恰饭广告、片头片尾与互动提醒，让精彩直接继续。
          </p>

          <div className="bsb-hero__actions">
            <Link className="bsb-btn bsb-btn--primary" to="/community">
              查看社区数据
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
            <Link className="bsb-btn bsb-btn--ghost" to="/rank">
              贡献排行
            </Link>
          </div>

          <ul className="bsb-chips">
            <li>Chrome / Edge</li>
            <li>Firefox</li>
            <li>macOS Safari</li>
            <li>AGPL-3.0 开源</li>
          </ul>
        </div>

        <PlayerDemo data={overview.data} loading={overview.loading} />

        {overview.error && (
          <div className="mx-auto mt-4 max-w-[960px]">
            <DataError message={overview.error} onRetry={overview.refresh} />
          </div>
        )}
      </section>

      <section className="bsb-section">
        <h2>少一点打扰，多一点正片</h2>
        <p className="bsb-lead">
          不只是跳过广告，而是为 B 站打造的完整片段标记与空降体验。
        </p>

        <div className="feature-grid">
          {features.map(({ icon: Icon, tone, title, body }) => (
            <article key={title} className="feature-card">
              <span className="feature-card__icon" data-tone={tone}>
                <Icon className="size-5" aria-hidden="true" />
              </span>
              <h3>{title}</h3>
              <p>{body}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="bsb-section">
        <h2>社区与开放数据</h2>
        <p className="bsb-lead">
          每一条公开片段都来自热心观众的提交，所有统计与排行实时透明可查。
        </p>

        <div className="community-links">
          <Link to="/community" className="community-card">
            <span className="community-card__icon">
              <BarChart3 className="size-5 text-[var(--cyan)]" aria-hidden="true" />
            </span>
            <span>
              <strong>社区数据趋势</strong>
              <small>查看每日提交、跳过次数与各片段分类分布</small>
            </span>
          </Link>

          <Link to="/rank" className="community-card">
            <span className="community-card__icon">
              <Trophy className="size-5 text-[var(--brand)]" aria-hidden="true" />
            </span>
            <span>
              <strong>贡献排行榜</strong>
              <small>看看社区中为大家省下最多时间的贡献者</small>
            </span>
          </Link>

          <a
            href={GITHUB_ORG}
            target="_blank"
            rel="noopener noreferrer"
            className="community-card"
          >
            <span className="community-card__icon">
              <Github className="size-5" aria-hidden="true" />
            </span>
            <span>
              <strong>GitHub 开源组织</strong>
              <small>浏览插件与服务端源码、提交 Issue 或参与开发</small>
            </span>
          </a>

          <a
            href={`${GITHUB_PLUGIN}/issues`}
            target="_blank"
            rel="noopener noreferrer"
            className="community-card"
          >
            <span className="community-card__icon">
              <MessageSquare className="size-5 text-[var(--cyan)]" aria-hidden="true" />
            </span>
            <span>
              <strong>问题反馈与建议</strong>
              <small>遇到播放兼容或片段识别问题？欢迎提交 Issue</small>
            </span>
          </a>
        </div>

        <div className="action-banner">
          <div>
            <h3>由社区共同维护</h3>
            <p>所有公开片段与统计数据实时透明，欢迎查阅贡献榜单或参与反馈。</p>
          </div>
          <Link to="/rank" className="bsb-btn bsb-btn--primary">
            查看贡献排行
            <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
        </div>
      </section>
    </div>
  );
}
