import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { Github, Menu, Moon, Sun, ArrowUpRight, Heart, BookOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { GITHUB_ORG, GITHUB_PLUGIN } from "@/lib/api";
import { cn } from "@/lib/utils";

const navigation = [{ to: "/", label: "首页" }, { to: "/rank", label: "排行" }, { to: "/community", label: "社区数据" }, { to: "/install", label: "安装指南", icon: BookOpen }];
export function Layout() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const { pathname } = useLocation();
  useEffect(() => {
    const page = navigation.find(item => item.to === pathname)?.label ?? "页面未找到";
    document.title = `${page} · 小电视空降助手`;
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [pathname]);
  function toggleTheme() {
    const next = !dark;
    document.documentElement.classList.toggle("dark", next);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", next ? "#0b0b0f" : "#fafafa");
    setDark(next);
    try { localStorage.setItem("bsb-web-theme", next ? "dark" : "light"); } catch { /* Theme remains usable without storage. */ }
  }
  return <div className="app-shell">
    <a href="#main-content" className="skip-link">跳到主要内容</a>
    <header className="site-header"><div className="page-width header-inner">
      <Link className="brand" to="/" aria-label="小电视空降助手首页"><img src="/logo.png" width="34" height="34" alt="" /><span>空降助手<span className="brand-label">BILIBILI</span></span></Link>
      <nav aria-label="主导航" className="desktop-nav">{navigation.map(item => <NavLink key={item.to} to={item.to} end={item.to === "/"} className={({ isActive }) => cn("nav-link", isActive && "active")}>{item.icon && <item.icon size={14} />}{item.label}</NavLink>)}</nav>
      <div className="header-actions"><Button variant="ghost" size="icon" onClick={toggleTheme} aria-label={`切换为${dark ? "浅色" : "深色"}主题`}>{dark ? <Sun /> : <Moon />}</Button><Button asChild variant="outline" className="github-button"><a href={GITHUB_ORG} target="_blank" rel="noreferrer"><Github /><span>GitHub</span><ArrowUpRight className="!size-3" /></a></Button>
      <Dialog><DialogTrigger asChild><Button variant="ghost" size="icon" className="mobile-menu-trigger" aria-label="打开导航菜单"><Menu /></Button></DialogTrigger><DialogContent className="top-24 translate-y-0"><DialogTitle className="text-lg font-semibold">小电视空降助手</DialogTitle><DialogDescription className="mt-1 text-sm text-muted-foreground">由社区一起，让每一次观看更轻松。</DialogDescription><nav aria-label="移动导航" className="mt-6 flex flex-col gap-2">{navigation.map(item => <DialogClose asChild key={item.to}><NavLink end={item.to === "/"} to={item.to} className={({ isActive }) => cn("rounded-lg px-4 py-3 text-sm", isActive ? "bg-primary/10 font-medium text-primary" : "hover:bg-muted")}>{item.icon && <item.icon size={14} />}{item.label}</NavLink></DialogClose>)}</nav></DialogContent></Dialog>
      </div>
    </div></header>
    <main id="main-content" tabIndex={-1} className="outline-none"><Outlet /></main>
    <footer className="site-footer"><div className="page-width footer-inner"><div><Link className="brand footer-brand" to="/"><img src="/logo.png" width="28" height="28" alt="" /><span>小电视空降助手</span></Link><p>让每一份贡献，成为更好的观看体验。</p></div><div className="footer-links"><a href={GITHUB_ORG} target="_blank" rel="noreferrer">开源项目 <ArrowUpRight size={13} /></a><a href={`${GITHUB_PLUGIN}/issues`} target="_blank" rel="noreferrer">反馈问题 <ArrowUpRight size={13} /></a><Link to="/community">社区数据</Link></div></div><div className="page-width footer-bottom"><span>基于 SponsorBlock，由社区共同维护。</span><span className="flex items-center gap-1.5">感谢每一位贡献者 <Heart size={12} aria-hidden="true" /></span></div></footer>
  </div>;
}
