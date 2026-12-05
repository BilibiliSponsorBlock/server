import { Users, Scissors, FastForward, Clock3 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/badge";
import { formatDuration, formatNumber } from "@/lib/format";
import type { Overview } from "@/lib/api";
export function StatsGrid({ data, loading }: { data?: Overview; loading: boolean }) {
  const items = [
    { label: "社区贡献者", icon: Users, value: data && formatNumber(data.totals.contributors), note: "让每一次标记都有意义" },
    { label: "已标记片段", icon: Scissors, value: data && formatNumber(data.totals.segments), note: "一起完善视频观看体验" },
    { label: "累计跳过次数", icon: FastForward, value: data && formatNumber(data.totals.skips), note: "少一点等待，多一点精彩" },
    { label: "累计节省时间", icon: Clock3, value: data && formatDuration(data.totals.savedMs), note: "把时间留给真正喜欢的事" },
  ];
  return <div className="stats-grid" aria-busy={loading}>{items.map(({ icon: Icon, ...item }) => <Card key={item.label} className="stat-card"><div className="stat-top"><span>{item.label}</span><Icon size={17} aria-hidden="true" /></div>{loading && !data ? <Skeleton className="my-4 h-9 w-32" /> : <div className="stat-value">{item.value ?? "—"}</div>}<p>{item.note}</p></Card>)}</div>;
}
