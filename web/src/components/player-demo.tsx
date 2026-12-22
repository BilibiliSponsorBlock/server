import { useCallback, useEffect, useRef, useState } from "react";
import {
  Clock3,
  FastForward,
  RotateCcw,
  Scissors,
  Users,
} from "lucide-react";
import { Skeleton } from "@/components/ui/badge";
import type { Overview } from "@/lib/api";
import { NKBE_URL } from "@/lib/api";
import { categoryColors, formatDuration, formatNumber } from "@/lib/format";

interface DemoSegment {
  id: string;
  category: "intro" | "sponsor" | "interaction" | "outro";
  label: string;
  start: number;
  end: number;
  color: string;
}

const DURATION = 600; // 10:00
const INITIAL_TIME = 168; // 02:48 — approaches sponsor quickly

const SEGMENTS: DemoSegment[] = [
  {
    id: "intro",
    category: "intro",
    label: "片头",
    start: 8,
    end: 34,
    color: categoryColors.intro,
  },
  {
    id: "sponsor",
    category: "sponsor",
    label: "恰饭广告",
    start: 192,
    end: 248,
    color: categoryColors.sponsor,
  },
  {
    id: "interaction",
    category: "interaction",
    label: "互动提醒",
    start: 400,
    end: 422,
    color: categoryColors.interaction,
  },
  {
    id: "outro",
    category: "outro",
    label: "片尾",
    start: 555,
    end: 600,
    color: categoryColors.outro,
  },
];

function formatClock(seconds: number) {
  const clamped = Math.max(0, Math.min(DURATION, Math.floor(seconds)));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function PlayerDemo({
  data,
  loading,
}: {
  data?: Overview;
  loading: boolean;
}) {
  const [time, setTime] = useState(INITIAL_TIME);
  const [activeSkip, setActiveSkip] = useState<DemoSegment | null>(null);
  const [toastVisible, setToastVisible] = useState(false);
  const [selectedId, setSelectedId] = useState<string>("sponsor");
  const rootRef = useRef<HTMLDivElement>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showSkipToast = useCallback((seg: DemoSegment) => {
    setActiveSkip(seg);
    setSelectedId(seg.id);
    setToastVisible(true);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastVisible(false);
    }, 3200);
  }, []);

  const replay = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setActiveSkip(null);
    setToastVisible(false);
    setSelectedId("sponsor");
    setTime(INITIAL_TIME);
  }, []);

  useEffect(() => {
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (reduced) {
      const sponsor = SEGMENTS[1];
      setTime(sponsor.end);
      setActiveSkip(sponsor);
      setToastVisible(true);
      return;
    }

    let inView = true;
    let visible = !document.hidden;
    let intervalId: number | null = null;

    const tick = () => {
      setTime((prev) => {
        const next = prev + 4;
        for (const seg of SEGMENTS) {
          if (prev < seg.start && next >= seg.start) {
            showSkipToast(seg);
            return seg.end >= DURATION ? INITIAL_TIME : seg.end;
          }
          if (next >= seg.start && next < seg.end) {
            showSkipToast(seg);
            return seg.end >= DURATION ? INITIAL_TIME : seg.end;
          }
        }
        return next >= DURATION ? INITIAL_TIME : next;
      });
    };

    const syncTimer = () => {
      const shouldRun = inView && visible;
      if (shouldRun && intervalId === null) {
        intervalId = window.setInterval(tick, 180);
      } else if (!shouldRun && intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };

    const onVisibilityChange = () => {
      visible = !document.hidden;
      syncTimer();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined" && rootRef.current) {
      observer = new IntersectionObserver(
        (entries) => {
          inView = entries.some((entry) => entry.isIntersecting);
          syncTimer();
        },
        { threshold: 0.05 },
      );
      observer.observe(rootRef.current);
    }

    syncTimer();

    return () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
      }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      observer?.disconnect();
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, [showSkipToast]);

  function previewSegment(seg: DemoSegment) {
    setSelectedId(seg.id);
    setTime(Math.max(0, seg.start - 14));
    setToastVisible(false);
  }

  function handleTrackClick(event: React.MouseEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = Math.max(
      0,
      Math.min(1, (event.clientX - rect.left) / rect.width),
    );
    const target = ratio * DURATION;
    const hit = SEGMENTS.find(
      (seg) => target >= seg.start && target < seg.end,
    );
    if (hit) {
      showSkipToast(hit);
      setTime(hit.end >= DURATION ? DURATION : hit.end);
    } else {
      setTime(target);
    }
  }

  const percent = (time / DURATION) * 100;

  const stats = [
    {
      label: "社区贡献者",
      icon: Users,
      value: data ? formatNumber(data.totals.contributors) : "—",
    },
    {
      label: "有效片段",
      icon: Scissors,
      value: data ? formatNumber(data.totals.segments) : "—",
    },
    {
      label: "累计跳过",
      icon: FastForward,
      value: data ? formatNumber(data.totals.skips) : "—",
    },
    {
      label: "累计节省时间",
      icon: Clock3,
      value: data ? formatDuration(data.totals.savedMs) : "—",
    },
  ];

  return (
    <div ref={rootRef} className="bsb-shot">
      <div className="demo-shell" role="region" aria-label="B 站播放器空降演示">
        <div className="demo-topbar">
          <span className="demo-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <a
            href={NKBE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="demo-bvid"
            title="nkbe.top"
          >
            bilibili.com/video/BV1NkBe7mD
          </a>
          <button type="button" className="demo-replay" onClick={replay}>
            <RotateCcw className="size-3" aria-hidden="true" />
            重播
          </button>
        </div>

        <div className="demo-stage">
          <div className="demo-screen">
            <div className="demo-screen__head">
              <span className="demo-status">
                <i
                  className="demo-status__dot"
                  data-skipped={toastVisible ? "true" : "false"}
                  aria-hidden="true"
                />
                {toastVisible && activeSkip
                  ? `已空降跳过「${activeSkip.label}」`
                  : "正在播放正片内容"}
              </span>
              <span>点击下方片段或进度条可体验空降</span>
            </div>

            <div
              className={`demo-toast ${toastVisible && activeSkip ? "visible" : ""}`}
              aria-live="polite"
            >
              {activeSkip && (
                <>
                  <span className="demo-toast__tag">{activeSkip.label}</span>
                  <span>
                    已自动跳过 · 省下{" "}
                    <strong>{activeSkip.end - activeSkip.start} 秒</strong>
                  </span>
                </>
              )}
            </div>

            <div className="demo-timeline-wrap">
              <div
                className="demo-track"
                onClick={handleTrackClick}
                role="presentation"
              >
                <div
                  className="demo-played"
                  style={{ width: `${percent}%` }}
                />
                {SEGMENTS.map((seg) => (
                  <div
                    key={seg.id}
                    className="demo-seg"
                    title={`${seg.label} (${formatClock(seg.start)} - ${formatClock(seg.end)})`}
                    style={{
                      left: `${(seg.start / DURATION) * 100}%`,
                      width: `${((seg.end - seg.start) / DURATION) * 100}%`,
                      backgroundColor: seg.color,
                    }}
                  />
                ))}
                <div
                  className="demo-playhead"
                  style={{ left: `${percent}%` }}
                />
              </div>

              <div className="demo-controls">
                <div className="demo-time">
                  <strong>{formatClock(time)}</strong> / {formatClock(DURATION)}
                </div>

                <div className="demo-legend">
                  {SEGMENTS.map((seg) => (
                    <button
                      key={seg.id}
                      type="button"
                      className={`demo-legend-btn ${selectedId === seg.id ? "active" : ""}`}
                      onClick={() => previewSegment(seg)}
                    >
                      <span
                        className="demo-legend-dot"
                        style={{ backgroundColor: seg.color }}
                        aria-hidden="true"
                      />
                      {seg.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="demo-stats" aria-label="全站累计数据" aria-busy={loading}>
          {stats.map(({ label, icon: Icon, value }) => (
            <div key={label} className="demo-stat">
              <div className="demo-stat__label">
                <Icon className="size-3.5 text-[var(--cyan)]" aria-hidden="true" />
                <span>{label}</span>
              </div>
              {loading && !data ? (
                <Skeleton className="mt-2 h-7 w-24 bg-white/10" />
              ) : (
                <div className="demo-stat__value">{value}</div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
