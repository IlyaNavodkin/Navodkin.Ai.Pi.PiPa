// Exercise the real Mantine popup, including its portal and dismissal.
module.exports=async function chooseField(field,choice){
  await field.click()
  const list=field.page().locator('.pp-field-options:visible')
  const option=typeof choice==='string'
    ? list.locator('[data-option-value="'+choice+'"]')
    : list.getByRole('option',{name:choice.label,exact:true})
  await option.click()
  await list.waitFor({state:'hidden'})
}
