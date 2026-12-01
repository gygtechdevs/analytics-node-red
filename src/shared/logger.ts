/** Lean structured logger: one JSON line per call, secrets and phone-like keys redacted. */
type Fields = Record<string, unknown>;

const SECRET_KEY = /token|secret|authorization|api[-_]?key|password|cookie/i;
const PHONE_KEY = /^(conv|conversation(id)?|to|from|phone|recipient)$/i;

function redact(fields: Fields): Fields {
  const out: Fields = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = SECRET_KEY.test(key) || PHONE_KEY.test(key) ? '***' : value;
  }
  return out;
}

function line(level: string, event: string, fields: Fields): string {
  return JSON.stringify({ ts: new Date().toISOString(), level, event, ...redact(fields) });
}

export function logInfo(event: string, fields: Fields = {}): void {
  console.log(line('info', event, fields));
}

export function logWarn(event: string, fields: Fields = {}): void {
  console.warn(line('warn', event, fields));
}

export function logError(event: string, error: unknown, fields: Fields = {}): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(line('error', event, { ...fields, error: message }));
}
