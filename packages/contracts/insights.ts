import {captureCatalog} from "./capture-status";
/** Narrow, data-only projections. No provider payloads or transcript text on either channel. */
export type TokenCounts = { input:number; output:number; cacheRead:number; cacheWrite:number };
export type UsageKey='model'|'agent'|'workflow'|'run';
export type UsageRequest={
  type:'usage.report'; projectId?:string; days:7|30|90|365; interval:'day'|'week'; group:UsageKey; offset?:number;
};
export type UsageReport={
  kind:'usage'; from:string; through:string; total:TokenCounts; undated:TokenCounts;
  timeline:Array<{date:string} & TokenCounts>;
  breakdown:Array<{key:string|null; name:string|null} & TokenCounts>; more:boolean;
};
export const tokenTotal = (c:TokenCounts) => c.input+c.output+c.cacheRead+c.cacheWrite;

export const errors = {
  ...captureCatalog,
  'APP-001':['Приложение','Запрос не выполнен','Обновите экран и сверьте версию профиля.'],
  'APP-002':['Приложение','Сбой интерфейса','Перезапустите окно и проверьте состояние задачи.'],
  'APP-003':['Приложение','Не удалось показать уведомление','Проверьте разрешения ОС и режим фокусировки.'],
  'PI-101':['Pi SDK','Сбой модели или хода','Проверьте выбранную модель и состояние сервиса.'],
  'PI-102':['Pi SDK','Исход хода неизвестен','Сверьте изменения перед повторной отправкой.'],
  'PI-103':['Pi SDK','Настройка не применена','Сверьте подтверждённую модель и режим.'],
  'TOOL-201':['Инструменты','Вызов не завершён','Откройте вход и результат в ленте чата.'],
  'BRW-301':['Браузер','Вызов браузера не выполнен','Проверьте вкладку этого чата и получите свежий снимок.'],
  'BRW-302':['Браузер','Действие не подтверждено','Проверьте страницу вручную. Не повторяйте автоматически.'],
  'BRW-303':['Браузер','Страница не загрузилась','Проверьте адрес, сеть и состояние вкладки.'],
  'BRW-304':['Браузер','Вкладка закрыта аварийно','Заново откройте вкладку и проверьте результат.'],
  'BRW-305':['Браузер','Страница сообщила об ошибке','Сверьте состояние страницы. Текст консоли не сохраняется.'],
  'WF-401':['Воркфлоу','Операция не выполнена','Проверьте схему и последнюю активность запуска.'],
  'WF-402':['Воркфлоу','Неопределённый исход шага','Проверьте эффекты и выберите действие в восстановлении.'],
  'WF-403':['Воркфлоу','Повреждена ревизия или позиция','Сверьте опубликованную схему и уже выполненные действия. Не перезапускайте автоматически.'],
  'FS-501':['Проект','Операция с проектом недоступна','Проверьте расположение и доступность файлов.'],
  'RV-601':['Откат','Возврат не подтверждён','Сверьте файлы и заново получите план возврата.'],
  'AG-701':['Агенты','Операция агента не выполнена','Проверьте закреплённую ревизию и права.'],
  'LOG-801':['Диагностика','Журнал недоступен','Проверьте место и права записи профиля.'],
} as const;
export type ErrorCode=keyof typeof errors;
export const isErrorCode=(code:unknown):code is ErrorCode=>typeof code==='string'&&Object.hasOwn(errors,code);
export type LogQuery={type:'logs.read';projectId?:string;code?:ErrorCode;before?:number};
const loggedTools=new Set(['browser_tabs','browser_snapshot','browser_find','browser_wait','browser_screenshot','browser_headless',
  'browser_fill_form','browser_hover','browser_check','browser_select','browser_click','browser_fill','browser_press','browser_scroll','browser_click_at','browser_drag']);
export const isLoggedTool=(tool:unknown):tool is string=>typeof tool==='string'&&loggedTools.has(tool);
export type DiagnosticEntry={seq:number;at:number;code:ErrorCode;trace?:string;tool?:string};
export type LogPage={kind:'logs';entries:DiagnosticEntry[];more:boolean;bytes:number;capacity:number;degraded:boolean};
export type InsightsRequest=UsageRequest|LogQuery;
export function isInsightsRequest(input:unknown):input is InsightsRequest{
  if(!input||typeof input!=='object'||Array.isArray(input))return false;
  const r=input as Record<string,unknown>;
  if(r.projectId!==undefined&&(typeof r.projectId!=='string'||!r.projectId.trim()||r.projectId.length>128||r.projectId.includes('\0')))return false;
  if(r.type==='usage.report')return Object.keys(r).every(k=>['type','projectId','days','interval','group','offset'].includes(k))
    &&(r.days===7||r.days===30||r.days===90||r.days===365)&&(r.interval==='day'||r.interval==='week')
    &&(r.group==='model'||r.group==='agent'||r.group==='workflow'||r.group==='run')
    &&(r.offset===undefined||(typeof r.offset==='number'&&Number.isSafeInteger(r.offset)&&r.offset>=0&&r.offset<=1_000_000));
  return r.type==='logs.read'&&Object.keys(r).every(k=>['type','projectId','code','before'].includes(k))
    &&(r.code===undefined||isErrorCode(r.code))&&(r.before===undefined||(typeof r.before==='number'&&Number.isSafeInteger(r.before)&&r.before>0));
}
