import type { IncomingMessage, ServerResponse } from "http";
import type { SSERole } from "../types";
import { stateManager } from "../services/state";

export function handleSSE(req: IncomingMessage, res: ServerResponse, role: SSERole, token?: string): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  // Tell the browser to reconnect quickly if the connection drops
  res.write("retry: 2000\n\n");

  const clientId = stateManager.registerSSEClient(res, role, token);

  // Heartbeat keeps the connection alive through proxies and tunnels
  const heartbeat = setInterval(() => {
    try {
      res.write(": heartbeat\n\n");
    } catch {
      cleanup();
    }
  }, 20000);

  function cleanup() {
    clearInterval(heartbeat);
    stateManager.removeSSEClient(clientId);
  }

  req.on("close", cleanup);
  req.on("error", cleanup);
}
