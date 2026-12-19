import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, useMatch } from "react-router-dom";
import { ArrowUpRight, ChartColumn, Clapperboard, KeyRound, LayoutDashboard, LogOut, MonitorSmartphone, Network, ShieldCheck, UsersRound } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Sidebar, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { api } from "./api";
import { Feedback, Loading } from "./shared";
import { ThemeToggle } from "./ThemeToggle";
import "./admin.css";

const Videos = lazy(() => import("./Content").then(module => ({ default: module.Videos })));
const Users = lazy(() => import("./Content").then(module => ({ default: module.Users })));
const Overview = lazy(() => import("./Overview").then(module => ({ default: module.Overview })));
const Nodes = lazy(() => import("./Nodes"));
const Statistics = lazy(() => import("./Statistics"));
const Sessions = lazy(() => import("./Sessions"));

type Session = { authenticated: boolean; setup: boolean; role: "primary" | "mirror" };
const pages = [
  { path: "", title: "运行概览", icon: LayoutDashboard },
  { path: "statistics", title: "统计数据", icon: ChartColumn },
  { path: "videos", title: "视频管理", icon: Clapperboard },
  { path: "users", title: "用户管理", icon: UsersRound },
  { path: "nodes", title: "镜像节点", icon: Network },
  { path: "sessions", title: "登录会话", icon: MonitorSmartphone },
];

function Brand() {
  return <div className="flex items-center gap-2.5 font-semibold tracking-tight">
    <span className="grid size-8 place-items-center rounded-lg bg-primary text-primary-foreground"><ShieldCheck className="size-5" /></span>
    BSB 管理控制台
  </div>;
}

function Gate({ children }: { children: ReactNode }) {
  return <main className="grid min-h-dvh place-items-center p-4">
    <Card className="w-full max-w-[420px] min-w-0 shadow-sm">
      <CardHeader className="flex-row items-center justify-between"><Brand /><ThemeToggle /></CardHeader>
      <CardContent className="grid gap-5">{children}</CardContent>
    </Card>
  </main>;
}

function Login({ session, refresh }: { session: Session; refresh: () => void }) {
  const [verified, setVerified] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const setup = session.setup;
  const action = !setup ? "登录" : verified ? "设置密码并登录" : "验证管理员 ID";
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const adminUserID = String(form.get("id") ?? "");
    const password = String(form.get("password") ?? "");
    if (verified && password !== form.get("confirm")) {
      setMessage("两次输入的密码不一致");
      return;
    }
    setMessage("");
    setBusy(true);
    try {
      if (!setup) await api("login", { adminUserID, password });
      else if (verified) await api("setup", { password });
      else {
        await api("verify", { adminUserID });
        setVerified(true);
        return;
      }
      refresh();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "无法连接到管理服务");
    } finally {
      setBusy(false);
    }
  }
  return <Gate>
    <div className="grid gap-2">
      <Badge className="w-fit bg-muted">{session.role === "mirror" ? "镜像站" : "主站"} · {setup ? `首次设置 ${verified ? "2" : "1"} / 2` : "管理员入口"}</Badge>
      <h1 className="text-2xl font-semibold tracking-tight">{setup ? (verified ? "设置登录密码" : "验证管理员身份") : "登录管理控制台"}</h1>
      <CardDescription>{verified ? "验证有效期为 5 分钟。请设置至少 12 个字符的独立密码。" : "请输入本节点的原始管理员 ID，请勿填写哈希值。"}</CardDescription>
    </div>
    <form key={String(verified)} className="grid gap-4" onSubmit={submit}>
      {!verified && <div className="grid gap-2">
        <Label htmlFor="admin-id">管理员 ID</Label>
        <Input id="admin-id" name="id" type="password" autoComplete="username" placeholder="输入原始管理员 ID" maxLength={1024} autoFocus required />
      </div>}
      {(!setup || verified) && <div className="grid gap-2">
        <Label htmlFor="password">{verified ? "新密码" : "密码"}</Label>
        <Input id="password" name="password" type="password" autoComplete={verified ? "new-password" : "current-password"} placeholder="输入密码" autoFocus={verified} minLength={12} maxLength={512} required />
      </div>}
      {verified && <div className="grid gap-2">
        <Label htmlFor="confirm">确认密码</Label>
        <Input id="confirm" name="confirm" type="password" autoComplete="new-password" placeholder="再次输入新密码" required />
      </div>}
      {message && <Feedback kind="error">{message}</Feedback>}
      <Button type="submit" disabled={busy}>{busy ? <Spinner /> : <KeyRound />}{action}</Button>
      {setup && (verified || message) && <Button variant="outline" type="button" disabled={busy} onClick={() => { setVerified(false); setMessage(""); refresh(); }}>返回登录入口</Button>}
    </form>
  </Gate>;
}

function App() {
  const section = useMatch("/:section")?.params.section ?? "";
  useLayoutEffect(() => { window.scrollTo(0, 0); }, [section]);
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState("");
  const [logoutError, setLogoutError] = useState("");
  const checking = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    checking.current?.abort();
    const controller = new AbortController();
    checking.current = controller;
    setError("");
    try {
      const next = await api<Session>("session", undefined, controller.signal);
      if (!controller.signal.aborted) setSession(next);
    } catch (e) {
      if (controller.signal.aborted) return;
      setSession(undefined);
      setError(e instanceof Error ? e.message : "无法获取登录状态");
    }
  }, []);
  useEffect(() => {
    void refresh();
    const expired = () => { setSession(undefined); void refresh(); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) expired(); };
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("bsb-admin-session") : null;
    if (channel) channel.onmessage = event => { if (event.data === "logout") expired(); };
    window.addEventListener("admin:expired", expired);
    window.addEventListener("pageshow", restore);
    return () => {
      checking.current?.abort();
      channel?.close();
      window.removeEventListener("admin:expired", expired);
      window.removeEventListener("pageshow", restore);
    };
  }, [refresh]);
  useEffect(() => {
    if (!session?.authenticated) return;
    let nextActivity = 0;
    let pending = false;
    const activity = (event: Event) => {
      if (!event.isTrusted || document.visibilityState !== "visible" || pending || Date.now() < nextActivity) return;
      pending = true;
      api<{ retryAfterMs: number }>("activity", {}).then(({ retryAfterMs }) => {
        // At the 30-day cap, keep activity timestamps useful without extending the session.
        nextActivity = Date.now() + Math.min(retryAfterMs, 3_600_000);
      }).catch(() => {
        // A 401 already triggers admin:expired. Retry transient failures only on new input.
        nextActivity = Date.now() + 30_000;
      }).finally(() => { pending = false; });
    };
    const events = ["pointerdown", "keydown", "wheel", "click"];
    for (const type of events) window.addEventListener(type, activity, { capture: true, passive: true });
    let timer: number | undefined;
    const visibility = () => {
      window.clearInterval(timer);
      if (document.visibilityState === "visible") {
        void refresh();
        timer = window.setInterval(refresh, 60_000);
      }
    };
    if (document.visibilityState === "visible") timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
      for (const type of events) window.removeEventListener(type, activity, true);
    };
  }, [session?.authenticated, refresh]);
  if (!session) return <Gate>{error ? <><Feedback kind="error">{error}</Feedback><Button onClick={refresh}>重新连接</Button></> : <Loading>正在检查登录状态…</Loading>}</Gate>;
  if (!session.authenticated) return <Login session={session} refresh={refresh} />;
  const mirror = session.role === "mirror";
  const links = mirror ? pages.filter(({ path }) => path !== "users" && path !== "nodes") : pages;
  const page = links.find(item => item.path === section) ?? pages[0];
  const title = mirror && page.path === "videos" ? "视频查询" : page.title;
  async function logout() {
    try { await api("logout", {}); location.replace("/admin/"); }
    catch (e) { setLogoutError(e instanceof Error ? e.message : "退出失败"); }
  }
  return <div className="min-h-dvh lg:grid lg:grid-cols-[218px_minmax(0,1fr)]">
    <Sidebar>
      <Brand />
      <Separator className="hidden lg:block" />
      <nav aria-label="控制台导航" className="col-span-2 row-start-2">
        <SidebarMenu className={mirror ? undefined : "max-[400px]:grid max-[400px]:grid-cols-3"}>
          {links.map(({ path, title, icon: Icon }) => <SidebarMenuItem key={path}>
            <SidebarMenuButton asChild isActive={page.path === path}>
              <Link to={`/${path}`}><Icon />{mirror && path === "videos" ? "视频查询" : title}</Link>
            </SidebarMenuButton>
          </SidebarMenuItem>)}
        </SidebarMenu>
      </nav>
      <Button variant="ghost" size="sm" className="col-start-2 row-start-1 text-muted-foreground lg:mt-auto lg:justify-start" onClick={logout}><LogOut />退出登录</Button>
    </Sidebar>
    <main className="mx-auto w-full max-w-[1480px] min-w-0 space-y-5 p-4 lg:p-8">
      <header className="flex items-center gap-2">
        <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{title}</h1>
        <Badge className="bg-card">{mirror ? "镜像站" : "主站"}</Badge>
        <div className="ml-auto flex items-center gap-1">
          <ThemeToggle />
          <Button variant="ghost" size="sm" className="text-muted-foreground" asChild>
            <a href="/" aria-label="访问站点"><span className="hidden min-[360px]:inline">访问站点</span><ArrowUpRight /></a>
          </Button>
        </div>
      </header>
      {logoutError && <Feedback kind="error">{logoutError}</Feedback>}
      <div key={page.path} className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-150 motion-safe:ease-out">
        <Suspense fallback={<Loading>正在加载页面…</Loading>}>
          {page.path === "sessions" ? <Sessions /> :
            page.path === "statistics" ? <Statistics mirror={mirror} /> :
            page.path === "videos" ? <Videos mirror={mirror} /> :
            page.path === "users" ? <Users /> : page.path === "nodes" ? <Nodes /> : <Overview mirror={mirror} />}
        </Suspense>
      </div>
    </main>
  </div>;
}

createRoot(document.getElementById("root")!).render(
  <BrowserRouter basename="/admin/"><App /></BrowserRouter>,
);
