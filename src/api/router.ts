import type { IncomingMessage, ServerResponse } from "http";
import type { SSERole } from "../types";
import * as host from "./host";
import { handleSSE } from "./sse";
import { handleWhatsAppVerify, handleWhatsAppWebhook } from "./webhook";
import { guestView } from "./guest";
import { runPreflight } from "./preflight";
import { serveStatic } from "./static";
import { ApiError, isHost, json, lanUrls, publicUrl, readJson } from "./util";
import { listScenarios, loadScenario } from "../services/scenario";
import { stateManager } from "../services/state";
import { businessNumber, inviteTemplateName, isWhatsAppConfigured } from "../services/whatsapp";

const PORT = parseInt(process.env.PORT ?? "3000", 10);

type Handler = (body: any) => unknown;

// POST /api/host/<action>
const HOST_ACTIONS: Record<string, Handler> = {
  setup: host.setup,
  invite: host.invite,
  brief: host.brief,
  start: host.start,
  next: host.next,
  pause: host.pause,
  resume: host.resume,
  wildcard: host.wildcard,
  auto: host.setAutoAdvance,
  reset: host.reset,
  "test-message": host.testMessage,
};

export async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const { pathname } = url;
  const method = req.method ?? "GET";

  try {
    if (pathname === "/api/health") return json(res, 200, { ok: true });

    if (pathname === "/api/config" && method === "GET") {
      return json(res, 200, {
        pinRequired: !!process.env.HOST_PIN,
        publicUrl: publicUrl(),
        lanUrls: lanUrls(PORT),
        whatsapp: { configured: isWhatsAppConfigured(), template: inviteTemplateName() ?? null, joinNumber: businessNumber() ?? null },
      });
    }

    if (pathname === "/api/events" && method === "GET") {
      const role = (url.searchParams.get("role") ?? "screen") as SSERole;
      if (role === "host" && !isHost(req, url)) throw new ApiError(401, "Wrong PIN");
      if (!["host", "screen", "guest"].includes(role)) throw new ApiError(400, "Unknown role");
      return handleSSE(req, res, role, url.searchParams.get("token") ?? undefined);
    }

    if (pathname === "/api/webhook/whatsapp") {
      if (method === "GET") return handleWhatsAppVerify(res, url);
      if (method === "POST") return await handleWhatsAppWebhook(req, res);
    }

    const guestMatch = pathname.match(/^\/api\/guest\/([0-9a-f]{8})$/i);
    if (guestMatch && method === "GET") return json(res, 200, guestView(guestMatch[1].toLowerCase()));

    if (pathname === "/api/scenarios" && method === "GET") return json(res, 200, listScenarios());

    // ── Host-only below ──
    if (pathname.startsWith("/api/")) {
      if (!isHost(req, url)) throw new ApiError(401, "Wrong PIN");

      const scenarioMatch = pathname.match(/^\/api\/scenarios\/([a-z0-9-]+)$/i);
      if (scenarioMatch && method === "GET") return json(res, 200, loadScenario(scenarioMatch[1]));

      if (pathname === "/api/state" && method === "GET") return json(res, 200, stateManager.getState());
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
