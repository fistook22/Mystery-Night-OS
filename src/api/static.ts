import type { ServerResponse } from "http";
import fs from "fs";
import path from "path";

const publicDir = path.join(process.cwd(), "public");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".woff2": "font/woff2",
};

const PAGES: Record<string, string> = {
  "/": "/host/index.html",
  "/host": "/host/index.html",
  "/screen": "/screen/index.html",
  "/demo": "/demo.html",
  "/join": "/join/index.html",
};

export function serveStatic(res: ServerResponse, pathname: string): void {
  let filePath = PAGES[pathname.replace(/\/+$/, "") || "/"] ?? pathname;
  // Guest private pages: /g/<token>
  if (/^\/g\/[0-9a-f]{8}\/?$/i.test(pathname)) filePath = "/guest/index.html";

  const fullPath = path.join(publicDir, decodeURIComponent(filePath));
  if (!fullPath.startsWith(publicDir + path.sep)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }

  res.writeHead(200, {
    "Content-Type": MIME[path.extname(fullPath).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  fs.createReadStream(fullPath).pipe(res);
}
