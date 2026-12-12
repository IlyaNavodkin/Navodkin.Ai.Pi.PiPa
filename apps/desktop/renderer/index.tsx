import { createRoot } from 'react-dom/client'
import { MantineProvider } from '@mantine/core'
import '@mantine/core/styles.css'
import { App } from './app'
import { InterfaceLocaleProvider } from './locale-provider'
import { colorSchemeManager, setInitialColorScheme } from './theme'
import './styles.css'
import './workspace.css'
import './workbench-r4.css'
import './orca-tokens-r6.css'
import './workspace-r6.css'
import './composer-r7.css'
import './ui/workspace-r9.css'

const root = document.getElementById('root')
if (root === null) throw new Error('Renderer root is missing')
setInitialColorScheme()

createRoot(root).render(
  <MantineProvider
    defaultColorScheme="auto"
    colorSchemeManager={colorSchemeManager}
    withCssVariables={false}
    withGlobalClasses={false}
  >
    <InterfaceLocaleProvider><App /></InterfaceLocaleProvider>
  </MantineProvider>,
)

