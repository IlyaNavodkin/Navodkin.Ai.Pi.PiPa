// Provider responses can contain request data or credentials. Only the category leaves the worker.
export function promptFailure(reason: unknown): string {
  const text = (reason instanceof Error ? reason.message : typeof reason==='string' ? reason : '').slice(0,2048)
  if (/\b401\b|unauthorized|invalid[_ ]api[_ ]key|no api key|authentication failed/i.test(text)) return 'authentication'
  if (/\b403\b|permission denied|access denied/i.test(text)) return 'permission'
  if (/insufficient[_ ]quota|billing|credit balance/i.test(text)) return 'quota'
  if (/\b429\b|rate[_ ]limit|too many requests/i.test(text)) return 'rate_limit'
  if (/context[_ ]length|context window|too many tokens|prompt is too long/i.test(text)) return 'context'
  if (/timed?\s*out|timeout|ETIMEDOUT/i.test(text)) return 'timeout'
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network error/i.test(text)) return 'network'
  return 'provider'
}

export function promptFailureMessage(code: unknown): string {
  switch(code){
    case 'image_unsupported': return 'Запрос не отправлен. Модель не принимает изображения или их передача отключена в Pi. Выберите модель со зрением или опишите изображение текстом.'
    case 'authentication': return 'Проверьте авторизацию Pi и ключ выбранного провайдера.'
    case 'permission': return 'Провайдер отказал в доступе. Проверьте права на выбранную модель.'
    case 'quota': return 'Проверьте баланс и доступную квоту у провайдера.'
    case 'rate_limit': return 'Достигнут лимит запросов провайдера. Дождитесь его обновления.'
    case 'context': return 'Контекст превышает лимит модели. Сократите вложения или сожмите историю чата.'
    case 'length': return 'Ответ прерван по лимиту длины. Попросите Pi продолжить с последнего фрагмента.'
    case 'network': return 'Ошибка связи с провайдером. Проверьте подключение и адрес сервиса.'
    case 'timeout': return 'Провайдер или сетевой запрос Pi превысил время ожидания. Проверьте соединение и настройки тайм-аутов Pi.'
    default: return 'Pi не смог завершить запрос. Проверьте выбранную модель и доступность провайдера.'
  }
}
