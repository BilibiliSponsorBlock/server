import {
  ArrowRight,
  BarChart3,
  ExternalLink,
  FastForward,
  Github,
  Globe2,
  Layers3,
  ShieldCheck,
  Sparkles,
  Trophy,
  Users,
} from "lucide-react";
import { Link } from "react-router-dom";
import { DataError } from "@/components/data-state";
import { PlayerDemo } from "@/components/player-demo";
import { GITHUB_ORG, isOverview } from "@/lib/api";
import { useApi } from "@/hooks/use-api";

const EDGE_STORE_URL =
  "https://microsoftedge.microsoft.com/addons/detail/%E5%B0%8F%E7%94%B5%E8%A7%86%E7%A9%BA%E9%99%8D%E5%8A%A9%E6%89%8B/cijfppphclkccmodoeibogbfdmheojae";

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
            href={GITHUB_ORG}
            target="_blank"
            rel="noopener noreferrer"
          >
            <img src="/logo.png" alt="" width="20" height="20" />
            基于 SponsorBlock · 社区驱动的 B 站空降助手
          </a>

          <h1>
            <span>跳过恰饭广告</span>
            <span>把时间还给视频</span>
          </h1>

          <p className="bsb-hero__sub">
            小电视空降助手由社区共同标记时间段，自动跳过 B 站视频中的恰饭广告、片头片尾与互动提醒，让精彩直接继续。
          </p>

          <div className="bsb-hero__actions">
            <Link className="bsb-btn bsb-btn--primary" to="/install">
              立即安装
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
            <a
              className="bsb-btn bsb-btn--ghost"
              href={EDGE_STORE_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              Edge 应用商店
              <ExternalLink className="size-4 opacity-70" aria-hidden="true" />
            </a>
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

          <Link to="/install" className="community-card">
            <span className="community-card__icon">
              <Globe2 className="size-5 text-[var(--cyan)]" aria-hidden="true" />
            </span>
            <span>
              <strong>多浏览器安装指南</strong>
              <small>商店一键安装与各平台侧载步骤说明</small>
            </span>
          </Link>
        </div>

        <div className="action-banner">
          <div>
            <h3>准备好了吗？</h3>
            <p>一分钟完成安装，从此在 B 站看片自动空降。</p>
          </div>
          <Link to="/install" className="bsb-btn bsb-btn--primary">
            查看安装指南
            <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
        </div>
      </section>
    </div>
  );
}
