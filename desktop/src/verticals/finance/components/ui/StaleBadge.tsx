/** 旧快照标记：后端明确标记 stale 时在界面上给出简短提示，不展开长段说明 */
export function StaleBadge({ at, reason, label = "旧快照" }: { at?: string | null; reason?: string | null; label?: string }) {
  const when = at ? at.slice(0, 16).replace("T", " ") : "";
  return (
    <span
      role="status"
      className="inline-flex items-center rounded border border-warning/40 px-1.5 text-[11px] text-warning"
      title={reason || undefined}
    >
      {label}{when ? ` ${when}` : ""}
    </span>
  );
}
