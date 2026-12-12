export type StatusTone = 'active' | 'waiting' | 'stopped' | 'done' | 'error' | 'quiet'

export function StatusBadge({ label, tone }: { label: string; tone: StatusTone }) {
  return <span className="pipa-status-badge" data-tone={tone}><span aria-hidden="true" className="pipa-status-indicator" /><span className="pipa-status-label">{label}</span></span>
}

export function AttentionDot({ label }: { label: string }) {
  return <span aria-label={label} role="img" title={label} className="pipa-attention-dot" />
}
