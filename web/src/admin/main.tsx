import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { ArrowRight, ChevronRight, Clapperboard, KeyRound, LayoutDashboard, LoaderCircle, LogOut, Network, ShieldCheck, UsersRound } from "lucide-react";
import { api } from "./api";
import { Videos, Users } from "./Content";
import { Nodes } from "./Nodes";
import { Overview } from "./Overview";
import "./admin.css";

type Session = { authenticated: boolean; setup: boolean; role: "primary" | "mirror" };
const pages = [
  { path: "", title: "运行概览", icon: LayoutDashboard },
  { path: "videos", title: "视频管理", icon: Clapperboard },
  { path: "users", title: "用户管理", icon: UsersRound },
  { path: "nodes", title: "镜像节点", icon: Network },
];

function Brand() {
  return <div className="brand"><span className="brand-icon"><ShieldCheck size={23} /></span>BSB <span>管理控制台</span></div>;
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
  return <main className="gate">
    <div className="auth-card stack">
      <Brand />
      <div className="gate-heading">
        <div className="eyebrow">{session.role === "mirror" ? "镜像站" : "主站"} · {setup ? `首次设置 ${verified ? "2" : "1"} / 2` : "管理员入口"}</div>
        <h1>{setup ? (verified ? "设置登录密码" : "验证管理员身份") : "登录管理控制台"}</h1>
        <p className="muted">{verified ? "验证有效期为 5 分钟。请设置至少 12 个字符的独立密码。" : "请填写本节点管理员的原始 ID，而不是配置文件中的哈希值。"}</p>
      </div>
      <form key={String(verified)} className="stack" onSubmit={submit}>
        {!verified && <label>管理员 ID<input name="id" type="password" autoComplete="username" placeholder="输入原始管理员 ID" maxLength={1024} autoFocus required /></label>}
        {(!setup || verified) && <label>{verified ? "新密码" : "密码"}<input name="password" type="password" autoComplete={verified ? "new-password" : "current-password"} placeholder="输入密码" autoFocus={verified} minLength={12} maxLength={512} required /></label>}
        {verified && <label>确认密码<input name="confirm" type="password" autoComplete="new-password" placeholder="再次输入新密码" required /></label>}
        {message && <div role="alert" className="error">{message}</div>}
        <button disabled={busy} className="primary">{busy ? <LoaderCircle className="spin" /> : <KeyRound size={17} />}{action}<ArrowRight size={17} /></button>
        {setup && (verified || message) && <button type="button" disabled={busy} onClick={() => { setVerified(false); setMessage(""); refresh(); }}>返回登录入口</button>}
      </form>
    </div>
  </main>;
}

function App() {
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState("");
  const [logoutError, setLogoutError] = useState("");
  const refresh = useCallback(async () => {
    setError("");
    try { setSession(await api<Session>("session")); }
    catch (e) { setSession(undefined); setError(e instanceof Error ? e.message : "无法获取登录状态"); }
  }, []);
  useEffect(() => {
    void refresh();
    const expired = () => { setSession(undefined); void refresh(); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) expired(); };
    window.addEventListener("admin:expired", expired);
    window.addEventListener("pageshow", restore);
    return () => { window.removeEventListener("admin:expired", expired); window.removeEventListener("pageshow", restore); };
  }, [refresh]);
  useEffect(() => {
    if (!session?.authenticated) return;
    const timer = window.setInterval(refresh, 60_000);
    return () => window.clearInterval(timer);
  }, [session?.authenticated, refresh]);
  if (!session) return <main className="gate"><section className="auth-card stack"><Brand />{error ? <><div role="alert" className="error">{error}</div><button onClick={refresh}>重新连接</button></> : <div role="status">正在检查登录状态…</div>}</section></main>;
  if (!session.authenticated) return <Login session={session} refresh={refresh} />;
  const mirror = session.role === "mirror";
  const links = mirror ? pages.slice(0, 2) : pages;
  const page = links.find(item => item.path === location.pathname.slice(7).replace(/\/$/, "")) ?? pages[0];
  const title = mirror && page.path === "videos" ? "视频查询" : page.title;
  async function logout() {
    try { await api("logout", {}); location.replace("/admin/"); }
    catch (e) { setLogoutError(e instanceof Error ? e.message : "退出失败"); }
  }
  return <div className="shell">
    <aside>
      <Brand />
      <nav aria-label="控制台导航">{links.map(({ path, title, icon: Icon }) => <a key={path} href={`/admin/${path}`} aria-current={page.path === path ? "page" : undefined}><Icon size={18} />{mirror && path === "videos" ? "视频查询" : title}</a>)}</nav>
      <button className="logout" onClick={logout}><LogOut size={17} />退出登录</button>
    </aside>
    <main className="workspace">
      <header><div className="breadcrumb">{mirror ? "镜像站" : "主站"} <ChevronRight size={14} /> {title}</div><a href="/">访问站点 ↗</a></header>
      {logoutError && <div role="alert" className="error">{logoutError}</div>}
      <div className="page"><h1>{title}</h1>
        {page.path === "videos" ? <Videos mirror={mirror} /> : page.path === "users" ? <Users /> : page.path === "nodes" ? <Nodes /> : <Overview mirror={mirror} />}
      </div>
    </main>
  </div>;
}

createRoot(document.getElementById("root")!).render(<div className="admin-app"><App /></div>);
