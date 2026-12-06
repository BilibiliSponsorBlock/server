import { Clock3, FastForward, Scissors, Users } from "lucide-react";
import { Skeleton } from "@/components/ui/badge";
import type { Overview } from "@/lib/api";
import { formatDuration, formatNumber } from "@/lib/format";

export function StatsGrid({
  data,
  loading,
}: {
  data?: Overview;
  loading: boolean;
}) {
  const items = [
    {
      label: "社区贡献者",
      icon: Users,
      value: data && formatNumber(data.totals.contributors),
      note: "参与标记公开片段的观众",
    },
    {
      label: "已标记片段",
      icon: Scissors,
      value: data && formatNumber(data.totals.segments),
      note: "当前公开生效的片段总数",
    },
    {
      label: "累计跳过次数",
      icon: FastForward,
      value: data && formatNumber(data.totals.skips),
      note: "社区累计自动空降次数",
    },
    {
      label: "累计节省时间",
      icon: Clock3,
      value: data && formatDuration(data.totals.savedMs),
      note: "为大家省下的总观看时长",
    },
  ];

  return (
    <div className="stats-grid" aria-busy={loading}>
      {items.map(({ icon: Icon, label, value, note }) => (
        <div key={label} className="stat-card">
          <div className="stat-top">
            <span>{label}</span>
            <Icon className="size-4" aria-hidden="true" />
          </div>
          {loading && !data ? (
            <Skeleton className="my-3 h-8 w-28" />
          ) : (
            <div className="stat-value">{value ?? "—"}</div>
          )}
          <p className="stat-note">{note}</p>
        </div>
      ))}
    </div>
  );
}
