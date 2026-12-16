import { ExternalLink, Globe2, Mail, RefreshCw, Server } from "lucide-react";
import { DataError, EmptyState } from "@/components/data-state";
import { Button } from "@/components/ui/button";
import { useApi } from "@/hooks/use-api";
import { isMirrorList } from "@/lib/api";
import { formatUpdated } from "@/lib/format";

const email = "Minnole@outlook.com";
const subject = encodeURIComponent("申请加入镜像列表");
const body = encodeURIComponent("拟使用的域名：\r\n服务器所在地区：\r\n镜像节点名称：");
const application = `mailto:${email}?subject=${subject}&body=${body}`;

export default function MirrorsPage() {
  const { data, error, loading, refresh } = useApi("/api/mirror/list", isMirrorList, 0);

  return (
    <section className="page-width page-section">
      <div className="page-header">
        <h1>镜像列表</h1>
        <p>以下镜像站由社区维护，点击节点即可在新窗口访问。</p>
      </div>

      <div className="surface-panel" aria-busy={loading}>
        <div className="surface-panel__head">
          <h2 className="surface-panel__title">
            <Globe2 className="size-4 text-[var(--brand)]" aria-hidden="true" />
            在线镜像{data && `（${data.mirrors.length}）`}
          </h2>
          <div className="flex flex-wrap items-center gap-3">
            {data && (
              <span className="surface-panel__meta">
                更新于 <time dateTime={data.updatedAt}>{formatUpdated(data.updatedAt)}</time>
              </span>
            )}
            {!error && (
              <Button variant="outline" size="sm" onClick={refresh} disabled={loading}>
                <RefreshCw aria-hidden="true" className={loading ? "motion-safe:animate-spin" : ""} />
                刷新
              </Button>
            )}
          </div>
        </div>
        {loading && <p role="status" className="py-12 text-center text-sm text-muted-foreground">正在加载镜像列表…</p>}
        {error && <DataError className="m-5" message={error} onRetry={refresh} />}
        {data && (data.mirrors.length === 0 ? (
          <EmptyState title="暂无在线镜像" description="可以稍后刷新列表，或继续使用主站。" />
        ) : (
          <ul className="divide-y divide-border">
            {data.mirrors.map(node => (
              <li key={node.id}>
                <a href={node.url} target="_blank" rel="noopener noreferrer"
                  className="flex items-center gap-3 bg-background px-5 py-4 transition-colors hover:bg-[var(--brand-soft)] focus-visible:-outline-offset-2 sm:gap-4 sm:px-6">
                  <span className="community-card__icon"><Server className="size-5" aria-hidden="true" /></span>
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <strong className="block text-[0.95rem]"><bdi>{node.name}</bdi></strong>
                    <span className="block text-sm text-muted-foreground">{node.url}</span>
                  </span>
                  <span className="hidden text-sm text-muted-foreground sm:inline">
                    最近活跃 <time dateTime={node.lastSeen}>{formatUpdated(node.lastSeen)}</time>
                  </span>
                  <ExternalLink className="size-4 shrink-0 text-[var(--brand)]" aria-hidden="true" />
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
