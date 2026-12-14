import fs from "node:fs/promises";
import path from "node:path";
import { createReadStream } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createLocalChatService } from "./chat/local-chat-service.js";

dotenv.config({ path: new URL("./.env", import.meta.url) });

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 4177;
const MAX_BODY_BYTES = 16 * 1024;
const MIME_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
]);

function jsonResponse(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

async function readJsonBody(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("Request body is too large");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON");
    error.statusCode = 400;
    throw error;
  }
}

function isLocalHost(hostname, port) {
  return new Set([`localhost:${port}`, `127.0.0.1:${port}`]).has(hostname);
}

async function serveStatic(request, response, staticDir) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  } catch {
    jsonResponse(response, 400, { error: "Invalid URL" });
    return;
  }
  const requestedPath = pathname === "/" ? "index.html" : pathname.slice(1);
  const target = path.resolve(staticDir, requestedPath);
  if (target !== staticDir && !target.startsWith(`${staticDir}${path.sep}`)) {
    jsonResponse(response, 403, { error: "Path is outside the frontend directory" });
    return;
  }

  try {
    const stats = await fs.stat(target);
    if (!stats.isFile()) throw Object.assign(new Error("Not a file"), { code: "ENOENT" });
    response.writeHead(200, {
      "Content-Type": MIME_TYPES.get(path.extname(target)) || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:",
      "Cache-Control": target.endsWith("index.html") ? "no-cache" : "public, max-age=3600",
    });
    createReadStream(target).pipe(response);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    jsonResponse(response, 404, { error: "Frontend asset not found" });
  }
}

export function createLocalServer({
  service,
  port = DEFAULT_PORT,
  staticDir = path.join(ROOT, "frontend", "dist"),
  onSseClient = () => {},
} = {}) {
  if (!service) throw new Error("A local chat service is required");
  const server = createHttpServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    try {
      const actualPort = server.address()?.port || port;
      const allowedOrigins = new Set([
        `http://localhost:${actualPort}`,
        `http://127.0.0.1:${actualPort}`,
        "http://localhost:5173",
        "http://127.0.0.1:5173",
      ]);
      if (!isLocalHost(request.headers.host, actualPort)) {
        jsonResponse(response, 403, { error: "Host is not allowed" });
        return;
      }
      if (
        url.pathname.startsWith("/api/") &&
        request.headers.origin &&
        !allowedOrigins.has(request.headers.origin)
      ) {
        jsonResponse(response, 403, { error: "Request origin is not allowed" });
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/events") {
        response.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        response.write(": connected\n\n");
        onSseClient(response, request);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/history") {
        jsonResponse(response, 200, { records: await service.getHistory() });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/logs") {
        jsonResponse(response, 200, { records: await service.getLogs() });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/approvals") {
        jsonResponse(response, 200, { approvals: service.getPendingApprovals() });
        return;
      }

      const attachmentMatch = url.pathname.match(/^\/api\/attachments\/([0-9a-f-]{36})$/i);
      if (request.method === "GET" && attachmentMatch) {
        const attachment = await service.downloadAttachment(attachmentMatch[1]);
        if (!attachment) {
          jsonResponse(response, 404, { error: "Attachment is unavailable" });
          return;
        }
        response.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${attachment.name}"`,
          "Content-Length": attachment.bytes.length,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(attachment.bytes);
        return;
      }

      if (request.method === "POST") {
        if (!String(request.headers["content-type"] || "").startsWith("application/json")) {
          jsonResponse(response, 415, { error: "Content-Type must be application/json" });
          return;
        }
        const body = await readJsonBody(request);
        if (url.pathname === "/api/chat") {
          const submitted = await service.submitMessage(body.message);
          jsonResponse(response, 202, submitted);
          return;
        }

        const decisionMatch = url.pathname.match(
          /^\/api\/approvals\/([0-9a-f-]{36})\/(approve|deny)$/i
        );
        if (decisionMatch) {
          const decision = decisionMatch[2] === "approve" ? "approved" : "denied";
          const accepted = await service.decideApproval(decisionMatch[1], decision);
          if (!accepted) {
            jsonResponse(response, 404, { error: "Approval is no longer pending" });
            return;
          }
          jsonResponse(response, 200, { decision });
          return;
        }
      }

      if (request.method === "GET") {
        try {
          await fs.access(staticDir);
          await serveStatic(request, response, staticDir);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          jsonResponse(response, 404, {
            error: "Frontend is not built. Start the Vite frontend during development.",
          });
        }
        return;
      }
      jsonResponse(response, 404, { error: "Not found" });
    } catch (error) {
      if (response.headersSent) {
        response.destroy(error);
        return;
      }
      jsonResponse(response, error.statusCode || 500, {
        error: error.message || "Internal server error",
      });
    }
  });

  return server;
}

export function startLocalServer({
  port = Number(process.env.PORT) || DEFAULT_PORT,
} = {}) {
  const clients = new Set();
  const service = createLocalChatService({
    publish(event) {
      const data = `data: ${JSON.stringify(event)}\n\n`;
      for (const client of clients) client.write(data);
    },
  });
  const server = createLocalServer({
    service,
    port,
    onSseClient(response, request) {
      clients.add(response);
      response.on("close", () => clients.delete(response));
    },
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`Koda local server listening at http://127.0.0.1:${port}`);
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startLocalServer();
}
