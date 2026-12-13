export type InterfaceLocale = 'ru' | 'en'

const defaultLocale: InterfaceLocale = 'en'
const preferenceKey = 'pipa.ui.locale.v1'

export function isInterfaceLocale(value: unknown): value is InterfaceLocale {
  return value === 'ru' || value === 'en'
}

export function readInterfaceLocale(storage?: Pick<Storage, 'getItem'>): InterfaceLocale {
  try {
    const saved = storage?.getItem(preferenceKey)
    if (isInterfaceLocale(saved)) return saved
  } catch { /* The interface can render with the default language if storage is unavailable. */ }
  return defaultLocale
}

export function saveInterfaceLocale(storage: Pick<Storage, 'setItem'> | undefined, locale: InterfaceLocale): boolean {
  if (!storage) return false
  try {
    storage.setItem(preferenceKey, locale)
    return true
  } catch { return false }
}
