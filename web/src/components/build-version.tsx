export type BuildInfo = { version?: string | null; commit?: string | null };

export function BuildVersion({ version, commit }: BuildInfo) {
  const value = version || commit;
  if (!value || value === "unknown") return <>—</>;
  const label = value === commit && /^[0-9a-f]{40,64}$/i.test(value) ? value.slice(0, 7) : value;
  return <bdi className="font-mono [overflow-wrap:anywhere]" title={commit || undefined}>{label}</bdi>;
}
