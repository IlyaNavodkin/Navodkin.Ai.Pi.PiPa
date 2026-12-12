/* Native React adaptation of the data-slot/variant structure from Orca tabs.tsx.
 * stablyai/orca@da592e06dd8230636db21764c6914c3f3078da48 — Lovecast Inc., MIT.
 * Replaced Radix, CVA and Tailwind with controlled DOM, keyboard navigation and Pi Pa CSS. */
import { useId, useRef, type ReactNode } from 'react'
import { nextTabIndex } from './tab-navigation'

interface Panel<T extends string> { id: T; label: string; badge?: ReactNode; content: ReactNode }
interface PaneTabsProps<T extends string> {
  label: string; value: T; onChange(value: T): void; tabs: readonly Panel<T>[]
  orientation?: 'horizontal' | 'vertical'; variant?: 'header' | 'segmented'
}

export function PaneTabs<T extends string>({ label, value, onChange, tabs, orientation = 'horizontal', variant = 'header' }: PaneTabsProps<T>) {
  const uid = useId()
  const refs = useRef(new Map<T, HTMLButtonElement>())
  const selected = Math.max(0, tabs.findIndex(tab => tab.id === value))
  return <section className="pipa-pane-tabs" data-slot="tabs" data-orientation={orientation}>
    <div role="tablist" aria-label={label} aria-orientation={orientation} data-slot="tabs-list" data-variant={variant}>
      {tabs.map((tab, index) => <button type="button" role="tab" key={tab.id} id={uid + '-tab-' + index}
        data-slot="tabs-trigger" data-state={index === selected ? 'active' : 'inactive'}
        aria-controls={uid + '-panel-' + index} aria-selected={index === selected} tabIndex={index === selected ? 0 : -1}
        ref={node => { if (node) refs.current.set(tab.id, node); else refs.current.delete(tab.id) }}
        onClick={() => onChange(tab.id)} onKeyDown={event => {
          const next = nextTabIndex(index, tabs.length, event.key, orientation)
          if (next === undefined) return
          event.preventDefault()
          onChange(tabs[next].id)
          refs.current.get(tabs[next].id)?.focus()
        }}>
        <span>{tab.label}</span>{tab.badge}
      </button>)}
    </div>
    {tabs.map((tab, index) => <div data-slot="tabs-content" key={tab.id} role="tabpanel"
      id={uid + '-panel-' + index} aria-labelledby={uid + '-tab-' + index} hidden={index !== selected} tabIndex={0}>
      {tab.content}
    </div>)}
  </section>
}
