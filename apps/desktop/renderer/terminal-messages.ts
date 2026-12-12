const ru = {
  region: 'Терминал проекта', input: 'Ввод терминала', open: 'Открыть терминал', stop: 'Остановить терминал',
  closed: 'Терминал закрыт.', attaching: 'Проверяем состояние терминала…', unavailable: 'Терминал недоступен.',
  reconnect: 'Проверить подключение', exitCode: (code: number) => `код выхода ${code}`,
  status: {
    starting: 'Открываем терминал…', running: 'Терминал открыт', stopping: 'Останавливаем терминал…',
    exited: 'Оболочка завершилась', stopped: 'Терминал остановлен', failed: 'Не удалось открыть терминал',
    unknown: 'Завершение терминала не подтверждено',
  },
  faults: {
    unavailable: 'Не удалось выполнить команду терминала.',
    project_unavailable: 'Рабочая папка проекта недоступна.',
    busy: 'Дождитесь завершения текущей операции терминала.',
    stale: 'Сессия терминала изменилась. Проверяем её состояние.',
    backpressure: 'Терминал не успел принять ввод. Дождитесь обработки текущего текста.',
    inputTooLong: 'Этот фрагмент слишком длинный для одной вставки.',
    unconfirmed: 'Не удалось подтвердить команду. Проверьте текущее состояние терминала.',
  },
  truncated: 'Показан недавний вывод этой сессии.',
  leaveHint: 'Shift+Esc переводит фокус к управлению терминалом.',
  outputBusy: 'Терминал выводит слишком много строк для чтения вслух.',
}

const en: typeof ru = {
  region: 'Project terminal', input: 'Terminal input', open: 'Open terminal', stop: 'Stop terminal',
  closed: 'The terminal is closed.', attaching: 'Checking terminal status…', unavailable: 'The terminal is unavailable.',
  reconnect: 'Check the connection', exitCode: code => `exit code ${code}`,
  status: {
    starting: 'Opening terminal…', running: 'Terminal open', stopping: 'Stopping terminal…',
    exited: 'The shell exited', stopped: 'Terminal stopped', failed: 'Could not open the terminal',
    unknown: 'Terminal shutdown is unconfirmed',
  },
  faults: {
    unavailable: 'Could not complete the terminal command.',
    project_unavailable: 'The project folder is unavailable.',
    busy: 'Wait for the current terminal operation to finish.',
    stale: 'The terminal session changed. Checking its status.',
    backpressure: 'The terminal could not accept input yet. Wait for the current text to be processed.',
    inputTooLong: 'This text is too long for one paste.',
    unconfirmed: 'Could not confirm the command. Check the current terminal status.',
  },
  truncated: 'Showing recent output from this session.',
  leaveHint: 'Shift+Esc returns focus to the terminal controls.',
  outputBusy: 'The terminal is printing too many lines to read aloud.',
}

export const terminalMessages = { ru, en }
