/** A view-only expansion budget. No IPC or filesystem authority belongs in UI primitives. */
export const MAX_OPEN_TREE_BRANCHES=24
export function toggleTreeBranch(open: ReadonlySet<string>, path: string): ReadonlySet<string> {
  if (!path) return open
  if (open.has(path)) return new Set([...open].filter(item => item!==path && !item.startsWith(path+'/')))
  if (open.size>=MAX_OPEN_TREE_BRANCHES) return open
  return new Set([...open,path])
}
