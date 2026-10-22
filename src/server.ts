import "./env"; // must stay first: services read process.env when they load
import http from "http";
import { route } from "./api/router";
import { lanUrls, publicUrl } from "./api/util";
import { startAutoAdvance } from "./services/orchestrator";
import { isClaudeConfigured } from "./services/claude";
import { isWhatsAppConfigured } from "./services/whatsapp";
import { isTwilioConfigured } from "./services/twilio";

const PORT = parseInt(process.env.PORT ?? "3000", 10);

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    console.error("[Server] Unhandled error:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  });
});

server.listen(PORT, () => {
  const mode = (on: boolean, label: string) => `${on ? "✔" : "⚠"} ${label}${on ? "" : " (mock: logged only)"}`;
  console.log(`
  MYSTERY NIGHT OS

  Host dashboard   http://localhost:${PORT}/host
  TV screen        http://localhost:${PORT}/screen
${lanUrls(PORT).map((u) => `  On your Wi-Fi    ${u}`).join("\n")}
${publicUrl() ? `  Public address   ${publicUrl()}` : "  Public address   not set (PUBLIC_URL) — WhatsApp replies can't arrive"}

  ${mode(isClaudeConfigured(), "Claude")}
  ${mode(isWhatsAppConfigured(), "WhatsApp")}
  ${mode(isTwilioConfigured(), "Voice calls")}
  ${process.env.HOST_PIN ? "✔ Host PIN set" : "⚠ No HOST_PIN — anyone who can reach this server can control the night"}
`);
});

startAutoAdvance();

server.on("error", (err) => {
  console.error("[Server] Fatal error:", err);
  process.exit(1);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    console.log("\n[Server] Shutting down. Progress is saved; restart to continue the night.");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
