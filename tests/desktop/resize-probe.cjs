const assert = require('node:assert/strict')

module.exports = async function probe(page, app, target, withChat=false) {
  const grip = page.locator('[data-side=right] > .dock-resize')
  const box = await grip.boundingBox()
  const x = Math.round(box.x + box.width/2), y = Math.round(box.y + 120)
  await page.mouse.move(x, y)
  if (withChat) await page.waitForFunction(() => {
    const view = document.querySelector('.viewport')
    return view.scrollHeight - view.clientHeight - view.scrollTop < 3
  })
  if (target === 'browser') await app.evaluate(({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find(c => c.webContents)
    const original = view.setBounds
    globalThis.restoreBounds = () => { view.setBounds = original }
    globalThis.moves = 0
    view.setBounds = function(bounds) { globalThis.moves++; original.call(this, bounds) }
  })
  await page.evaluate(() => {
    const times = [], storage = Storage.prototype.setItem
    let frame, saves = 0, layouts = 0
    const observer = new ResizeObserver(() => layouts++)
    observer.observe(document.querySelector('[data-side=right]'))
    Storage.prototype.setItem = function(key, value) {
      if (key === 'pipa.ui.layout.v1') saves++
      storage.call(this, key, value)
    }
    const tick = time => { times.push(time); frame = requestAnimationFrame(tick) }
    frame = requestAnimationFrame(tick)
    window.finishProbe = () => {
      observer.disconnect()
      Storage.prototype.setItem = storage
      cancelAnimationFrame(frame)
      const ms = times.slice(1).map((t,i) => t-times[i]).sort((a,b) => a-b)
      const chat = document.querySelector('.viewport')
      return {layouts, saves, bottom: Math.round(chat.scrollHeight-chat.scrollTop-chat.clientHeight), elapsed:Math.round(times.at(-1)-times[0]), frames:ms.length, p95:ms[Math.floor(ms.length*.95)]?.toFixed(1), slow:ms.filter(t=>t>25).length}
    }
  })
  await page.mouse.down()
  await page.mouse.move(x-225, y, {steps:90})
  await page.mouse.up()
  const width = await page.evaluate(() => innerWidth) - x + 225
  await page.waitForFunction(w => JSON.parse(localStorage.getItem('pipa.ui.layout.v1')).widths.context === w, width)
  const stats = await page.evaluate(() => window.finishProbe())
  assert.equal(Number(await grip.getAttribute('aria-valuenow')), width)
  if (target === 'browser') {
    const host = await page.locator('.browser-host').boundingBox()
    const expected = Math.floor(host.x + host.width) - Math.ceil(host.x)
    const bounds = await app.evaluate(async ({ BrowserWindow }, expected) => {
      const view = BrowserWindow.getAllWindows()[0].contentView.children.find(c => c.webContents)
      for (let i=0; i<60 && view.getBounds().width !== expected; i++) await new Promise(resolve=>setTimeout(resolve,16))
      globalThis.restoreBounds()
      return {updates:globalThis.moves, width:view.getBounds().width}
    }, expected)
    stats.nativeUpdates = bounds.updates
    assert.equal(bounds.width,expected)
  }
  console.log(target,withChat?"history":"empty",JSON.stringify(stats))
  assert.equal(stats.saves,1)
  if(withChat) assert.ok(stats.bottom < 3, 'Chat lost its last message on resize')
  await grip.press('Enter')
}
