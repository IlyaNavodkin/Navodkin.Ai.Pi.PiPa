import { localStorageColorSchemeManager, useComputedColorScheme, useMantineColorScheme } from '@mantine/core'
import { useEffect } from 'react'
import { Icon } from './ui/lucide'
import { useInterfaceLocale } from './locale-provider'

export const colorSchemeManager = localStorageColorSchemeManager({ key: 'pipa-color-scheme' })

export function setInitialColorScheme(): void {
  const saved = colorSchemeManager.get('auto')
  const system = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  document.documentElement.dataset.mantineColorScheme = saved === 'auto' ? system : saved
}

export function ThemeSwitch() {
  const { locale } = useInterfaceLocale()
  const colorScheme = useComputedColorScheme('light', { getInitialValueInEffect: false })
  useEffect(()=>{
    void window.piPa?.setTitlebarTheme?.(colorScheme).catch(()=>undefined)
  },[colorScheme])
  const { setColorScheme } = useMantineColorScheme({ keepTransitions: true })
  const light=colorScheme==='dark'
  const label=locale==='ru' ? (light?'Включить светлую тему':'Включить тёмную тему')
    : (light?'Switch to light theme':'Switch to dark theme')
  return <button type="button" className="pp-option theme-button" aria-label={label} title={label}
    onClick={()=>setColorScheme(light?'light':'dark')}>
    <Icon name={light?'sun':'moon'} size={17}/>
  </button>
}
