import { useEffect, useRef, useState } from "react";
import { ExternalLink, Gauge, Globe2, LoaderCircle, Mail, RefreshCw, Server } from "lucide-react";
import { BuildVersion } from "@/components/build-version";
import { DataError, EmptyState } from "@/components/data-state";
import { Button } from "@/components/ui/button";
import { useApi } from "@/hooks/use-api";
import { isMirrorList } from "@/lib/api";
import { formatUpdated } from "@/lib/format";

const email = "Minnole@outlook.com";
const subject = encodeURIComponent("申请加入镜像列表");
const body = encodeURIComponent("拟使用的域名：\r\n服务器所在地区：\r\n镜像节点名称：");
const application = `mailto:${email}?subject=${subject}&body=${body}`;

type Measurement = number | "超时" | "未就绪" | "连接失败";

async function measure(origin: string, signal: AbortSignal): Promise<Measurement> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort);
  const timeout = window.setTimeout(abort, 5_000);
  try {
    const start = performance.now();
    const response = await fetch(new URL("/api/ready", origin), {
      signal: controller.signal,
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
    return response.status === 200 ? Math.max(1, Math.round(performance.now() - start)) : "未就绪";
  } catch {
    return controller.signal.aborted ? "超时" : "连接失败";
  } finally {
    window.clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

function latency(value?: Measurement) {
  return typeof value === "number" ? value : Infinity;
}

function Latency({ value }: { value?: Measurement }) {
  return (
    <span className="min-w-16 shrink-0 text-right text-sm font-medium tabular-nums">
      {typeof value === "number" ? `${value} ms` : (
        <span className="text-muted-foreground">{value ?? "测试中…"}</span>
      )}
    </span>
  );
}

export default function MirrorsPage() {
  const { data, error, loading, refresh } = useApi("/api/mirror/list", isMirrorList, 0);
  const [results, setResults] = useState<Map<string, Measurement> | null>(null);
  const batch = useRef<AbortController | null>(null);
  const nodes = data?.mirrors ?? [];
  const primaryCount = nodes.filter(node => node.type === "primary").length;
  const testing = results !== null && results.size < nodes.length;
  const ordered = results && !testing
    ? [...nodes].sort((a, b) => latency(results.get(a.id)) - latency(results.get(b.id)))
    : nodes;

  useEffect(() => () => batch.current?.abort(), []);

  async function testAll() {
    if (batch.current || !nodes.length) return;
    const controller = new AbortController();
    batch.current = controller;
    const queue = nodes.values();
    const measured = new Map<string, Measurement>();
    setResults(new Map());
    async function worker() {
      for (const node of queue) {
        const result = await measure(node.url, controller.signal);
        if (controller.signal.aborted) return;
        measured.set(node.id, result);
        setResults(new Map(measured));
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, nodes.length) }, worker));
    batch.current = null;
  }

  function reload() {
    setResults(null);
    refresh();
  }

  return (
    <section className="page-width page-section">
      <div className="page-header">
        <h1>镜像列表</h1>
        <p>点击地址访问站点，或一键测试当前网络到各主站和镜像的延迟。</p>
      </div>

      <div className="surface-panel" aria-busy={loading}>
        <div className="surface-panel__head">
          <div>
            <h2 className="surface-panel__title">
              <Globe2 className="size-4 text-[var(--brand)]" aria-hidden="true" />
              {data ? `主站地址 ${primaryCount} · 在线镜像 ${nodes.length - primaryCount}` : "主站与在线镜像"}
            </h2>
            <p className="surface-panel__meta mt-1" role="status">
              {testing ? `正在测试，已完成 ${results.size} / ${nodes.length}` : results ? (
                [...results.values()].some(value => typeof value === "number")
                  ? "已按延迟从低到高排序"
                  : "没有站点通过测试，请检查网络后重试。"
              ) : data && <time dateTime={data.updatedAt}>更新于 {formatUpdated(data.updatedAt)}</time>}
            </p>
          </div>
          {!error && (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={reload} disabled={loading || testing}>
                <RefreshCw aria-hidden="true" className={loading ? "motion-safe:animate-spin" : ""} />
                刷新
              </Button>
              <Button size="sm" onClick={testAll} disabled={loading || testing || !nodes.length}
                className="bg-[var(--cta-bg)] text-[var(--cta-text)] hover:bg-[var(--cta-hover)]">
                {testing ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" /> : <Gauge aria-hidden="true" />}
                {testing ? "测试中…" : results ? "重新测试" : "一键测试"}
              </Button>
            </div>
          )}
        </div>
        {loading && <p role="status" className="py-12 text-center text-sm text-muted-foreground">正在加载镜像列表…</p>}
        {error && <DataError className="m-5" message={error} onRetry={refresh} />}
        {data && (data.mirrors.length === 0 ? (
          <EmptyState title="暂无在线镜像" description="可以稍后刷新列表，或继续使用主站。" />
        ) : (
          <ul className="divide-y divide-border">
            {ordered.map(node => (
              <li key={node.id}>
                <a href={node.url} target="_blank" rel="noopener noreferrer"
                  className="flex items-center gap-2 bg-background px-3 py-4 transition-colors hover:bg-[var(--brand-soft)] focus-visible:-outline-offset-2 sm:gap-4 sm:px-6">
                  <span className="community-card__icon">
                    {node.type === "primary" ? <Globe2 className="size-5 text-[var(--brand)]" aria-hidden="true" /> : <Server className="size-5" aria-hidden="true" />}
                  </span>
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <span className="flex flex-wrap items-baseline gap-x-2">
                      <strong className="text-[0.95rem]"><bdi>{node.name}</bdi></strong>
                      <span className="text-xs text-muted-foreground">版本 <BuildVersion version={node.version} commit={node.commit} /></span>
                    </span>
                    <span className="block text-sm text-muted-foreground">{node.url}</span>
                  </span>
                  {node.type !== "primary" && (
                    <span className="hidden text-sm text-muted-foreground sm:inline">
                      最近活跃 <time dateTime={node.lastSeen}>{formatUpdated(node.lastSeen)}</time>
                    </span>
                  )}
                  {results && <Latency value={results.get(node.id)} />}
                  <ExternalLink className="hidden size-4 shrink-0 text-[var(--brand)] sm:block" aria-hidden="true" />
                </a>
              </li>
            ))}
          </ul>
        ))}
      </div>

      <section className="action-banner">
        <div className="min-w-0">
          <h2 className="text-2xl">申请加入镜像列表</h2>
          <p>
            请发邮件至 <a className="font-semibold text-foreground underline underline-offset-4" href={application}>{email}</a>，
            写明拟使用的域名、服务器所在地区和镜像节点名称（用于区分节点）即可。
          </p>
          <a
            href="https://github.com/BilibiliSponsorBlock/server/#mirror-%E9%95%9C%E5%83%8F%E8%8A%82%E7%82%B9"
            target="_blank"
            rel="noopener noreferrer"
            className="mt-3 inline-flex items-center gap-1.5 text-sm font-semibold underline underline-offset-4"
          >
            查看镜像节点部署说明
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
        </div>
        <a href={application} className="bsb-btn bsb-btn--primary">
          <Mail className="size-4" aria-hidden="true" />
          撰写申请邮件
        </a>
      </section>
    </section>
  );
}
