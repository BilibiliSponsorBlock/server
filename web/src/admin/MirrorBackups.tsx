import { useEffect, useState } from "react";
import { ChevronDown, DatabaseBackup, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api } from "./api";
import { ConfirmDialog, Feedback, Loading, Pager, StatusBadge, type Confirmation } from "./shared";

const uploadLabels = {
  disabled: "未启用", unknown: "无上传记录", uploading: "上传中", uploaded: "已上传", failed: "上传失败",
};

type Snapshot = {
  id: string; created: string; cursor: string | null; businessBytes: number; internalBytes: number;
  complete: boolean; s3: keyof typeof uploadLabels;
};
type Backups = {
  enabled: boolean; s3Enabled: boolean; available: boolean; busy: boolean;
  current: Snapshot | null; items: Snapshot[]; page: number; hasMore: boolean;
  job: { state: "" | "running" | "uploading" | "done" | "failed" | "partial" | "cleanupFailed"; started?: string; finished?: string };
};

function size(bytes: number) {
  if (!bytes) return "缺失或不可读";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const unit = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** unit).toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

function SnapshotRow({ snapshot: s }: { snapshot: Snapshot }) {
  return <div className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm tabular-nums">
    <div className="min-w-0 space-y-1 wrap-anywhere">
      <div className="font-medium">{new Date(s.created).toLocaleString("zh-CN", { hour12: false })} · 游标 {s.cursor ?? "—"}</div>
      <div className="font-mono text-xs text-muted-foreground">{s.id}</div>
    </div>
    <div className="text-xs leading-5 text-muted-foreground">
      <div>业务快照 · {size(s.businessBytes)}</div>
      <div>完整备份 · {size(s.internalBytes)}</div>
    </div>
    <div className="flex flex-wrap gap-2">
      <StatusBadge tone={s.complete ? "good" : "bad"}>{s.complete ? "本地文件齐全" : "本地文件不全"}</StatusBadge>
      <StatusBadge tone={s.s3 === "uploaded" ? "good" : s.s3 === "failed" ? "bad" : s.s3 === "uploading" ? "warn" : "neutral"}>
        S3 · {uploadLabels[s.s3]}
      </StatusBadge>
    </div>
  </div>;
}

function BackupJob({ job }: { job: Backups["job"] }) {
  if (!job.state) return null;
  if (job.state === "running") return <Loading>正在生成本地备份和镜像快照…</Loading>;
  if (job.state === "uploading") return <Loading>本地快照已发布，正在加密并上传完整备份到 S3…</Loading>;
  const message = {
    done: "备份任务已完成。",
    failed: "快照生成失败，请检查主站日志和磁盘空间。",
    partial: "本地快照已发布，S3 备份失败。请检查主站日志和上传配置。",
    cleanupFailed: "S3 上传已完成，临时文件清理失败，请检查主站日志。",
  }[job.state];
  return <Feedback kind={job.state === "done" ? "success" : "error"}>
    {job.finished && `${new Date(job.finished).toLocaleString("zh-CN", { hour12: false })} · `}{message}
  </Feedback>;
}

export function MirrorBackups() {
  const [data, setData] = useState<Backups>();
  const [query, setQuery] = useState({ page: 1 });
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);

  useEffect(() => {
    if (submitting) return;
    const controller = new AbortController();
    let timer: number;
    async function load() {
      let delay = 30_000;
      try {
        const next = await api<Backups>(`backups?page=${query.page}`, undefined, controller.signal);
        if (controller.signal.aborted) return;
        if (next.busy) delay = 2_000;
        setData(next);
        setError("");
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "读取备份失败");
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          timer = window.setTimeout(load, delay);
        }
      }
    }
    setLoading(true);
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [query, submitting]);

  async function start() {
    setSubmitting(true);
    setWriteError("");
    try {
      await api("backup", {});
      setQuery({ page: 1 });
    } catch (e) {
      setWriteError(e instanceof Error ? e.message : "请求失败，请刷新确认任务状态");
    } finally {
      setLoading(true);
      setSubmitting(false);
    }
  }

  const action = data?.s3Enabled ? "立即备份到本地和 S3" : "仅备份到本地";
  return <Card>
    <ConfirmDialog request={confirmation} close={() => setConfirmation(null)} />
    <CardHeader className="pb-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>镜像备份</CardTitle>
          {data && <StatusBadge tone={!data.enabled ? "neutral" : data.available ? "good" : "warn"}>
            {!data.enabled ? "镜像未启用" : data.available ? "当前快照可用" : data.current ? "当前快照不可用" : "暂无有效快照"}
          </StatusBadge>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={loading || submitting} onClick={() => { setWriteError(""); setQuery({ ...query }); }}>
            <RefreshCw />刷新
          </Button>
          {data?.enabled && <Button size="sm" disabled={loading || submitting || data.busy || !!error} onClick={() => setConfirmation({
            action,
            description: `将立即导出数据库并发布新的镜像快照，期间会占用数据库和磁盘资源。${data.s3Enabled ? "完整备份将加密上传至主站配置的 S3。" : "S3 未启用，本次只保存在主站本地。"}任务在后台执行，离开页面不会中断。`,
            confirm: () => void start(),
          })}><DatabaseBackup />{action}</Button>}
        </div>
      </div>
    </CardHeader>
    <CardContent className="space-y-3">
      {error && <Feedback kind="error">{error}{data && "，当前显示上次读取的结果。"}</Feedback>}
      {writeError && <Feedback kind="error">{writeError}</Feedback>}
      {!data && !error && <Loading>正在读取镜像备份…</Loading>}
      {data && !data.enabled && <CardDescription>请在生产主站启用 mirror.enabled 后生成镜像快照。</CardDescription>}
      {data?.enabled && <>
        <CardDescription>{data.s3Enabled ? "主站本地保留业务快照和完整备份，完整备份加密上传至 S3。" : "S3 未启用。请同时开启 dumpDatabase.enabled 和 dumpDatabase.s3Upload.enabled 并配置上传参数。"}</CardDescription>
        {submitting ? <Loading>正在提交备份任务…</Loading> : <BackupJob job={data.job} />}
        {data.current && <div className="border-t"><SnapshotRow snapshot={data.current} /></div>}
        {data.current && !data.available && <Feedback kind="error">当前快照已失效或业务文件异常，新镜像初始化需要重新生成快照。</Feedback>}
        {(data.items.length > 0 || data.page > 1) && <div className="border-t pt-2">
          <Button variant="ghost" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            <ChevronDown className={expanded ? "rotate-180" : undefined} />历史备份
          </Button>
          {expanded && <div className="divide-y">
            {data.items.map(snapshot => <SnapshotRow key={snapshot.id} snapshot={snapshot} />)}
            {(data.hasMore || data.page > 1) && <Pager page={data.page} hasMore={data.hasMore} busy={loading || submitting} onPage={page => setQuery({ page })}>第 {data.page} 页</Pager>}
          </div>}
        </div>}
      </>}
    </CardContent>
  </Card>;
}
