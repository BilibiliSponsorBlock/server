import { useEffect, useRef, useState } from "react";
import { Copy, Plus, RefreshCw, Search } from "lucide-react";
import { BuildVersion } from "@/components/build-version";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ConfirmDialog, Feedback, Loading, Pager, StatusBadge, type Confirmation } from "./shared";
import { api } from "./api";
import { MirrorBackups } from "./MirrorBackups";

type MirrorNode = {
  id: string;
  name: string;
  url: string | null;
  createdAt: string;
  lastSeen: string | null;
  verifiedAt: string | null;
  enabled: boolean;
  bound: boolean;
  invited: boolean;
  pending: boolean;
  online: boolean;
  ready: boolean;
  phase: string | null;
  version?: string | null;
  commit: string | null;
  cursor: string;
};

type NodePage = { items: MirrorNode[]; page: number; limit: number; total: number };
type Invitation = { id: string; token: string };

function when(value: string | null) {
  return value ? <time dateTime={value}>{new Date(value).toLocaleString("zh-CN", { hour12: false })}</time> : "—";
}

function InvitationResult({ invitation, dismiss }: { invitation: Invitation; dismiss: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState("");

  async function copy() {
    try {
      await navigator.clipboard.writeText(invitation.token);
      setFeedback("已复制完整令牌");
    } catch {
      input.current?.select();
      setFeedback("无法自动复制，请手动复制所选令牌");
    }
  }

  return (
    <div className="grid gap-3">
      <Feedback>令牌仅显示这一次，关闭后无法找回。请通过私密渠道交付完整令牌。</Feedback>
      <CardDescription className="wrap-anywhere">邀请 ID：<span className="font-mono">{invitation.id}</span></CardDescription>
      <Label htmlFor="mirror-invitation">镜像令牌 MIRROR_TOKEN</Label>
      <Input id="mirror-invitation" ref={input} autoFocus className="font-mono" readOnly autoComplete="off"
        spellCheck={false} value={invitation.token} onFocus={event => event.currentTarget.select()} />
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={copy}><Copy aria-hidden />复制令牌</Button>
        <Button variant="outline" onClick={dismiss}>已保存，关闭</Button>
        <span role="status" className="text-sm text-muted-foreground">{feedback}</span>
      </div>
    </div>
  );
}

function NodeStatus({ node }: { node: MirrorNode }) {
  if (node.pending) return <StatusBadge tone="warn">待领取</StatusBadge>;
  if (!node.enabled) return <StatusBadge tone="bad">已撤销</StatusBadge>;
  return <div className="flex flex-wrap items-center gap-1">
    <StatusBadge tone={node.online ? "good" : "warn"}>{node.online ? "在线" : "离线"}</StatusBadge>
    <span className="text-xs text-muted-foreground">已启用 · {node.bound ? "已绑定" : "未绑定"}</span>
  </div>;
}

export default function Nodes() {
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [name, setName] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState({ q: "", page: 1 });
  const [data, setData] = useState<NodePage | null>(null);
  const [listError, setListError] = useState("");
  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState("");
  const [notice, setNotice] = useState("");
  const [invitation, setInvitation] = useState<Invitation | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const params = new URLSearchParams({ q: filter.q, page: String(filter.page), limit: "20" });
    let timer: number;
    async function load() {
      try {
        const page = await api<NodePage>(`nodes?${params}`, undefined, signal);
        if (signal.aborted) return;
        setData(page);
        setListError("");
      } catch (error) {
        if (!signal.aborted) setListError(error instanceof Error ? error.message : "加载节点失败");
      } finally {
        if (!signal.aborted) timer = window.setTimeout(load, 30_000);
      }
    }
    setData(null);
    setListError("");
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [filter]);

  function ask(node?: MirrorNode) {
    if (saving || invitation) return;
    setConfirmation({
      action: node ? `撤销${node.invited ? "邀请" : "节点"}` : "签发邀请",
      description: node
        ? `${node.name} · ${node.id}\n${node.invited ? "该邀请将立即失效。" : "该节点将停止同步，公网地址将被释放。"}`
        : `「${name.trim() || "Mirror"}」获得令牌后可接入主站并同步业务数据。`,
      destructive: !!node,
      confirm: () => void submit(node),
    });
  }

  async function submit(node?: MirrorNode) {
    const kind = node?.invited ? "邀请" : "节点";
    setSaving(true);
    setWriteError("");
    setNotice("");
    try {
      if (node) {
        await api("node", { action: "revoke", id: node.id });
        setNotice(`已撤销${kind} ${node.id}`);
        setFilter(current => ({ ...current }));
      } else {
        setInvitation(await api<Invitation>("node", { action: "invite", name: name.trim() }));
        setName("");
        setSearch("");
        setFilter({ q: "", page: 1 });
      }
    } catch (error) {
      setWriteError(error instanceof Error ? error.message : "操作失败，请刷新列表确认结果");
    } finally {
      setSaving(false);
    }
  }

  const pages = data ? Math.max(1, Math.ceil(data.total / data.limit)) : 1;
  return <div className="space-y-4">
    <ConfirmDialog request={confirmation} close={() => setConfirmation(null)} />
    <MirrorBackups />
    <Card>
      <CardHeader>
        <CardTitle>签发镜像邀请</CardTitle>
        <CardDescription>每个节点使用独立邀请。首次绑定后，邀请名称会替换为节点上报的名称。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {invitation ? <InvitationResult invitation={invitation} dismiss={() => setInvitation(null)} /> : (
          <form className="flex flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); ask(); }}>
            <Label htmlFor="invitation-name">邀请名称</Label>
            <Input id="invitation-name" className="flex-1 basis-48" value={name} disabled={saving} maxLength={100}
              placeholder="可选，默认 Mirror" onChange={event => setName(event.target.value)} />
            <Button disabled={saving} type="submit"><Plus aria-hidden />签发邀请</Button>
          </form>
        )}
        <CardDescription className="text-xs wrap-anywhere">轮换令牌时，先撤销原节点，再签发新邀请。保留原 node-state 卷，更新 MIRROR_TOKEN 后重建镜像应用容器。</CardDescription>
      </CardContent>
    </Card>
    {saving && <Loading>正在提交…</Loading>}
    {writeError && <Feedback kind="error">{writeError}</Feedback>}
    {notice && <Feedback kind="success">{notice}</Feedback>}
    {listError && <Feedback kind="error">{listError}{data && "，当前显示上次加载的结果。"}</Feedback>}
    <Card className="@container overflow-hidden">
      <CardHeader>
        <CardTitle>节点与邀请</CardTitle>
        <CardDescription>每 30 秒刷新。已启用、已就绪且最近 10 分钟通过验证、15 分钟内有活动的节点显示为在线。</CardDescription>
        <form role="search" className="mt-2 flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); setFilter({ q: search.trim(), page: 1 }); }}>
          <Input className="flex-1 basis-52" type="search" aria-label="搜索节点或邀请" placeholder="名称、地址或 UUID" maxLength={200}
            value={search} onChange={event => setSearch(event.target.value)} />
          <Button type="submit" disabled={saving}><Search aria-hidden />搜索</Button>
          <Button type="button" variant="outline" disabled={saving} onClick={() => setFilter({ ...filter })}>
            <RefreshCw aria-hidden />刷新
          </Button>
        </form>
      </CardHeader>
      {!data && !listError && <CardContent><Loading>正在加载节点…</Loading></CardContent>}
      {data && (data.items.length === 0 ? (
        <CardDescription className="p-6 text-center">{filter.q ? "没有匹配的节点或邀请" : "暂无节点或邀请"}</CardDescription>
      ) : (
        <Table className="node-table border-y text-[13px] wrap-anywhere" aria-label="节点与邀请列表">
          <TableHeader className="bg-muted">
            <TableRow>{["节点 / 邀请", "状态", "同步状态", "版本", "上次活动 / 验证", "操作"].map(title => <TableHead key={title} scope="col">{title}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody>
            {data.items.map(node => (
              <TableRow key={node.id}>
                <TableCell className="@min-[900px]:w-[26%]">
                  <strong><bdi>{node.name}</bdi></strong>
                  {node.url && <div><bdi>{node.url}</bdi></div>}
                  <div className="font-mono text-xs text-muted-foreground">{node.invited ? "邀请" : "节点"} {node.id}</div>
                </TableCell>
                <TableCell><NodeStatus node={node} /></TableCell>
                <TableCell>{node.invited ? "—" : <>
                  <div>{node.ready ? "已就绪" : "未就绪"}{node.phase && ` · ${node.phase}`}</div>
                  <div className="text-muted-foreground">游标 <span className="font-mono">{node.cursor}</span></div>
                </>}</TableCell>
                <TableCell className="font-mono @min-[900px]:w-[16%]"><span className="text-muted-foreground @min-[900px]:hidden">版本 </span><BuildVersion version={node.version} commit={node.commit} /></TableCell>
                <TableCell className="whitespace-nowrap">{node.invited ? <>签发于 {when(node.createdAt)}</> : <>
                  <div>活动 {when(node.lastSeen)}</div>
                  <div className="text-muted-foreground">验证 {when(node.verifiedAt)}</div>
                </>}</TableCell>
                <TableCell>{node.pending || node.enabled ? (
                  <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" aria-label={`撤销${node.invited ? "邀请" : "节点"} ${node.id}`}
                    disabled={saving || !!invitation || !!listError} onClick={() => ask(node)}>撤销</Button>
                ) : "—"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ))}
      {data && <Pager page={data.page} hasMore={data.page < pages} busy={saving} onPage={page => setFilter({ ...filter, page })}>
        共 {data.total} 条 · 第 {data.page} / {pages} 页
      </Pager>}
    </Card>
  </div>;
}
