// Leave space for the text and attachments within the worker's one MiB line.
export const MAX_CHAT_PNG_BYTES = 384 * 1024
export interface ChatImage {
  width: number
  height: number
  base64: string
}

export function isChatImage(value: unknown): value is ChatImage {
  if (!value || typeof value !== 'object') return false
  const image = value as ChatImage
  return Object.keys(value).length === 3 &&
    Number.isInteger(image.width) && image.width > 0 && image.width <= 1600 &&
    Number.isInteger(image.height) && image.height > 0 && image.height <= 1200 &&
    typeof image.base64 === 'string' && image.base64.length <= 4 * Math.ceil(MAX_CHAT_PNG_BYTES/3) &&
    /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(image.base64)
}
