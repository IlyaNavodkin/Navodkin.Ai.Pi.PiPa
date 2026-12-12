import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { readInterfaceLocale, saveInterfaceLocale, type InterfaceLocale } from './locale'
import { interfaceMessages, type InterfaceMessages } from './locale-messages'

interface InterfaceLocaleContext {
  locale: InterfaceLocale
  setLocale(locale: InterfaceLocale): void
  storageFailed: boolean
  text: InterfaceMessages
}

const LocaleContext = createContext<InterfaceLocaleContext | undefined>(undefined)

function profileStorage(): Storage | undefined {
  try { return window.localStorage }
  catch { return undefined }
}

export function InterfaceLocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setCurrentLocale] = useState(() => readInterfaceLocale(profileStorage()))
  const [storageFailed, setStorageFailed] = useState(false)

  useLayoutEffect(() => { document.documentElement.lang = locale }, [locale])

  function setLocale(next: InterfaceLocale) {
    setCurrentLocale(next)
    setStorageFailed(!saveInterfaceLocale(profileStorage(), next))
  }

  return <LocaleContext.Provider value={{ locale, setLocale, storageFailed, text: interfaceMessages[locale] }}>
    {children}
  </LocaleContext.Provider>
}

export function useInterfaceLocale(): InterfaceLocaleContext {
  const context = useContext(LocaleContext)
  if (!context) throw new Error('InterfaceLocaleProvider is missing')
  return context
}
