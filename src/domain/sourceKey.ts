/** Meta's numeric id of one of OUR business accounts. */
const WHATSAPP_SOURCE_KEY = /^\d{5,32}$/;
/** Public id of a web widget. A letter is required, so an all-digit end-user number never fits. */
const WEB_SOURCE_KEY = /^(?=.*[A-Za-z])[A-Za-z0-9._:-]{1,128}$/;

export function isValidSourceKey(channel: string, value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return (channel === 'whatsapp' ? WHATSAPP_SOURCE_KEY : WEB_SOURCE_KEY).test(value);
}
