/** Renderer and trusted main share one narrow allowlist. Text in a chat is never itself a navigation request. */
export function messageWebLink(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\//i.test(value) || /[\s\u0000-\u001f\u007f\\]/u.test(value)) return
  try {
    const link = new URL(value)
    if (!['https:', 'http:'].includes(link.protocol) || !link.hostname || link.username || link.password) return
    return link.href
  } catch { return }
}
