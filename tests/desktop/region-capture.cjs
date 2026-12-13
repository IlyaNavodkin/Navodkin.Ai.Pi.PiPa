const assert = require('node:assert/strict')

module.exports = async function captureRegion(page, browser, top = .15) {
  const action = browser.getByRole('button', {name:'Отправить область', exact:true})
  assert.ok(await action.evaluate(node=>node.previousElementSibling.matches('.pp-inspect')))
  await action.click()
  const picker = browser.locator('.pp-region')
  const frame = picker.locator('img')
  await frame.evaluate(img=>img.decode())
  const a = await frame.boundingBox()
  await picker.locator('.pp-picker-stage').hover({position:{x:a.width*.8,y:a.height*(top+.12)}})
  await page.mouse.down()
  await page.mouse.move(a.x+a.width*.15,a.y+a.height*top,{steps:6})
  await page.mouse.up()
  await picker.waitFor({state:'detached'})
}
