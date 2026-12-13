import { createRoot } from 'react-dom/client'
import { MantineProvider } from '@mantine/core'
import '@mantine/core/styles.css'
import '@fontsource-variable/manrope'
import { App } from './app'
import { InterfaceLocaleProvider } from './locale-provider'
import { colorSchemeManager, setInitialColorScheme } from './theme'
import './styles.css'
import './workspace.css'
import './workbench.css'
import './theme-tokens.css'
import './sessions.css'
import './composer.css'
import './ui/activity.css'
import './ui/preferences.css'
import './ui/popovers.css'
import {overlayTheme} from './ui/popovers'

const root = document.getElementById('root')
if (root === null) throw new Error('Renderer root is missing')
setInitialColorScheme()

createRoot(root).render(
  <MantineProvider theme={overlayTheme}
    defaultColorScheme="auto"
    colorSchemeManager={colorSchemeManager}
    withCssVariables={false}
    withGlobalClasses={false}
  >
    <InterfaceLocaleProvider><App /></InterfaceLocaleProvider>
  </MantineProvider>,
)

