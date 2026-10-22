import "./env"; // must stay first: services read process.env when they load
import http from "http";
import { route } from "./api/router";
import { guestBaseUrl } from "./api/util";
import { startAutoAdvance } from "./services/orchestrator";
import { isClaudeConfigured } from "./services/claude";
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
  const mode = (on: boolean, label: string) => `${on ? "✔" : "·"} ${label}${on ? "" : " off (optional)"}`;
  console.log(`
  MYSTERY NIGHT OS

  Host dashboard   http://localhost:${PORT}/host
  TV screen        http://localhost:${PORT}/screen
  Guests join at   ${guestBaseUrl(PORT) ?? "(not on a network — connect to Wi-Fi)"}/join

  ${mode(isClaudeConfigured(), "Claude")}
  ${mode(isTwilioConfigured(), "Voice calls")}
  ${process.env.HOST_PIN ? "✔ Host PIN set" : "· No HOST_PIN (fine on a home network)"}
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
