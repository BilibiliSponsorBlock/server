import { useEffect, useRef, useState } from "react";
import { Copy, Plus, RefreshCw } from "lucide-react";
import { api } from "./api";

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
    <div className="notice stack">
      <strong>令牌仅显示这一次，关闭后无法找回。</strong>
      <div>邀请 ID：<span className="mono">{invitation.id}</span></div>
      <label htmlFor="mirror-invitation">通过私密渠道将完整令牌交给镜像运营者，配置为 MIRROR_TOKEN。</label>
      <input id="mirror-invitation" ref={input} autoFocus className="mono" readOnly autoComplete="off"
        spellCheck={false} value={invitation.token} onFocus={event => event.currentTarget.select()} />
      <div className="toolbar">
        <button className="primary" onClick={copy}><Copy size={16} aria-hidden />复制令牌</button>
        <button onClick={dismiss}>已保存，关闭</button>
        <span role="status">{feedback}</span>
      </div>
    </div>
  );
}

function NodeStatus({ node }: { node: MirrorNode }) {
  if (node.pending) return <span className="badge warn">待领取</span>;
  if (!node.enabled) return <span className="badge bad">已撤销</span>;
  return (
    <>
      <span className={node.online ? "badge good" : "badge warn"}>{node.online ? "在线" : "离线"}</span>
      <div className="muted">已启用 · {node.bound ? "已绑定" : "未绑定"}</div>
    </>
  );
}

export function Nodes() {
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

  async function submit(node?: MirrorNode) {
    const kind = node?.invited ? "邀请" : "节点";
    const prompt = node
      ? `确认撤销${kind} ${node.id}？${node.invited ? "该邀请将立即失效。" : "该节点将停止同步，公网地址将被释放。"}`
      : `确认签发「${name.trim() || "Mirror"}」的邀请？获得令牌的镜像可接入主站并同步业务数据。`;
    if (saving || invitation || !window.confirm(prompt)) return;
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
  return (
    <div className="stack">
      <section className="panel stack">
        <h2>签发镜像邀请</h2>
        {invitation ? (
          <InvitationResult invitation={invitation} dismiss={() => setInvitation(null)} />
        ) : (
          <form className="toolbar" onSubmit={event => { event.preventDefault(); void submit(); }}>
            <label htmlFor="invitation-name">邀请名称</label>
            <input id="invitation-name" value={name} disabled={saving} maxLength={100}
              placeholder="可选，默认 Mirror" onChange={event => setName(event.target.value)} />
            <button className="primary" disabled={saving}><Plus size={16} aria-hidden />签发邀请</button>
          </form>
        )}
        <div className="muted">每个节点使用独立邀请。首次绑定后，邀请名称会替换为节点上报的名称。</div>
        <div className="muted">轮换令牌时，先撤销原节点，再签发新邀请。保留原 node-state 卷，更新 MIRROR_TOKEN 后重建镜像应用容器。</div>
      </section>

      <section className="panel stack">
        <h2>节点与邀请</h2>
        <form className="toolbar" onSubmit={event => { event.preventDefault(); setFilter({ q: search.trim(), page: 1 }); }}>
          <input type="search" aria-label="搜索节点或邀请" placeholder="名称、地址或 UUID" maxLength={200}
            value={search} onChange={event => setSearch(event.target.value)} />
          <button disabled={saving}>搜索</button>
          <button type="button" disabled={saving} onClick={() => setFilter({ ...filter })}>
            <RefreshCw size={16} aria-hidden />刷新
          </button>
        </form>
        <div className="muted">每 30 秒刷新。已启用、已就绪且最近 10 分钟通过验证、15 分钟内有活动的节点显示为在线。</div>
        {saving && <div role="status">正在提交…</div>}
        {writeError && <div role="alert" className="error">{writeError}</div>}
        {notice && <div role="status" className="notice">{notice}</div>}
        {listError && <div role="alert" className="error">{listError}{data && "，当前显示上次加载的结果。"}</div>}
        {!data && !listError && <div role="status" className="empty">正在加载节点…</div>}
        {data && (data.items.length === 0 ? (
          <div className="empty">{filter.q ? "没有匹配的节点或邀请" : "暂无节点或邀请"}</div>
        ) : (
          <div className="table-wrap" role="region" aria-label="节点与邀请列表" tabIndex={0}>
            <table>
              <thead>
                <tr><th>节点 / 邀请</th><th>状态</th><th>同步状态</th><th>版本提交</th><th>上次活动 / 验证</th><th>操作</th></tr>
              </thead>
              <tbody>
                {data.items.map(node => (
                  <tr key={node.id}>
                    <td>
                      <strong><bdi>{node.name}</bdi></strong>
                      {node.url && <div><bdi>{node.url}</bdi></div>}
                      <div className="mono muted">{node.invited ? "邀请" : "节点"} {node.id}</div>
                    </td>
                    <td><NodeStatus node={node} /></td>
                    <td>{node.invited ? "—" : (
                      <>
                        <div>{node.ready ? "已就绪" : "未就绪"}{node.phase && ` · ${node.phase}`}</div>
                        <div className="muted">游标 <span className="mono">{node.cursor}</span></div>
                      </>
                    )}</td>
                    <td className="mono"><span className="mobile-label">版本提交 </span>{node.commit ?? "—"}</td>
                    <td>{node.invited ? <>签发于 {when(node.createdAt)}</> : (
                      <>
                        <div>活动 {when(node.lastSeen)}</div>
                        <div className="muted">验证 {when(node.verifiedAt)}</div>
                      </>
                    )}</td>
                    <td>{node.pending || node.enabled ? (
                      <button className="danger small" aria-label={`撤销${node.invited ? "邀请" : "节点"} ${node.id}`}
                        disabled={saving || !!invitation || !!listError} onClick={() => void submit(node)}>撤销</button>
                    ) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
        {data && (
          <div className="pagination">
            <span>共 {data.total} 条 · 第 {data.page} / {pages} 页</span>
            <button disabled={saving || data.page <= 1} onClick={() => setFilter({ ...filter, page: data.page - 1 })}>上一页</button>
            <button disabled={saving || data.page >= pages} onClick={() => setFilter({ ...filter, page: data.page + 1 })}>下一页</button>
          </div>
        )}
      </section>
    </div>
  );
}
