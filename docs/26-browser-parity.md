# R12 · матрица браузера OpenCode

База сравнения — локальная копия `D:\repo\herdr-workflows\opencode-dev\opencode-dev`, пакет `@opencode/plugin-browser` версии 2.4.5. Перечень на 12.12.2026 взят из `packages/plugin-browser/src/rpc.ts`, массив `Operations`. Для интерфейса и поведения сверяем `packages/gui-plugins/src/browser/`, для инструментов — `packages/plugin-browser/src/`. В R10 использовалась другая версия исходников. При переносе сохраняем уведомления [MIT](../THIRD_PARTY_NOTICES.md#opencode-mit).

Сверены 44 операции по порядку в `Operations`. Для 41 есть соответствующий вызов с указанными границами, для Lighthouse есть частичная проверка DOM. `evaluate` и `dialog` остаются ограничениями. Команды для Windows запускаются после сборки как `npm.cmd run test:ИМЯ`. Каждая приведённая проверка выполнена через Electron и локальный провайдер. Общие границы доступа проверяют `chat-mode`, `browser-r12` и `browser-diagnostics`. Проверки относятся к перечисленным сценариям и не гарантируют полного совпадения всех параметров OpenCode. [Правила диагностики](../adr/ADR-049.md).

| Операция OpenCode | Pi Pa R12.4 | Тест Electron | Результат и ограничения |
|---|---|---|---|
| `tabs.list` | browser_tabs | browser-r12 | У чатов независимые списки и текущая вкладка. |
| `tabs.open` | browser_new_tab | browser-navigation | Открытие HTTP(S). Локальный HTML открывает пользователь через панель. |
| `tabs.focus` | browser_select_tab | browser-navigation | Переключение вкладок по ID. |
| `tabs.close` | browser_close_tab | browser-navigation | Закрытие вкладки и обновление списка. |
| `navigate` | browser_navigate | browser-navigation | HTTP(S). Для HTML проекта используется панель. |
| `back` | browser_back | browser-history | После возврата обновляется документ. |
| `forward` | browser_forward | browser-history | Переход вперёд и проверка страницы. |
| `reload` | browser_reload | browser-history | Проверены ignoreCache и отзыв ссылок. |
| `stop` | browser_stop | browser-history | Остановка незавершённой загрузки без повтора. |
| `frames` | browser_frames | browser-diagnostics | Дерево до 48 фреймов. Индексы только для описания. |
| `snapshot` | browser_snapshot | browser-r12 | Роли и подписи в основном документе. |
| `find` | browser_find | browser-r12 | Ноль, одно и несколько совпадений, признак неполной выдачи. |
| `evaluate` | Нет | Ограничение | Произвольный JavaScript от модели не исполняется. Поддержаны фиксированные проверки страницы. |
| `click` | browser_click | browser-r12 | Один клик по свежей ссылке, отказ для старой. |
| `hover` | browser_hover | browser-forms | Наведение без клика. |
| `drag` | browser_drag | browser-pointer | Координаты свежего кадра общей вкладки. Нет перетаскивания по двум ссылкам. |
| `fill` | browser_fill | browser-forms | Ввод текста в поле. |
| `fill_form` | browser_fill_form | browser-files | Группа полей по доступным подписям и типам, частичный результат. |
| `select` | browser_select | browser-forms | Одиночный HTML-список. |
| `check` | browser_check | browser-forms | Флажок без повторной инверсии. |
| `press` | browser_press | browser-navigation | Enter в выбранном поле. |
| `scroll` | browser_scroll | browser-navigation | Прокрутка колёсиком. |
| `wait` | browser_wait | browser-forms | Появление и исчезновение текста, тайм-аут, отмена. |
| `screenshot` | browser_screenshot | browser-vision | Видимая часть, документ, элемент, область. В фоне также browser_headless. |
| `dialog` | Нет | Ограничение | Нет команды Pi для принятия и отклонения JS-диалога. В фоне диалоги отключены. |
| `files.upload` | browser_files_upload | browser-files | Файлы из проекта. |
| `files.drop` | browser_files_drop | browser-files | Синтетические события DOM. |
| `files.list` | browser_files_list | browser-files, browser-vision | Скачивания и снимки вкладки. |
| `files.get` | browser_files_get | browser-files, browser-vision | Копирование в проект, проверка байтов и запрет перезаписи. |
| `console` | browser_console | browser-diagnostics | Ошибка локальной страницы. Журнал ограничен 96 сообщениями. |
| `network.list` | browser_network_list | browser-diagnostics | Запросы с ответами 200 и 503 в текущем документе. |
| `network.get` | browser_network_get | browser-diagnostics | Карточка по ID без тел и заголовков. Чужой и устаревший ID отклоняются. |
| `trace.start` | browser_trace_start | browser-diagnostics | Запись PerformanceObserver до 60 секунд в документе. |
| `trace.stop` | browser_trace_stop | browser-diagnostics | Остановка по ID. Сводка в памяти, без файла трассы Chromium. |
| `trace.analyze` | browser_trace_analyze | browser-diagnostics | Найдена длинная задача и пользовательский замер. |
| `cpu.start` | browser_cpu_start | browser-diagnostics | Начало профилирования V8 вкладки. |
| `cpu.stop` | browser_cpu_stop | browser-diagnostics | Остановка, сводка в памяти, без файла профиля. |
| `cpu.analyze` | browser_cpu_analyze | browser-diagnostics | Найдена функция renderFixture с реальными выборками CPU. |
| `heap.snapshot` | browser_heap_snapshot | browser-diagnostics | Два снимка V8. Для каждого сохраняется только сводка в памяти. |
| `heap.summary` | browser_heap_summary | browser-diagnostics | Счётчики узлов и собственные размеры. |
| `heap.query` | browser_heap_query | browser-diagnostics | Поиск по подстроке имени класса, не более 24 примеров. |
| `heap.object` | browser_heap_object | browser-diagnostics | Имя класса и собственный размер объекта по ID из выборки. |
| `heap.compare` | browser_heap_compare | browser-diagnostics | Проверен прирост на 350 экземпляров HeapFixture. |
| `lighthouse` | browser_audit | browser-diagnostics | Частично. Проверки DOM, доступности и SEO. Полный Lighthouse, баллы и файлы отчётов отсутствуют. |

Дополнительно Pi Pa предоставляет `browser_performance` для загрузки страницы и ресурсов, `browser_click_at` для клика по снимку и `browser_headless` для работы на отдельном экране. Разбор памяти и профиля выполняется без отдельного процесса браузера. [Примеры диагностики](04-browser.md).

## Проверка R12.0

На Windows через Electron и Pi SDK проверен `browser_find` с параметрами `tabId`, `documentId` и `text`. Проверены отсутствие совпадений, единственная кнопка, одинаковые подписи, результат за пределами первых 72 строк и неполная выдача. Варианты OpenCode с отдельными фреймами, `interactive`, `query` и настраиваемыми бюджетами пока не перенесены. [Команды и результаты](25-roadmap.md).

## Проверка R12.2a

`npm.cmd run test:browser-forms` проверяет действия по ссылкам на элементы в общей вкладке и в фоне. Для ожидания реализованы условия `text` и `textGone` в основном документе. Выбор поддерживает одиночный HTML-список, флажок — нативный checkbox. Проверены отсутствие повторных событий, отмена и неподтверждённый результат. [Результаты и ограничения](25-roadmap.md)

## Проверка R12.2b

`npm.cmd run test:browser-history` проверяет четыре команды в активной вкладке текущего чата и на отдельной фоновой странице хода. Для другой открытой вкладки чата сначала используйте `browser_select_tab`. Перезагрузка проверена с `ignoreCache: true`. Успешные действия возвращают новый `nextTarget`. [Область действия и ограничения](../adr/ADR-044.md)

## Проверка R12.2c

`npm.cmd run test:browser-files` охватывает групповое заполнение, выбор файлов, перетаскивание и копирование скачанного файла из вкладки в проект. Поля группы определяются по типу и точной доступной подписи с новым поиском перед каждым действием. Для одиночного списка поддержано одно значение. Передача файлов использует синтетические события. В `files.list` и `files.get` учтены скачивания. [ADR-045](../adr/ADR-045.md)

## Проверка R12.2d

`npm.cmd run test:browser-vision` проверяет снимки видимой области, всего документа, прямоугольника и элемента. На локальной странице сверяем положение и цвет фрагмента ниже видимой области, доставку в чат и модели, сохранение в проект и отказ от перезаписи. [ADR-047](../adr/ADR-047.md)

## Условия приёмки

Для каждой строки записываем версию, фактическое имя инструмента Pi, проверку результата в Electron и проверку отказа при отсутствии права. Для операций с эффектом моделируем потерю ответа и сверяем отсутствие повтора. Отдельно проверяем отмену, смену владельца, устаревшие ссылки и одновременную работу человека и Pi. Статус «готово» требует сквозного прогона.

Пользовательские функции учитываем отдельно от этих 44 вызовов. Панель, история, изменение размеров, загрузки и восстановление описаны в [R12.1](25-roadmap.md). В [R12.3](../adr/ADR-048.md) для аннотаций использовано поведение из `comment.ts`, `overlay-machine.ts`, `picker-machine.ts` и `panel.tsx`. В Electron проверены выбор элемента и областей одного кадра, правка, удаление, передача выбранных PNG и возврат к источнику. Для PNG доступны обычный ход и очередь. Уточнение во время исполнения поддерживает текстовые описания. Открытие старой заметки не даёт прав на новую страницу.
