export function nextTabIndex(index: number, count: number, key: string, orientation: 'horizontal' | 'vertical' = 'horizontal'): number | undefined {
  if (!Number.isSafeInteger(count) || count < 1 || index < 0 || index >= count) return
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (key === (orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft')) return (index - 1 + count) % count
  if (key === (orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight')) return (index + 1) % count
}
