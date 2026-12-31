import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve("/app/dist");
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

http.createServer((req, res) => {
  const set = (key, value) => res.setHeader(key, value);
  set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  set("X-Content-Type-Options", "nosniff");
  set("Referrer-Policy", "strict-origin-when-cross-origin");
  set("X-Frame-Options", "SAMEORIGIN");
  set("Content-Security-Policy", "object-src 'none'; base-uri 'self'; frame-ancestors 'self'; upgrade-insecure-requests");

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405);
    return res.end();
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    res.writeHead(400);
    return res.end();
  }

  let file = path.resolve(root, "." + pathname);
  if (file !== root && !file.startsWith(root + path.sep)) {
    res.writeHead(400);
    return res.end();
  }

  try {
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(root, "index.html");
    }
    if (!fs.existsSync(file)) {
      res.writeHead(404);
      return res.end("Not found");
    }
    const stat = fs.statSync(file);
    set("Content-Type", types[path.extname(file).toLowerCase()] || "application/octet-stream");
    set("Cache-Control", path.basename(file) === "index.html" ? "no-cache" : "public, max-age=3600");
    set("Content-Length", stat.size);
    res.writeHead(200);
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  } catch {
    res.writeHead(500);
    res.end();
  }
}).listen(Number(process.env.PORT || 8080), "0.0.0.0");
