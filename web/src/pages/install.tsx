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

const downloads = [
  {
    id: "chrome",
    name: "ChromeExtension.crx",
    description: "Chrome、Edge 及其他 Chromium 内核浏览器",
    file: "ChromeExtension.crx",
  },
  {
    id: "firefox",
    name: "FirefoxExtension.zip",
    description: "Mozilla Firefox 浏览器",
    file: "FirefoxExtension.zip",
  },
  {
    id: "safari",
    name: "Safari-macOS-universal.dmg",
    description: "macOS Safari 通用版安装包",
    file: "Safari-macOS-universal.dmg",
  },
];

type InstallMode = "store" | "release";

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
      ? "release"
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
      const next: InstallMode = mode === "store" ? "release" : "store";
      setMode(next);
      document.getElementById(`install-tab-${next}`)?.focus();
    }
  }

  return (
    <section className="page-width page-section">
      <div className="page-header">
        <h1>获取扩展</h1>
        <p>仅提供常规获取入口，请按需自行安装。</p>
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
        aria-label="选择获取方式"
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
          应用商店
        </button>

        <button
          id="install-tab-release"
          type="button"
          role="tab"
          className="mode-tab"
          aria-selected={mode === "release"}
          aria-controls="install-panel"
          tabIndex={mode === "release" ? 0 : -1}
          data-active={mode === "release"}
          onClick={() => setMode("release")}
        >
          发行版
        </button>
      </div>

      <div
        id="install-panel"
        role="tabpanel"
        aria-labelledby={`install-tab-${mode}`}
        className="mt-4"
      >
        {mode === "store" ? (
          <div className="surface-panel">
            <div className="surface-panel__head">
              <h2 className="surface-panel__title">浏览器商店</h2>
              <span className="surface-panel__meta">
                通过浏览器官方商店获取，支持自动更新
              </span>
            </div>
            <div className="surface-panel__body">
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
                      <span className="download-row__pill">主要</span>
                    </strong>
                    <small>Chrome、Edge 及主流 Chromium 浏览器</small>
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
                      审核通过前可在「发行版」获取 FirefoxExtension.zip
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
          <div className="surface-panel">
            <div className="surface-panel__head">
              <h2 className="surface-panel__title">GitHub 发行版打包</h2>
              <span className="surface-panel__meta">已按当前浏览器匹配</span>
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
                    <span>其他平台压缩包</span>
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

              <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
                Chromium 浏览器可直接加载 <code>ChromeExtension.crx</code>（需内核 102+），Firefox / Safari 请使用对应平台安装包。
              </p>

              <a
                href={RELEASE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="bsb-btn bsb-btn--ghost mt-4 w-full"
              >
                <Github className="size-4" aria-hidden="true" />
                查看 GitHub Releases
              </a>
            </div>
          </div>
        )}
      </div>

      <p className="mt-5 text-xs text-muted-foreground">
        遇到兼容或加载问题，可在{" "}
        <a
          href={`${GITHUB_PLUGIN}/issues`}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[var(--cyan)] underline underline-offset-3"
        >
          GitHub Issues
        </a>{" "}
        反馈。
      </p>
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
