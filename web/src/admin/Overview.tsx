import { useEffect, useState, type ReactNode } from "react";
import { ArrowUpRight, CheckCircle2, CircleAlert, Clock3, RefreshCw, Server } from "lucide-react";
import { api } from "./api";

type Status = {
  role: "mirror" | "primary"; enabled: boolean; ready: boolean; syncing: boolean; phase: string;
  error: string | null; lastSuccess: string | null; cursor: string | null; highWater: string | null;
  commit: string; started: string; nodeID: string; name?: string; upstream?: string; epoch?: string;
  pending: number; intervalMs: number; downloaded: number; downloadSize: number;
  published?: string; nodes?: { online: number; enabled: number };
  snapshot?: { created: string | null; cursor: string | null }; backingUp?: boolean;
};

function when(s?: string | null) {
  return s ? new Date(s).toLocaleString("zh-CN", { hour12: false }) : "—";
}

function Metric({ label, children, note }: { label: string; children: ReactNode; note: string }) {
  return <div className="metric"><span>{label}</span><strong>{children}</strong><small>{note}</small></div>;
}

function MirrorProgress({ data }: { data: Status }) {
  const cursor = data.cursor, high = data.highWater;
  const measured = cursor != null && high != null && /^\d+$/.test(cursor) && /^\d+$/.test(high) && BigInt(high) >= BigInt(cursor);
  const lag = measured ? BigInt(high!) - BigInt(cursor!) : null;
  const downloading = data.downloadSize > 0;
  const progress = downloading ? Math.min(100, Math.floor(100 * data.downloaded / data.downloadSize))
    : !measured ? null : high === "0" ? 100 : Number(BigInt(cursor!) * 100n / BigInt(high!));
  const phase = downloading ? "下载快照" : data.error && !data.syncing ? "等待重试" : data.syncing && measured ? "追赶增量" : data.phase === "restoring" ? "校验与恢复快照" : data.syncing ? "同步中" : data.ready ? "已就绪" : "初始化中";
  return <>
    <div className="metrics">
      <Metric label="本地游标" note="已应用到本地的序列号">{cursor ?? "—"}</Metric>
      <Metric label="上游高水位" note="最近一次收到的目标序列号">{high ?? "—"}</Metric>
      <Metric label="待同步增量" note="上游高水位与本地游标之差">{lag?.toString() ?? "—"}</Metric>
    </div>
    <section className="panel stack">
      <div className="split"><h2>上游同步</h2><span className="badge">{phase}</span></div>
      {progress !== null ? <div>
        <div className="split"><span>{downloading ? `${(data.downloaded / 1048576).toFixed(1)} / ${(data.downloadSize / 1048576).toFixed(1)} MiB` : "游标进度"}</span><strong>{progress}%</strong></div>
        <progress aria-label={downloading ? "快照下载进度" : "游标进度"} value={progress} max="100" />
      </div> : <div className="muted">收到上游快照或增量游标后显示进度。</div>}
      <dl><dt>上游地址</dt><dd>{data.upstream}</dd><dt>最近同步成功</dt><dd>{when(data.lastSuccess)}</dd>
        <dt>同步周期</dt><dd>{data.intervalMs / 1000} 秒</dd><dt>待确认写入</dt><dd>{data.pending} 条</dd>
        <dt>复制代次</dt><dd className="mono">{data.epoch || "—"}</dd></dl>
    </section>
  </>;
}

function PrimaryOverview({ data }: { data: Status }) {
  return <>
    <div className="metrics">
      <Metric label="在线镜像 / 已启用" note="按最近验证和活动时间判断">{data.enabled ? `${data.nodes?.online} / ${data.nodes?.enabled}` : "未启用"}</Metric>
      <Metric label="发布游标" note="主站已发布的增量序列号">{(data.enabled && data.published) || "—"}</Metric>
      <Metric label="快照游标" note={data.backingUp ? "正在生成快照" : `最近生成：${when(data.snapshot?.created)}`}>{(data.enabled && data.snapshot?.cursor) || "—"}</Metric>
    </div>
    {!data.enabled && <div className="notice">主站未开启镜像同步。可管理邀请，但需启用 mirror.enabled 并生成快照后镜像才能同步。</div>}
    <div className="shortcuts">{[["videos", "搜索与管理视频片段"], ["users", "管理用户权限"], ["nodes", "查看节点与签发邀请"]].map(([path, label]) => <a key={path} href={`/admin/${path}`}>{label}<ArrowUpRight size={17} /></a>)}</div>
  </>;
}

export function Overview({ mirror }: { mirror: boolean }) {
  const [data, setData] = useState<Status>();
  const [error, setError] = useState("");
  const [requested, setRequested] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function load() {
      let delay = 15000;
      try {
        const next = await api<Status>("overview", undefined, controller.signal);
        if (controller.signal.aborted) return;
        setData(next);
        setError("");
        if (next.syncing || !next.ready) delay = 3000;
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "状态读取失败");
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(load, delay);
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [revision]);
  async function sync() {
    setRequested(true);
    try { await api("sync", {}); }
    catch (e) { setError(e instanceof Error ? e.message : "同步请求失败"); setRequested(false); return; }
    window.setTimeout(() => { setRequested(false); setRevision(v => v + 1); }, 1500);
  }
  return <div className="stack">
    <div className="split">
      {data ? <span className={`badge ${data.error ? "bad" : data.ready ? "good" : "warn"}`}>
        {data.error ? <CircleAlert /> : data.ready ? <CheckCircle2 /> : <Clock3 />}
        {data.error ? "最近任务异常" : data.ready ? "服务已就绪" : "等待同步"}</span> : <span role="status">{error ? "未获取到状态" : "正在读取状态…"}</span>}
      <div className="toolbar">
        <button onClick={() => setRevision(v => v + 1)}><RefreshCw size={15} />刷新状态</button>
        {mirror && <button className="primary" disabled={requested || data?.syncing} onClick={sync}>{requested ? "已请求同步" : data?.syncing ? "同步中" : "立即同步"}</button>}
      </div>
    </div>
    {error && <div className="error" role="alert">{error}{data && "，当前为上次成功读取的状态。"}</div>}
    {data?.error && <div className="error" role="alert">{data.error}</div>}
    {data && <>
      {mirror ? <MirrorProgress data={data} /> : <PrimaryOverview data={data} />}
      <section className="panel stack"><h2><Server size={18} />本机信息</h2>
        <dl><dt>站点</dt><dd>{mirror ? data.name : "主站"}</dd><dt>版本提交</dt><dd className="mono">{data.commit}</dd>
          {data.nodeID && <><dt>节点 ID</dt><dd className="mono">{data.nodeID}</dd></>}
          <dt>启动时间</dt><dd>{when(data.started)}</dd></dl>
      </section>
    </>}
  </div>;
}
