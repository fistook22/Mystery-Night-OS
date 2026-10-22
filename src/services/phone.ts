const DEFAULT_COUNTRY_CODE = process.env.DEFAULT_COUNTRY_CODE ?? "972";

/**
 * Normalizes a phone number to digits-only international format, the form
 * WhatsApp uses in webhooks: "050-123 4567", "+972501234567" and
 * "00972501234567" all become "972501234567".
 */
export function normalizePhone(input: string | undefined | null): string {
  let digits = String(input ?? "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0")) digits = DEFAULT_COUNTRY_CODE + digits.slice(1);
  return digits;
}

export function toE164(phone: string): string {
  return phone ? `+${normalizePhone(phone)}` : "";
}

export function samePhone(a: string, b: string): boolean {
  const na = normalizePhone(a);
  return !!na && na === normalizePhone(b);
}
