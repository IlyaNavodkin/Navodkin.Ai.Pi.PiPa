const assert=require('node:assert/strict')
module.exports = async function checkTitlebar(page){
  const checks=await page.evaluate(platform=>{
    const bar=document.querySelector('.titlebar')
    const bounds=selector=>bar.querySelector(selector).getBoundingClientRect()
    const area=navigator.windowControlsOverlay?.getTitlebarAreaRect()
    function clear(left,right){
      const logo=bounds('.brand-logo'),island=bounds('.pp-island'),theme=bounds('.theme-button')
      return logo.left>=left-1&&logo.right<=island.left&&theme.left>=island.left&&theme.right<=island.right&&island.right<=right+1
    }
    const island=bounds('.pp-island')
    const result={
      reserved:area?.width>0 ? clear(area.left,area.right) : clear(0,innerWidth),
      platform:bar.dataset.platform===platform,
      mac:platform!=='darwin'||bounds('.brand-logo').left>=86,
      windows:platform!=='win32'||bounds('.theme-button').right<=innerWidth-144,
      centered:innerWidth<1200||Math.abs(island.left+island.right-innerWidth)<2,
      draggable:getComputedStyle(bar.querySelector('.pp-title-row')).webkitAppRegion==='drag',
      interactive:[...bar.querySelectorAll('button')].every(el=>getComputedStyle(el).webkitAppRegion==='no-drag'),
    }
    // Exercise left and split control strips even on a right-hand Windows desktop.
    for(const [left,right] of [[90,0],[0,144],[66,72]]){
      bar.style.setProperty('--left',left+'px')
      bar.style.setProperty('--right',right+'px')
      result['insets-'+left]=clear(left,innerWidth-right)
    }
    bar.style.removeProperty('--left')
    bar.style.removeProperty('--right')
    return result
  },process.platform)
  for(const [key,value] of Object.entries(checks))assert.ok(value,key)
}
