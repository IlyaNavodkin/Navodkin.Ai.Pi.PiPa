// flag-icons (MIT), bundled locally by Vite. Windows lacks flag emoji glyphs.
const flags = import.meta.glob('../../../../node_modules/flag-icons/flags/4x3/*.svg', {
  eager: true, import: 'default', query: '?url&no-inline'
})
const region = window.piPa?.region || new Intl.Locale(navigator.language).region
export const countryFlag = region && Object.entries(flags).find(([key]) =>
  key.endsWith('/' + region.toLowerCase() + '.svg'))?.[1]
