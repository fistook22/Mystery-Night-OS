export class HttpError extends Error {
  constructor(message: string, public status: number, public body: unknown) {
    super(message);
  }
}

/**
 * fetch with a timeout that throws on non-2xx, so a failed WhatsApp or Twilio
 * call surfaces as an error instead of being silently logged as a success.
 */
export async function request(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<unknown> {
  const { timeoutMs = 15000, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const reason = (err as Error).name === "TimeoutError" ? `timed out after ${timeoutMs / 1000}s` : (err as Error).message;
    throw new HttpError(`Request to ${new URL(url).host} failed: ${reason}`, 0, null);
  }
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* keep raw text */ }
  if (!res.ok) {
    const apiMessage = (body as any)?.error?.message ?? (body as any)?.message ?? text.slice(0, 200);
    throw new HttpError(`${new URL(url).host} returned ${res.status}: ${apiMessage}`, res.status, body);
  }
  return body;
}
