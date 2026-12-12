import {captureText} from '../../../../packages/contracts/capture-status'
import type {ToolInputSummary,ToolOutputSummary} from '../../../../packages/contracts/activity-display'
type Line={name:string;value:string}
type Lang='ru'|'en'
export function inputLines(input:ToolInputSummary|undefined,locale:Lang):Line[]{
  if(!input)return []
  const ru=locale==='ru',lines:Line[]=[]
  const add=(name:string,value:unknown)=>{if(typeof value==='number'||typeof value==='string')lines.push({name,value:String(value)})}
  const categories={file:ru?'Файл':'File',search:ru?'Поиск':'Search',text_edit:ru?'Правка':'Edit',browser:ru?'Браузер':'Browser',
    shell:ru?'Команда':'Command',operator:ru?'Вопрос':'Question',delegation:ru?'Делегирование':'Delegation',external:ru?'Внешнее действие':'External action'}
  if(input.category)add(ru?'Операция':'Operation',categories[input.category])
  add(ru?'Известное имя':'Known name',input.file?.conventionalName)
  add(ru?'Тип файла':'File type',input.file?.kind)
  add(ru?'Позиция':'Offset',input.offset);add(ru?'Лимит':'Limit',input.limit)
  add(ru?'Длина запроса':'Query length',input.queryChars);add(ru?'Длина ввода':'Input length',input.inputChars)
  add(ru?'Длина замены':'Replacement length',input.replacementChars)
  if(input.x!==undefined&&input.y!==undefined)add(ru?'Координаты':'Coordinates',input.x+' × '+input.y)
  add(ru?'Точек жеста':'Gesture points',input.points);add(ru?'Прокрутка':'Scroll',input.scrollY);add(ru?'Клавиша':'Key',input.key)
  if(input.protocol)add(ru?'Тип адреса':'Address type',input.protocol.toUpperCase()+' · '+(input.destination==='loopback'?'localhost':ru?'веб':'web'))
  if(!lines.length)add(ru?'Входных полей':'Input fields',input.fields)
  if(input.omitted)add(ru?'Скрыто':'Omitted',ru?'Значения текста, пути и адреса':'Contents, paths and URL')
  return lines
}
export function outputLines(output:ToolOutputSummary|undefined,locale:Lang):Line[]{
  if(!output)return []
  const ru=locale==='ru',lines:Line[]=[]
  const add=(name:string,value:unknown)=>{if(typeof value==='number'||typeof value==='string')lines.push({name,value:String(value)})}
  if(output.captureIssue)add(ru?'Действие':'Action',captureText(output.captureIssue,locale))
  if(output.maskedRegions)add(ru?'Скрытые вставки':'Masked embeds',output.maskedRegions)
  add(ru?'Вкладок':'Tabs',output.tabs);add(ru?'Элементов':'Items',output.items)
  if(output.empty)add(ru?'Страница':'Page',ru?'Пустая вкладка':'Empty tab')
  if(output.width!==undefined&&output.height!==undefined)add(ru?'Размер кадра':'Frame size',output.width+' × '+output.height)
  add(ru?'Символов в выходе':'Output characters',output.textChars)
  if(output.imageParts)add(ru?'Блоков изображения':'Image parts',output.imageParts)
  if(!lines.length)add(ru?'Частей ответа':'Result parts',output.parts)
  if(output.omitted)add(ru?'Скрыто':'Omitted',ru?'Содержимое ответа':'Raw result contents')
  return lines
}
