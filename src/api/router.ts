import type { IncomingMessage, ServerResponse } from "http";
import QRCode from "qrcode";
import type { SSERole } from "../types";
import * as host from "./host";
import { handleSSE } from "./sse";
import { guestView, joinByCode } from "./guest";
import { runPreflight } from "./preflight";
import { serveStatic } from "./static";
import { ApiError, guestBaseUrl, isHost, json, lanUrls, readJson } from "./util";
import { listScenarios, loadScenario } from "../services/scenario";
import { stateManager } from "../services/state";

const PORT = parseInt(process.env.PORT ?? "3000", 10);

type Handler = (body: any) => unknown;

// POST /api/host/<action>
const HOST_ACTIONS: Record<string, Handler> = {
  setup: host.setup,
  brief: host.brief,
  mark: host.mark,
  start: host.start,
  next: host.next,
  pause: host.pause,
  resume: host.resume,
  wildcard: host.wildcard,
  auto: host.setAutoAdvance,
  "show-join": host.showJoin,
  reset: host.reset,
};

export async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const { pathname } = url;
  const method = req.method ?? "GET";

  try {
    if (pathname === "/api/health") return json(res, 200, { ok: true });

    if (pathname === "/api/config" && method === "GET") {
      return json(res, 200, { pinRequired: !!process.env.HOST_PIN, guestBaseUrl: guestBaseUrl(PORT), lanUrls: lanUrls(PORT) });
    }

    // QR code for the TV: opens the join page on the guests' phones
    if (pathname === "/api/join-qr.svg" && method === "GET") {
      const svg = await QRCode.toString(`${guestBaseUrl(PORT) ?? `http://localhost:${PORT}`}/join`, { type: "svg", margin: 1 });
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
      return void res.end(svg);
    }

    if (pathname === "/api/join" && method === "POST") {
      const { code } = await readJson<{ code?: string }>(req);
      return json(res, 200, joinByCode(String(code ?? "")));
    }

    if (pathname === "/api/events" && method === "GET") {
      const role = (url.searchParams.get("role") ?? "screen") as SSERole;
      if (!["host", "screen", "guest"].includes(role)) throw new ApiError(400, "Unknown role");
      if (role === "host" && !isHost(req, url)) throw new ApiError(401, "Wrong PIN");
      return handleSSE(req, res, role, url.searchParams.get("token") ?? undefined);
    }

    const guestMatch = pathname.match(/^\/api\/guest\/([0-9a-f]{8})$/i);
    if (guestMatch && method === "GET") return json(res, 200, guestView(guestMatch[1].toLowerCase()));

    if (pathname === "/api/scenarios" && method === "GET") return json(res, 200, listScenarios());

    // ── Host-only below ──
    if (pathname.startsWith("/api/")) {
      if (!isHost(req, url)) throw new ApiError(401, "Wrong PIN");

      const scenarioMatch = pathname.match(/^\/api\/scenarios\/([a-z0-9-]+)$/i);
      if (scenarioMatch && method === "GET") return json(res, 200, loadScenario(scenarioMatch[1]));

      if (pathname === "/api/state" && method === "GET") {
        const s = stateManager.getState();
        return json(res, 200, s && { ...s, online: stateManager.onlineGuests() });
      }
      if (pathname === "/api/preflight" && method === "GET") return json(res, 200, await runPreflight());

      const action = pathname.match(/^\/api\/host\/([a-z-]+)$/)?.[1];
      if (action && method === "POST" && HOST_ACTIONS[action]) {
        return json(res, 200, await HOST_ACTIONS[action](await readJson(req)));
      }
      throw new ApiError(404, "Unknown API route");
    }

    serveStatic(res, pathname);
  } catch (err) {
    if (res.headersSent) return;
    if (err instanceof ApiError) return json(res, err.status, { error: err.message });
    const message = (err as Error).message ?? "Internal server error";
    console.error("[Router] Error:", err);
    // "No active session" and scenario problems are things the host can act on
    json(res, /No active session|Scenario/.test(message) ? 400 : 500, { error: message });
  }
}
