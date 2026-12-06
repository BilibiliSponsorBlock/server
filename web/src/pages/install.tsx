import { useMemo, useState, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  ChevronDown,
  Clock3,
  Download,
  ExternalLink,
  Github,
} from "lucide-react";
import {
  CHROME_STORE_URL,
  EDGE_STORE_URL,
  FIREFOX_STORE_URL,
  GITHUB_PLUGIN,
  RELEASE_URL,
} from "@/lib/api";

const steps = [
  {
    number: "01",
    title: "获取插件压缩包",
    body: (
      <>
        在右侧选择对应浏览器的安装包，或直接前往{" "}
        <a href={RELEASE_URL} target="_blank" rel="noopener noreferrer">
          GitHub Releases
        </a>{" "}
        下载最新版本。
      </>
    ),
  },
  {
    number: "02",
    title: "解压到固定目录",
    body: (
      <>
        将下载的 ZIP 压缩包解压到一个不会随意移动或删除的文件夹，确认目录内包含{" "}
        <code>manifest.json</code>。
      </>
    ),
  },
  {
    number: "03",
    title: "打开扩展管理页面",
    body: (
      <>
        在浏览器地址栏打开 <code>chrome://extensions</code> 或{" "}
        <code>edge://extensions</code>，并开启右上角的「开发者模式」。
      </>
    ),
  },
  {
    number: "04",
    title: "加载已解压的扩展程序",
    body: (
      <>
        点击「加载已解压的扩展程序」，选择刚刚解压的插件文件夹即可完成安装；Firefox / Safari 请使用对应专用包。
      </>
    ),
  },
];

const downloads = [
  {
    id: "chrome",
    name: "ChromeExtension.zip",
    description: "Chrome、Edge、360 及其他 Chromium 内核浏览器",
    file: "ChromeExtension.zip",
  },
  {
    id: "edge",
    name: "EdgeExtension.zip",
    description: "Microsoft Edge 与 Chromium 浏览器",
    file: "EdgeExtension.zip",
  },
  {
    id: "firefox",
    name: "FirefoxExtension.zip",
    description: "Mozilla Firefox 浏览器",
    file: "FirefoxExtension.zip",
  },
  {
    id: "safari",
    name: "Safari-macOS-universal.zip",
    description: "macOS Safari 通用版应用",
    file: "Safari-macOS-universal.zip",
  },
];

type InstallMode = "store" | "sideload";

function detectBrowser(): string {
  if (typeof navigator === "undefined") return "chrome";
  const ua = navigator.userAgent;
  if (
    /Safari/i.test(ua) &&
    /Macintosh/i.test(ua) &&
    !/Chrome|CriOS|Edg|Firefox/i.test(ua)
  ) {
    return "safari";
  }
  if (/Firefox/i.test(ua)) return "firefox";
  if (/Edg/i.test(ua)) return "edge";
  return "chrome";
}

function detectBrowserRequirement(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  if (!/Chrome\//i.test(ua) && !/Chromium\//i.test(ua) && !/Edg\//i.test(ua)) {
    return false;
  }
  const match = ua.match(/(?:Chrome|Chromium|Edg)\/(\d+)/i);
  return match ? Number(match[1]) < 102 : false;
}

export function InstallPage() {
  const recommendedId = useMemo(detectBrowser, []);
  const needsBrowserWarning = useMemo(detectBrowserRequirement, []);
  const [mode, setMode] = useState<InstallMode>(
    recommendedId === "safari" || recommendedId === "firefox"
      ? "sideload"
      : "store",
  );
  const [showAll, setShowAll] = useState(false);

  const recommended =
    downloads.find((item) => item.id === recommendedId) ?? downloads[0];
  const additional = downloads.filter((item) => item.id !== recommended.id);
  const downloadLink = (file: string) => `${RELEASE_URL}/download/${file}`;

  function onTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const next: InstallMode = mode === "store" ? "sideload" : "store";
      setMode(next);
      document.getElementById(`install-tab-${next}`)?.focus();
    }
  }

  return (
    <section className="page-width page-section">
      <div className="page-header">
        <h1>安装指南</h1>
        <p>优先推荐从 Chrome 应用商店一键安装，也提供各平台离线侧载包。</p>
      </div>

      {needsBrowserWarning && (
        <div className="install-warning" role="alert">
          <AlertTriangle className="size-5" aria-hidden="true" />
          <div>
            <strong>浏览器内核版本偏低</strong>
            <p className="mt-1 text-muted-foreground">
              Chrome、Edge 及其他 Chromium 内核浏览器需要 102 或更新版本才能正常运行扩展。
            </p>
          </div>
        </div>
      )}

      <div
        className="mode-tabs"
        role="tablist"
        aria-label="选择安装方式"
        onKeyDown={onTabKeyDown}
      >
        <button
          id="install-tab-store"
          type="button"
          role="tab"
          className="mode-tab"
          aria-selected={mode === "store"}
          aria-controls="install-panel"
          tabIndex={mode === "store" ? 0 : -1}
          data-active={mode === "store"}
          onClick={() => setMode("store")}
        >
          应用商店安装
          <span className="mode-tab__tag">推荐</span>
        </button>

        <button
          id="install-tab-sideload"
          type="button"
          role="tab"
          className="mode-tab"
          aria-selected={mode === "sideload"}
          aria-controls="install-panel"
          tabIndex={mode === "sideload" ? 0 : -1}
          data-active={mode === "sideload"}
          onClick={() => setMode("sideload")}
        >
          手动侧载
          <span className="mode-tab__tag">全平台</span>
        </button>
      </div>

      <div
        id="install-panel"
        role="tabpanel"
        aria-labelledby={`install-tab-${mode}`}
      >
        {mode === "store" ? (
          <div className="install-panel">
            <div className="store-split">
              <div>
                <h2>从 Chrome 应用商店一键安装</h2>
                <p>
                  推荐优先从 Chrome 应用商店获取，支持 Chrome 及绝大多数 Chromium 内核浏览器，无需开启开发者模式，新版本随商店自动更新。
                </p>
                <div className="store-actions">
                  <a
                    href={CHROME_STORE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="bsb-btn bsb-btn--primary"
                  >
                    打开 Chrome 应用商店
                    <ExternalLink className="size-4" aria-hidden="true" />
                  </a>
                  <button
                    type="button"
                    className="bsb-btn bsb-btn--ghost"
                    onClick={() => setMode("sideload")}
                  >
                    需要离线包？查看手动侧载
                  </button>
                </div>
              </div>

              <div className="store-list">
                <a
                  href={CHROME_STORE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="store-item"
                >
                  <span>
                    <strong>
                      Chrome 应用商店
                      <span className="download-row__pill">主要推荐</span>
                    </strong>
                    <small>Chrome 及主流 Chromium 浏览器</small>
                  </span>
                  <ExternalLink
                    className="size-4 shrink-0 text-[var(--brand)]"
                    aria-hidden="true"
                  />
                </a>

                <a
                  href={EDGE_STORE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="store-item"
                >
                  <span>
                    <strong>Edge 应用商店</strong>
                    <small>Microsoft Edge 官方扩展商店</small>
                  </span>
                  <ExternalLink
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </a>

                <a
                  href={FIREFOX_STORE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="store-item store-item--pending"
                >
                  <span>
                    <strong>
                      Firefox 附加组件商店
                      <span className="store-pending-pill">
                        <Clock3 className="size-3" aria-hidden="true" />
                        待审核
                      </span>
                    </strong>
                    <small>
                      审核通过前可在「手动侧载」下载 FirefoxExtension.zip
                    </small>
                  </span>
                  <ExternalLink
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </a>
              </div>
            </div>
          </div>
        ) : (
          <div className="sideload-grid">
            <div className="surface-panel">
              <div className="surface-panel__head">
                <h2 className="surface-panel__title">侧载安装步骤</h2>
                <span className="surface-panel__meta">
                  适用于 Chrome / Firefox / Safari / 360 等
                </span>
              </div>
              <div className="surface-panel__body">
                <div className="install-steps">
                  {steps.map((step) => (
                    <div key={step.number} className="install-step">
                      <span className="step-badge">{step.number}</span>
                      <div>
                        <h3>{step.title}</h3>
                        <p>{step.body}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="surface-panel">
              <div className="surface-panel__head">
                <h2 className="surface-panel__title">下载安装包</h2>
                <span className="surface-panel__meta">已按当前浏览器推荐</span>
              </div>
              <div className="surface-panel__body">
                <DownloadRow
                  item={recommended}
                  recommended
                  downloadLink={downloadLink}
                />

                {additional.length > 0 && (
                  <div>
                    <button
                      type="button"
                      className="download-more-trigger"
                      aria-expanded={showAll}
                      onClick={() => setShowAll((prev) => !prev)}
                    >
                      <span>查看其他浏览器版本</span>
                      <ChevronDown
                        className={`size-4 transition-transform ${showAll ? "rotate-180" : ""}`}
                        aria-hidden="true"
                      />
                    </button>
                    {showAll && (
                      <div className="mt-2">
                        {additional.map((item) => (
                          <DownloadRow
                            key={item.id}
                            item={item}
                            downloadLink={downloadLink}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <a
                  href={RELEASE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="bsb-btn bsb-btn--primary mt-5 w-full"
                >
                  <Github className="size-4" aria-hidden="true" />
                  打开 GitHub Releases
                </a>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="install-help">
        <div>
          <h3>安装或加载遇到问题？</h3>
          <p>
            请确认选择的是解压后的根目录（包含 <code>manifest.json</code>
            ），而不是压缩包本身。如仍无法加载，欢迎提交 Issue。
          </p>
        </div>
        <a
          href={`${GITHUB_PLUGIN}/issues`}
          target="_blank"
          rel="noopener noreferrer"
          className="bsb-btn bsb-btn--ghost"
        >
          前往 GitHub 反馈
          <ExternalLink className="size-4 opacity-70" aria-hidden="true" />
        </a>
      </div>
    </section>
  );
}

function DownloadRow({
  item,
  recommended,
  downloadLink,
}: {
  item: (typeof downloads)[number];
  recommended?: boolean;
  downloadLink: (file: string) => string;
}) {
  return (
    <a
      className="download-row"
      href={downloadLink(item.file)}
      target="_blank"
      rel="noopener noreferrer"
    >
      <span>
        <strong>
          {item.name}
          {recommended && <span className="download-row__pill">推荐</span>}
        </strong>
        <small>{item.description}</small>
      </span>
      <Download
        className="size-4 shrink-0 text-[var(--brand)]"
        aria-hidden="true"
      />
    </a>
  );
}
