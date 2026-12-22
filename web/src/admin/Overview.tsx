import { pollVisible } from "./poll";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, CheckCircle2, CircleAlert, Clock3, RefreshCw, Server } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { formatDateTime } from "@/lib/format";
import { Feedback, Loading, StatusBadge } from "./shared";
import { api } from "./api";

type Status = {
  role: "mirror" | "primary"; enabled: boolean; ready: boolean; syncing: boolean; phase: string;
  error: string | null; lastSuccess: string | null; cursor: string | null; highWater: string | null;
  version?: string; commit: string; started: string; nodeID: string; name?: string; upstream?: string; epoch?: string;
  intervalMs: number; downloaded: number; downloadSize: number;
  uploads?: { queued: number; capacity: number; batches: number; events: number; failed: number; rejected: number; durationMs: number; lastSuccess: number };
  lastViewTxMs?: number; lastWriteTxMs?: number;
  published?: string; nodes?: { online: number; enabled: number };
  snapshot?: { created: string | null; cursor: string | null }; backingUp?: boolean;
};

function when(s?: string | null) {
  return s ? formatDateTime(s) || "—" : "—";
}

function Metric({ label, children, note }: { label: string; children: ReactNode; note: string }) {
  return <Card className="min-w-0 shadow-xs">
    <CardHeader className="grid grid-cols-[auto_1fr] items-center gap-2 p-4 sm:flex sm:items-start sm:p-5">
      <CardDescription>{label}</CardDescription>
      <CardTitle className="text-right text-xl tabular-nums wrap-anywhere sm:text-left lg:text-2xl">{children}</CardTitle>
      <CardDescription className="col-span-2 text-xs">{note}</CardDescription>
    </CardHeader>
  </Card>;
}

function MirrorProgress({ data }: { data: Status }) {
  const uploads = data.uploads;
  const cursor = data.cursor, high = data.highWater;
  const measured = cursor != null && high != null && /^\d+$/.test(cursor) && /^\d+$/.test(high) && BigInt(high) >= BigInt(cursor);
  const lag = measured ? BigInt(high!) - BigInt(cursor!) : null;
  const downloading = data.downloadSize > 0;
  const progress = downloading ? Math.min(100, Math.floor(100 * data.downloaded / data.downloadSize))
    : !measured ? null : high === "0" ? 100 : Number(BigInt(cursor!) * 100n / BigInt(high!));
  const phase = downloading ? "下载快照" : data.error && !data.syncing ? "等待重试" : data.syncing && measured ? "追赶增量" : data.phase === "restoring" ? "校验与恢复快照" : data.syncing ? "同步中" : data.ready ? "已就绪" : "初始化中";
  return <>
    <div className="grid gap-3 sm:grid-cols-3">
      <Metric label="本地游标" note="已应用到本地的序列号">{cursor ?? "—"}</Metric>
      <Metric label="上游高水位" note="最近一次收到的目标序列号">{high ?? "—"}</Metric>
      <Metric label="待同步增量" note="上游高水位与本地游标之差">{lag?.toString() ?? "—"}</Metric>
    </div>
    <Card>
      <CardHeader className="flex-row items-center justify-between">
        <CardTitle>上游同步</CardTitle><StatusBadge>{phase}</StatusBadge>
      </CardHeader>
      <CardContent className="space-y-5">
        {progress !== null ? <div className="space-y-2">
          <div className="flex justify-between text-sm tabular-nums">
            <span>{downloading ? `${(data.downloaded / 1048576).toFixed(1)} / ${(data.downloadSize / 1048576).toFixed(1)} MiB` : "游标进度"}</span>
            <strong>{progress}%</strong>
          </div>
          <Progress aria-label={downloading ? "快照下载进度" : "游标进度"} value={progress} className="[&_[data-slot=progress-indicator]]:bg-sync" />
        </div> : <CardDescription>收到上游快照或增量游标后显示进度。</CardDescription>}
        <dl className="info-grid">
          <dt>上游地址</dt><dd>{data.upstream}</dd>
          <dt>最近同步成功</dt><dd>{when(data.lastSuccess)}</dd>
          <dt>同步周期</dt><dd>{data.intervalMs / 1000} 秒</dd>
          {uploads && <>
            <dt>跳过上报队列</dt><dd>{uploads.queued} / {uploads.capacity} 条</dd>
            <dt>平均批次大小</dt><dd>{uploads.batches ? `${(uploads.events / uploads.batches).toFixed(1)} 条` : "—"}</dd>
            <dt>最近上报耗时</dt><dd>{uploads.batches ? `${uploads.durationMs} ms` : "—"}</dd>
            <dt>失败批次 / 队满拒绝</dt><dd>{uploads.failed} 批 / {uploads.rejected} 条</dd>
            <dt>最近上报成功</dt><dd>{uploads.lastSuccess ? when(new Date(uploads.lastSuccess).toISOString()) : "—"}</dd>
          </>}
          <dt>复制代次</dt><dd className="font-mono">{data.epoch || "—"}</dd>
        </dl>
      </CardContent>
    </Card>
  </>;
}

function PrimaryOverview({ data }: { data: Status }) {
  return <>
    <div className="grid gap-3 sm:grid-cols-3">
      <Metric label="在线镜像 / 已启用" note="按最近验证和活动时间判断">{data.enabled ? `${data.nodes?.online} / ${data.nodes?.enabled}` : "未启用"}</Metric>
      <Metric label="发布游标" note="主站已发布的增量序列号">{(data.enabled && data.published) || "—"}</Metric>
      <Metric label="快照游标" note={data.backingUp ? "正在生成快照" : `最近生成：${when(data.snapshot?.created)}`}>{(data.enabled && data.snapshot?.cursor) || "—"}</Metric>
    </div>
    {!data.enabled && <Feedback>主站未开启镜像同步。可管理邀请，但需启用 mirror.enabled 并生成快照后镜像才能同步。</Feedback>}
    <div className="grid gap-3 sm:grid-cols-3">
      {[["videos", "搜索与管理视频片段"], ["users", "管理用户权限"], ["nodes", "查看节点与签发邀请"]].map(([path, label]) =>
        <Button key={path} variant="outline" className="h-12 justify-between" asChild>
          <Link to={`/${path}`}>{label}<ArrowUpRight /></Link>
        </Button>)}
    </div>
  </>;
}

export function Overview({ mirror }: { mirror: boolean }) {
  const [data, setData] = useState<Status>();
  const [error, setError] = useState("");
  const [requested, setRequested] = useState(false);
  const [revision, setRevision] = useState(0);
  const syncTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return pollVisible(async signal => {
      try {
        const next = await api<Status>("overview", undefined, signal);
        if (signal.aborted) return;
        setData(next);
        setError("");
        if (next.syncing || !next.ready) return 3_000;
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : "状态读取失败");
      }
      return 15_000;
    });
  }, [revision]);
  useEffect(() => () => {
    if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current);
  }, []);
  async function sync() {
    setRequested(true);
    try { await api("sync", {}); }
    catch (e) { setError(e instanceof Error ? e.message : "同步请求失败"); setRequested(false); return; }
    if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = null;
      setRequested(false);
      setRevision(v => v + 1);
    }, 1500);
  }
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      {data ? <StatusBadge tone={data.error ? "bad" : data.ready ? "good" : "warn"}>
        {data.error ? <CircleAlert /> : data.ready ? <CheckCircle2 /> : <Clock3 />}
        {data.error ? "最近任务异常" : data.ready ? "服务已就绪" : "等待同步"}
      </StatusBadge> : !error && <Loading>正在读取状态…</Loading>}
      <div className="flex gap-2">
        <Button variant="outline" size="sm" onClick={() => setRevision(v => v + 1)}><RefreshCw />刷新状态</Button>
        {mirror && <Button size="sm" disabled={requested || data?.syncing} onClick={sync}>{requested ? "已请求同步" : data?.syncing ? "同步中" : "立即同步"}</Button>}
      </div>
    </div>
    {error && <Feedback kind="error">{error}{data && "，当前为上次成功读取的状态。"}</Feedback>}
    {data?.error && <Feedback kind="error">{data.error}</Feedback>}
    {data && <>
      {mirror ? <MirrorProgress data={data} /> : <PrimaryOverview data={data} />}
      <Card>
        <CardHeader><CardTitle className="flex items-center gap-2"><Server className="size-4" />本机信息</CardTitle></CardHeader>
        <CardContent>
          <dl className="info-grid">
            <dt>站点</dt><dd>{mirror ? data.name : "主站"}</dd>
            <dt>服务端版本</dt><dd className="font-mono">{data.version || data.commit}</dd>
            {data.version && data.version !== data.commit && <><dt>提交号</dt><dd className="font-mono">{data.commit}</dd></>}
            {data.nodeID && <><dt>节点 ID</dt><dd className="font-mono">{data.nodeID}</dd></>}
            {!mirror && data.enabled && <>
              <dt>镜像统计事务</dt><dd>最近一次 {data.lastViewTxMs ?? 0} ms</dd>
              <dt>镜像写入事务</dt><dd>最近一次 {data.lastWriteTxMs ?? 0} ms</dd>
            </>}
            <dt>启动时间</dt><dd>{when(data.started)}</dd>
          </dl>
        </CardContent>
      </Card>
    </>}
  </div>;
}
