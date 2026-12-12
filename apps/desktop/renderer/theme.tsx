import { Button, localStorageColorSchemeManager, useComputedColorScheme, useMantineColorScheme } from '@mantine/core'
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
  const { text: { theme: labels } } = useInterfaceLocale()
  const colorScheme = useComputedColorScheme('light', { getInitialValueInEffect: false })
  useEffect(()=>{
    void window.piPa?.setTitlebarTheme?.(colorScheme).catch(()=>undefined)
  },[colorScheme])
  const { setColorScheme } = useMantineColorScheme({ keepTransitions: true })
  return (
    <div className="theme-switch" role="group" aria-label={labels.group}>
      <Button
        className="button button-small button-quiet theme-button"
        variant="default"
        aria-label={labels.light} title={labels.light}
        aria-pressed={colorScheme === 'light'}
        onClick={() => setColorScheme('light')}
      >
        <Icon name="sun" size={15}/>
      </Button>
      <Button
        className="button button-small button-quiet theme-button"
        variant="default"
        aria-label={labels.dark} title={labels.dark}
        aria-pressed={colorScheme === 'dark'}
        onClick={() => setColorScheme('dark')}
      >
        <Icon name="moon" size={15}/>
      </Button>
    </div>
  )
}
