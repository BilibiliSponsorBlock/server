import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { ArrowUpRight, Github, Heart, Menu, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  GITHUB_ORG,
  GITHUB_PLUGIN,
  NKBE_URL,
  RELEASE_URL,
} from "@/lib/api";
import { cn } from "@/lib/utils";
import { BuildVersion, type BuildInfo } from "./build-version";

declare const __SERVER_BUILD__: BuildInfo;

const navigation = [
  { to: "/", label: "首页" },
  { to: "/rank", label: "排行" },
  { to: "/community", label: "社区数据" },
  { to: "/install", label: "获取" },
  { to: "/mirrors", label: "镜像列表" },
];

function applyTheme(isDark: boolean) {
  document.documentElement.classList.toggle("dark", isDark);
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", isDark ? "#111216" : "#ffffff");
}

export function Layout() {
  const [dark, setDark] = useState(() =>
    document.documentElement.classList.contains("dark"),
  );
  const { pathname } = useLocation();

  useEffect(() => {
    const page = navigation.find((item) => item.to === pathname)?.label;
    document.title = page ? `${page} · 我将如闪电般空降` : "我将如闪电般空降";
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [pathname]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) => {
      try {
        if (localStorage.getItem("bsb-web-theme")) return;
      } catch {
        // Ignore storage errors and follow system theme.
      }
      applyTheme(event.matches);
      setDark(event.matches);
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  function toggleTheme() {
    const next = !dark;
    applyTheme(next);
    setDark(next);
    try {
      localStorage.setItem("bsb-web-theme", next ? "dark" : "light");
    } catch {
      // Theme remains usable without storage.
    }
  }

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link">
        跳到主要内容
      </a>

      <header className="site-header">
        <div className="page-width header-inner">
          <Link className="brand" to="/" aria-label="我将如闪电般空降首页">
            <img src="/logo.png" width="30" height="30" alt="" />
            <span>我将如闪电般空降</span>
          </Link>

          <nav aria-label="主导航" className="desktop-nav">
            {navigation.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === "/"}
                className={({ isActive }) =>
                  cn("nav-link", isActive && "active")
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>

          <div className="header-actions">
            <Button
              variant="ghost"
              size="icon"
              onClick={toggleTheme}
              aria-label={`切换为${dark ? "浅色" : "深色"}主题`}
            >
              {dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </Button>

            <a
              href={GITHUB_PLUGIN}
              target="_blank"
              rel="noopener noreferrer"
              className="header-github"
              aria-label="GitHub 仓库"
            >
              <Github className="size-4" />
              <span>GitHub</span>
            </a>

            <Dialog>
              <DialogTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="mobile-menu-trigger"
                  aria-label="打开导航菜单"
                >
                  <Menu className="size-4" />
                </Button>
              </DialogTrigger>
              <DialogContent className="top-24 translate-y-0">
                <DialogTitle className="text-base font-bold">
                  我将如闪电般空降
                </DialogTitle>
                <DialogDescription className="mt-1 text-sm text-muted-foreground">
                  由社区共同维护的 B 站片段跳过扩展。
                </DialogDescription>
                <nav
                  aria-label="移动导航"
                  className="mt-5 flex flex-col gap-1.5"
                >
                  {navigation.map((item) => (
                    <DialogClose asChild key={item.to}>
                      <NavLink
                        end={item.to === "/"}
                        to={item.to}
                        className={({ isActive }) =>
                          cn(
                            "rounded-lg px-3.5 py-2.5 text-sm font-medium transition-colors",
                            isActive
                              ? "bg-[var(--brand-soft)] text-[var(--brand)]"
                              : "hover:bg-muted",
                          )
                        }
                      >
                        {item.label}
                      </NavLink>
                    </DialogClose>
                  ))}
                </nav>
              </DialogContent>
            </Dialog>
          </div>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="outline-none">
        <Outlet />
      </main>

      <footer className="site-footer">
        <div className="page-width">
          <div className="footer-grid">
            <div className="footer-brand-col">
              <Link className="brand" to="/">
                <img src="/logo.png" width="26" height="26" alt="" />
                <span>我将如闪电般空降</span>
              </Link>
              <p>
                源自 SponsorBlock，专为 B 站打造的开源众包片段跳过扩展。由社区共同标记恰饭广告、片头片尾与互动提醒。
              </p>
            </div>

            <div className="footer-col">
              <h4>项目</h4>
              <Link to="/install">获取扩展</Link>
              <a href={RELEASE_URL} target="_blank" rel="noopener noreferrer">
                GitHub Releases
              </a>
              <Link to="/community">社区数据</Link>
              <Link to="/rank">贡献排行</Link>
            </div>

            <div className="footer-col">
              <h4>社区</h4>
              <Link to="/rank">贡献排行榜</Link>
              <a href={GITHUB_ORG} target="_blank" rel="noopener noreferrer">
                GitHub 组织
                <ArrowUpRight className="inline size-3.5 opacity-60" />
              </a>
              <a
                href={`${GITHUB_PLUGIN}/issues`}
                target="_blank"
                rel="noopener noreferrer"
              >
                反馈问题
                <ArrowUpRight className="inline size-3.5 opacity-60" />
              </a>
              <a
                href="https://github.com/ajayyy/SponsorBlock"
                target="_blank"
                rel="noopener noreferrer"
              >
                SponsorBlock
                <ArrowUpRight className="inline size-3.5 opacity-60" />
              </a>
            </div>
          </div>

          <div className="footer-meta">
            <span>
              基于 AGPL-3.0 协议开源 · 社区共同维护 ·{" "}
              <a
                href={NKBE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="secret-link"
                title="nkbe.top"
              >
                nkbe.top
              </a>
            </span>
            <span>服务端版本 <BuildVersion {...__SERVER_BUILD__} /></span>
            <span className="inline-flex items-center gap-1.5">
              感谢每一位提交片段的贡献者
              <Heart className="size-3.5 text-[var(--brand)]" aria-hidden="true" />
            </span>
          </div>
        </div>
      </footer>
    </div>
  );
}
