/* Orca accordion.tsx slot adaptation — stablyai/orca@da592e06dd8230636db21764c6914c3f3078da48, MIT.
 * This controlled Pi Pa disclosure replaces Radix/utility CSS with native buttons and scoped styles. */
import { Icon } from './lucide'
import { useId, type ReactNode } from 'react'

export function ProjectFold({ label, hint, count, expanded, current, disabled, onToggle, children, actions }: {
  actions?: ReactNode
  label: string; hint?: string; count?: number; expanded: boolean; current?: boolean; disabled?: boolean; onToggle(): void; children: ReactNode
}) {
  const id = useId()
  return <div data-slot="accordion-item" data-state={expanded ? 'open' : 'closed'}>
    <div className="pipa-project-header">
    <button type="button" id={id + '-toggle'} className="project-button pipa-project-fold" data-slot="accordion-trigger"
      disabled={disabled} aria-expanded={expanded} aria-controls={id + '-panel'} aria-current={current ? 'true' : undefined} title={hint} onClick={onToggle}>
      <span className="pipa-folder-chevron" aria-hidden="true"><Icon name="chevron-right" size={14}/></span>
      <svg className="pipa-folder-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
        <path d="M1.8 5a1 1 0 0 1 1-1h3.5l1.5 1.5h5.3a1 1 0 0 1 1 1v5.3a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1z" strokeLinejoin="round"/>
      </svg><bdi>{label}</bdi>
      {count !== undefined && <span className="pipa-project-count" aria-hidden="true">{count}</span>}
    </button>
    {actions}
    </div>
    <div id={id + '-panel'} data-slot="accordion-content" aria-labelledby={id + '-toggle'} hidden={!expanded}>
      {expanded && children}
    </div>
  </div>
}
