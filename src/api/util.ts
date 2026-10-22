import type { IncomingMessage, ServerResponse } from "http";
import os from "os";

const MAX_BODY_BYTES = 1_000_000;

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        reject(new ApiError(413, "Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

export async function readJson<T = any>(req: IncomingMessage): Promise<T> {
  const raw = await readBody(req);
  if (!raw.trim()) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new ApiError(400, "Request body is not valid JSON");
  }
}

/** Host routes require HOST_PIN when it is set. */
export function isHost(req: IncomingMessage, url: URL): boolean {
  const pin = process.env.HOST_PIN;
  if (!pin) return true;
  return req.headers["x-host-pin"] === pin || url.searchParams.get("pin") === pin;
}

/** Addresses phones on the same Wi-Fi can open, e.g. http://192.168.1.20:3000 */
export function lanUrls(port: number): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((n): n is os.NetworkInterfaceInfo => !!n && n.family === "IPv4" && !n.internal)
    // Home Wi-Fi addresses first; Docker and VPN adapters last
    .sort((a, b) => Number(!a.address.startsWith("192.168.")) - Number(!b.address.startsWith("192.168.")))
    .map((n) => `http://${n.address}:${port}`);
}

/**
 * The address guests' phones use: PUBLIC_URL if set (a tunnel or hosted
 * server), otherwise this laptop's address on the home Wi-Fi.
 */
export function guestBaseUrl(port: number): string | undefined {
  return process.env.PUBLIC_URL?.replace(/\/+$/, "") || lanUrls(port)[0];
}
