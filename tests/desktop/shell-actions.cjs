const assert = require('node:assert/strict')

async function theme(page, scheme) {
  const button = page.locator('.pp-island .theme-button')
  await button.waitFor()
  if (await page.locator('html').getAttribute('data-mantine-color-scheme') !== scheme) await button.press('Enter')
  await page.locator('html[data-mantine-color-scheme='+scheme+']').waitFor()
}

function panel(page, name) {
  const dock = name === 'Навигация' ? 'navigation' : 'context'
  return page.locator('[data-panel='+dock+'] .dock-head .dock-toggle')
}

async function startAgentChat(page) {
  assert.equal(await page.getByRole('button',{name:'Чат с агентом',exact:true}).count(),0)
  const catalog=page.getByRole('button',{name:'Агенты',exact:true})
  if (await catalog.getAttribute('aria-current') !== 'page') await catalog.click()
  await page.locator('.agent-start-chat').click()
}

module.exports={theme,panel,startAgentChat}
