import { useEffect, useState } from "react";
import { LogOut, Monitor, RefreshCw, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardTitle } from "@/components/ui/card";
import { api } from "./api";
import { ConfirmDialog, Feedback, Loading, StatusBadge, type Confirmation } from "./shared";

type LoginSession = {
  id: string; current: boolean; device: string; network: string;
  createdAt?: number; activityAt?: number; expiresAt: number; deadline?: number;
};

const formatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});
function time(value?: number) {
  return value ? formatter.format(value) : "未记录";
}

function SessionRow({ item, disabled, onRevoke }: { item: LoginSession; disabled: boolean; onRevoke: () => void }) {
  const Icon = /Android|iOS|iPadOS/.test(item.device) ? Smartphone : Monitor;
  const times = [
    ["登录时间", time(item.createdAt)], ["最近活动", time(item.activityAt)],
    ["当前到期时间", time(item.expiresAt)], ["最迟重新登录", time(item.deadline)],
  ];
  return <li className="space-y-4 p-4 sm:p-5">
    <div className="flex flex-wrap items-center gap-3">
      <span className="hidden size-10 shrink-0 place-items-center rounded-xl bg-muted min-[360px]:grid"><Icon className="size-5" aria-hidden /></span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{item.device || "设备信息未记录"}</span>
          {item.current && <StatusBadge tone="good">当前会话</StatusBadge>}
        </div>
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="wrap-anywhere">登录网段 {item.network || "未记录"}</span>
          <span className="whitespace-nowrap">会话 {item.id.slice(0, 8)}</span>
        </p>
      </div>
      <Button variant="outline" size="sm" disabled={disabled} onClick={onRevoke}
        className={item.current ? "" : "text-destructive hover:text-destructive"}>
        <LogOut />{item.current ? "退出登录" : "撤销"}
      </Button>
    </div>
    <dl className="grid gap-2 text-xs tabular-nums sm:grid-cols-2 xl:grid-cols-4">
      {times.map(([label, value]) => <div key={label} className="flex flex-wrap justify-between gap-x-2 gap-y-1 sm:flex-col">
        <dt className="text-muted-foreground">{label}</dt><dd>{value}</dd>
      </div>)}
    </dl>
  </li>;
}

export default function Sessions() {
  const [items, setItems] = useState<LoginSession[]>();
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError("");
    api<{ items: LoginSession[] }>("sessions", undefined, controller.signal).then(data => {
      if (!controller.signal.aborted) setItems(data.items);
    }).catch(e => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "无法读取登录会话");
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [revision]);

  async function revoke(item?: LoginSession) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (item?.current) {
        await api("logout", {});
        location.replace("/admin/");
        return;
      }
      const { revoked } = await api<{ revoked: number }>("sessions/revoke", item ? { id: item.id } : { others: true });
      setMessage(revoked ? `已撤销 ${revoked} 个登录会话。` : "目标会话已失效。");
      setItems(undefined);
      setRevision(n => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "撤销失败，请重试");
      setBusy(false);
    }
  }

  function ask(item?: LoginSession) {
    const action = item ? item.current ? "退出当前会话" : "撤销会话" : "退出其他会话";
    const description = !item ? "本节点上除当前会话外的所有登录会话将立即失效。当前浏览器将保持登录。" :
      item.current ? "共用当前会话的所有标签页将退出登录，其他会话不受影响。" :
      `${item.device || "设备信息未记录"}（会话 ${item.id.slice(0, 8)}）将立即失效。该设备需要重新登录才能访问管理端。`;
    setConfirmation({ action, description, destructive: true, confirm: () => void revoke(item) });
  }

  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <CardTitle className="text-base">本节点有效会话{items && `（${items.length}）`}</CardTitle>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => { setMessage(""); setRevision(n => n + 1); }}>
          <RefreshCw className={busy ? "animate-spin" : ""} />刷新
        </Button>
        <Button variant="outline" size="sm" disabled={busy || !items?.some(item => !item.current)} onClick={() => ask()}>
          <LogOut />退出其他会话
        </Button>
      </div>
    </div>
    {error && <Feedback kind="error">{error}</Feedback>}
    {message && <Feedback kind="success">{message}</Feedback>}
    {busy && !items && <Loading>正在读取登录会话…</Loading>}
    {items && <Card><ul className="divide-y">{items.map(item =>
      <SessionRow key={item.id} item={item} disabled={busy} onRevoke={() => ask(item)} />)}
    </ul></Card>}
    <CardDescription className="text-xs leading-5">时间均为北京时间。最近活动取自登录或前台操作上报，可能延迟约 1 小时。设备和网段仅供识别。会话每小时最多续期一次，续期后 48 小时过期，单次登录最长 30 天。</CardDescription>
    <ConfirmDialog request={confirmation} close={() => setConfirmation(null)} />
  </div>;
}
