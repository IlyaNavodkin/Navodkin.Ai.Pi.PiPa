import { useEffect, useMemo, useState } from 'react'
import type { Project } from '../../../packages/contracts'

interface Preferences {
  projectId?: string
  chats: Record<string, string>
  hidden: string[]
  pinned: string[]
}

const key = 'pipa.ui.projects.v1'

function readPreferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (saved && Array.isArray(saved.hidden) && Array.isArray(saved.pinned) &&
        saved.chats && typeof saved.chats === 'object') return saved
  } catch { /* Storage can be unavailable in the current profile. */ }
  return { chats: {}, hidden: [], pinned: [] }
}

export function useProjectList(projects: Project[]) {
  const [prefs, setPrefs] = useState(readPreferences)
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(prefs)) } catch { /* Keep live choices. */ }
  }, [prefs])
  const visible = useMemo(() => projects.filter(p => !prefs.hidden.includes(p.id))
    .sort((a,b) => Number(prefs.pinned.includes(b.id)) - Number(prefs.pinned.includes(a.id))),
    [projects, prefs.hidden, prefs.pinned])
  const project = visible.find(item => item.id === prefs.projectId) ?? visible[0]

  function select(projectId: string, conversationId?: string) {
    setPrefs(prev => ({
      ...prev, projectId,
      hidden: prev.hidden.filter(id => id !== projectId),
      chats: conversationId ? { ...prev.chats, [projectId]: conversationId } : prev.chats,
    }))
  }
  function pin(id: string) {
    setPrefs(prev => ({ ...prev, pinned: prev.pinned.includes(id)
      ? prev.pinned.filter(item => item !== id) : [...prev.pinned, id] }))
  }
  function hide(id: string) {
    const next = project?.id === id ? visible.find(item => item.id !== id) : project
    setPrefs(prev => ({ ...prev, projectId: next?.id, hidden: [...prev.hidden, id] }))
  }
  return { project, visible, pinned: prefs.pinned, select, pin, hide,
    conversationId: project && prefs.chats[project.id] }
}
