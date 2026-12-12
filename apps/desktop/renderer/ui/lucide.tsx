/* Icons from Lucide 0.468.0 (f12b0de177fbc2a6795e99be065887e72b237123); ISC/Feather MIT, see third-party. */
import type {ReactNode} from 'react'
const paths={
  'arrow-left':<path d="M12 19 5 12l7-7m7 7H5"/>,
  'arrow-right':<path d="m12 5 7 7-7 7M5 12h14"/>,
  'rotate-cw':<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5"/>,
  'zap':<path d="M13 2 3 14h8l-1 8 11-13h-9l1-7Z"/>,
  'rotate-ccw':<path d="M3 12a9 9 0 1 0 2.64-6.36L3 8M3 3v5h5"/>,
  'arrow-up':<><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></>,
  'chevron-down':<path d="m6 9 6 6 6-6"/>,
  'chevron-right':<path d="m9 18 6-6-6-6"/>,
  'square':<rect width="18" height="18" x="3" y="3" rx="2"/>,
  'paperclip':<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>,
  'copy':<><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></>,
  'check':<path d="M20 6 9 17l-5-5"/>,
  // Pi Pa's own small line symbols share the Lucide size, stroke and accessible wrapper.
  sun:<><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></>,
  moon:<path d="M20.7 14a9 9 0 0 1-10.8-11 9.1 9.1 0 1 0 10.8 11Z"/>,
  navigation:<><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></>,
  context:<><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M15 4v16"/></>,
  pin:<path d="M14 3l7 7-4 1-5 5-1 5-8-8 5-1 5-5Z M7 17l-5 5"/>,
  more:<><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></>,
  search:<><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></>,
  globe:<><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/></>,
  write:<path d="m4 15 12-12 5 5L9 20l-6 1Zm9-9 5 5M3 21h18"/>,
  branch:<><circle cx="6" cy="5" r="3"/><circle cx="18" cy="7" r="3"/><circle cx="6" cy="19" r="3"/><path d="M6 8v8m12-6q-1 5-7 5H6"/></>,
  chart:<path d="M4 3v17h17M8 16v-5m5 5V5m5 11V8"/>,
  log:<><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M7 8h2m3 0h5M7 12h2m3 0h5M7 16h2m3 0h3"/></>,
  chat:<path d="M6 4h12q3 0 3 3v8q0 3-3 3H9l-6 3V7q0-3 3-3Z"/>,
  play:<path d="M6 4v16l14-8Z"/>,
  inbox:<><path d="m3 13 3-9h12l3 9v6H3v-6ZM3 13h5l2 3h4l2-3h5"/></>,
  agent:<><rect x="3" y="7" width="18" height="13" rx="4"/><path d="M12 7V3H9m-1 9v2m8-2v2"/></>,
  flow:<><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/><path d="M6 10v5q0 3 3 3h5m4-4V9q0-3-3-3h-5"/></>,
  controls:<><path d="M3 7h3m6 0h9M3 17h9m6 0h3"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/></>,
  refresh:<path d="M20 5v6h-6M4 19v-6h6m10-2a8 8 0 0 0-15-3m-1 5a8 8 0 0 0 15 3"/>,
  plus:<path d="M5 12h14m-7-7v14"/>,
  folder:<path d="M3 6q0-2 2-2h5l3 3h6q2 0 2 2v9q0 2-2 2H5q-2 0-2-2Z"/>,
  file:<path d="M5 3h9l5 5v13H5ZM14 3v6h5M8 13h8m-8 4h5"/>,
  command:<><rect x="2" y="4" width="20" height="16" rx="3"/><path d="m6 9 3 3-3 3m6 0h5"/></>,
  focus:<><path d="M4 8V4h4m8 0h4v4m0 8v4h-4m-8 0H4v-4"/><circle cx="12" cy="12" r="4"/></>,
  bell:<path d="M4 17h16l-2-3v-4a6 6 0 0 0-12 0v4Zm6 3q2 2 4 0"/>,
  clock:<><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></>,
  close:<path d="m6 6 12 12M6 18 18 6"/>,
} satisfies Record<string,ReactNode>
export function Icon({name,size=16}:{name:keyof typeof paths;size?:number}){
  return <svg className="pipa-lucide" aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>
}
