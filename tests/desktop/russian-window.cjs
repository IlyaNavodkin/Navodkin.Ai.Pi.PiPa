module.exports = async function russianWindow(app) {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  const changed = await page.evaluate(() => {
    const preferenceKey = 'pipa.ui.locale.v1'
    if (localStorage.getItem(preferenceKey) === 'ru') return false
    localStorage.setItem(preferenceKey, 'ru')
    return document.documentElement.lang !== 'ru'
  })
  if (changed) await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('html[lang=ru]').waitFor({ state: 'attached' })
  return page
}
