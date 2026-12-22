const integerFormatter = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 0,
});

const updatedFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const dateTimeShortFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  dateStyle: "medium",
  timeStyle: "short",
});

export const formatNumber = (value: number) => integerFormatter.format(value);

export function compactNumber(value: number) {
  if (value >= 1e8) return `${Number((value / 1e8).toFixed(1))} 亿`;
  if (value >= 1e4) return `${Number((value / 1e4).toFixed(1))} 万`;
  return formatNumber(value);
}

export function formatDuration(ms: number) {
  if (ms >= 365 * 86400000) return `${Number((ms / (365 * 86400000)).toFixed(1))} 年`;
  if (ms >= 86400000) return `${Number((ms / 86400000).toFixed(1))} 天`;
  if (ms >= 3600000) return `${Number((ms / 3600000).toFixed(1))} 小时`;
  if (ms >= 60000) return `${Number((ms / 60000).toFixed(1))} 分钟`;
  return `${Number((ms / 1000).toFixed(1))} 秒`;
}

export function formatUpdated(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? updatedFormatter.format(date) : "";
}

export function formatDateTime(value: string | number) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? dateTimeFormatter.format(date) : "";
}

export function formatDateTimeShort(value: string | number) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? dateTimeShortFormatter.format(date) : "";
}

export const categoryNames: Record<string, string> = {
  sponsor: "恰饭广告",
  selfpromo: "自我推广",
  exclusive_access: "专享内容",
  interaction: "互动提醒",
  intro: "片头",
  outro: "片尾",
  preview: "预告 / 回顾",
  music_offtopic: "音乐间隙",
  filler: "填充内容",
  poi_highlight: "精彩时刻",
  padding: "填充画面",
  jumpscare: "惊吓内容",
  aigc: "AIGC 内容",
};

export const categoryColors: Record<string, string> = {
  sponsor: "#00d400",
  selfpromo: "#e5c800",
  exclusive_access: "#008a5c",
  interaction: "#cc00ff",
  intro: "#00c8d6",
  outro: "#3b5bfd",
  preview: "#008fd6",
  music_offtopic: "#ff9900",
  filler: "#7300ff",
  poi_highlight: "#ff1684",
  padding: "#8e8899",
  jumpscare: "#e53935",
  aigc: "#6d7d8c",
};
