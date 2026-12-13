module.exports = async function openChip(chip) {
  const body = chip.locator('.pp-chip-label')
  if (await body.getAttribute('aria-expanded') !== 'true') await body.click()
  const preview = chip.page().locator('.pp-chip-preview')
  await preview.waitFor()
  return preview
}
