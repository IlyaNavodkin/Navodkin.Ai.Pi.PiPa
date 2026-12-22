/**
 * Main → Core → Pi and back to the timeline. Only these enumerated public codes can cross a
 * provider boundary. Never relay an Electron exception, tab name, DOM field, stack or URL.
 */
export const captureMessages={
  'BRW-322':['Несколько видимых элементов.','Уточните путь из аннотации или выберите один элемент через browser_snapshot.',
    'Multiple visible matches. Use the exact annotation selector or one browser_snapshot ref.'],
  'BRW-323':['Ссылка на элемент устарела.','Получите новую пару snapshotId и ref через browser_snapshot для текущей страницы.',
    'Element reference expired. Get a fresh snapshotId and ref from browser_snapshot.'],
  'BRW-324':['Элемент переместился.','Дождитесь окончания анимации и снова выберите элемент.',
    'The element moved during capture. Wait for the layout to settle and select it again.'],
  'BRW-325':['Элемент скрыт.','Выберите видимый элемент или сделайте снимок видимой части страницы.',
    'The matched elements are hidden. Select a visible element or capture the viewport.'],
  'BRW-319':['Элемент не найден.','Обновите ссылку на элемент или укажите точный CSS-селектор одной видимой цели.',
    'Refresh the element reference or use a unique CSS selector for one rendered element.'],
  'BRW-317':['Фоновая страница недоступна.','Страница закрыта, изменилась или не успела загрузиться. Проверьте адрес и ход.',
    'Headless page expired, changed or did not finish loading. Check the URL and turn.'],
  'BRW-318':['Область вне страницы.','Проверьте координаты фрагмента по размеру документа.',
    'The requested region is outside the document. Check the page dimensions.'],
  'BRW-306':['На странице виден защищённый ввод.','Снимок недоступен рядом с вводом пароля или одноразового кода. Оставьте текстовую заметку.',
    'A password or one-time-code field is visible. Add a text note instead.'],
  'BRW-307':['Панель не видна.','Откройте браузер нужного чата и разверните окно.',
    'Restore this window and open the Browser panel for this chat.'],
  'BRW-308':['Окно не в фокусе.','Верните фокус окну Pi Pa для ввода. Обычный снимок видимой вкладки фокуса не требует.',
    'Focus Pi Pa for pointer input. A visible tab does not need keyboard focus for a screenshot.'],
  'BRW-309':['Документ изменился.','Проверьте вкладку. Для нового действия получите актуальные tabId и documentId через browser_tabs.',
    'The tab or document changed. Check the page and get current tabId and documentId with browser_tabs.'],
  'BRW-310':['Идёт разметка страницы.','Дождитесь окончания разметки.',
    'The user is selecting a region. Wait for them to finish.'],
  'BRW-311':['Страница не готова.','Дождитесь загрузки страницы в выбранной вкладке.',
    'Wait for the selected tab to finish loading.'],
  'BRW-312':['Страница не отдала кадр.','Проверьте, что панель видна и страница отвечает. Изображение не сохранено.',
    'The page did not return a frame. Check that the panel is visible and responsive. No image was saved.'],
  'BRW-313':['Области изменились.','Не удалось подтвердить границы встроенных областей. Остановите прокрутку или оставьте текстовую заметку.',
    'Embedded regions moved or could not be verified. Stop scrolling or use a text note.'],
  'BRW-314':['Выбрана скрытая область.','Рамка пересекает скрытую вставку. Выберите область рядом с ней.',
    'Selection overlaps a masked embed. Choose a nearby area.'],
  'BRW-315':['Слишком большой снимок.','Уменьшите панель или выберите меньший фрагмент.',
    'Reduce the panel or select a smaller region.'],
  // Historical diagnostic codes from profiles created before screenshot storage quotas were removed.
  'BRW-316':['Достигнут лимит снимков за ход.','Лимит снимков за ход исчерпан. Продолжите в следующем сообщении.',
    'Capture limit reached for this turn. Continue in the next message.'],
  'BRW-320':['Слишком много снимков.','Достигнут предел количества снимков в профиле. Удалите ненужные снимки в разделе «Память чатов».',
    'The profile screenshot count limit has been reached. Remove old images in Chat storage.'],
  'BRW-321':['Недостаточно места для снимка.','Снимок не помещается в оставшийся объём. Выберите меньшую область или освободите место в разделе «Память чатов».',
    'Not enough screenshot storage. Choose a smaller region or free space in Chat storage.'],
} as const
export type CaptureIssue=keyof typeof captureMessages
export const isCaptureIssue=(v:unknown):v is CaptureIssue=>typeof v==='string'&&Object.hasOwn(captureMessages,v)
export const captureText=(code:CaptureIssue,locale:'ru'|'en'='ru')=>code+' · '+captureMessages[code][locale==='ru'?1:2]
export function captureError(code:CaptureIssue){return new Error(captureText(code))}
/** Exact match only. A tool cannot append untrusted text to an otherwise valid error. */
export function captureIssue(value:unknown){
  const message=value instanceof Error?value.message:value
  if(typeof message!=='string'||message.length>400)return
  const code=message.slice(0,7)
  if(isCaptureIssue(code)&&message===captureText(code))return code
}
export const captureCatalog=Object.fromEntries(Object.entries(captureMessages).map(([code,m])=>[code,['Браузер',m[0],m[1]] as const] as const)) as Record<CaptureIssue,readonly [string,string,string]>
export const captureEnglish=Object.fromEntries(Object.entries(captureMessages).map(([code,m])=>[code,m[2]])) as Record<CaptureIssue,string>
