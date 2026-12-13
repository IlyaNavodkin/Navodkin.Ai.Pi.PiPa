/** Exercise the real Electron renderer at a desktop resolution, including on smaller hosts. */
module.exports = async function workflowWindow(app) {
  const page = await require('./russian-window.cjs')(app)
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.setContentSize(1920, 1080)
  })
  await page.waitForFunction(() => window.innerWidth === 1920 && window.innerHeight === 1080, null, {timeout: 5000})
  return page
}
