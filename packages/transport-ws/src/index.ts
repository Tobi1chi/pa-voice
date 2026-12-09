import { randomBytes, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import type { AudioTransport, PeerHello } from "@pa-voice/core";
import { acceptPeer } from "./peer.ts";

export { decodeDownlink, encodeDownlink, protocolVersion } from "./protocol.ts";

const defaultWebRoot = fileURLToPath(new URL("../../web/", import.meta.url));
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}

export function loadOrCreateToken(dataDir: string): string {
  return loadOrCreateTokenIn(join(dataDir, "pa-voice"));
}

export function loadOrCreateTokenIn(directory: string): string {
  const path = join(directory, "token");
  try {
    return readFileSync(path, "utf8").trim();
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("base64url");
  const temporary = join(directory, `.token-${randomUUID()}`);
  writeFileSync(temporary, `${token}\n`, { flag: "wx", mode: 0o600 });
  try {
    // Publish the complete token without overwriting another process's token.
    linkSync(temporary, path);
    return token;
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    return readFileSync(path, "utf8").trim();
  } finally {
    unlinkSync(temporary);
  }
}

function originAllowed(request: IncomingMessage, allowed: string[]): boolean {
  const { origin, host } = request.headers;
  if (origin === undefined || allowed.includes(origin)) return true;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      (url.host === host?.toLowerCase() || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  } catch {
    return false;
  }
}

async function serve(root: string, request: IncomingMessage, response: ServerResponse) {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "GET") {
    response.writeHead(405, { Allow: "GET" }).end("只支持 GET 请求");
    return;
  }
  try {
    const path = decodeURIComponent((request.url ?? "").split("?")[0]);
    if (!path.startsWith("/") || path.includes("\\") || path.includes("\0") ||
        path.split("/").some((part) => part === ".." || part.startsWith("."))) {
      response.writeHead(403).end("禁止访问");
      return;
    }
    const actualRoot = await realpath(root);
    const file = await realpath(resolve(actualRoot, `.${path === "/" ? "/index.html" : path}`));
    const fromRoot = relative(actualRoot, file);
    if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
      response.writeHead(403).end("禁止访问");
      return;
    }
    if (!(await stat(file)).isFile()) {
      response.writeHead(404).end("文件不存在");
      return;
    }
    const content = await readFile(file);
    response.writeHead(200, { "Content-Type": mime[extname(file)] ?? "application/octet-stream" }).end(content);
  } catch (error) {
    if (error instanceof URIError) response.writeHead(400).end("无效的请求地址");
    else if (["ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "")) response.writeHead(404).end("文件不存在");
    else response.writeHead(500).end("无法读取文件");
  }
}

export function createWsTransport(options: {
  host?: string;
  port?: number;
  token?: string | null;
  webRoot?: string;
  helloTimeoutMs?: number;
  allowedOrigins?: string[];
  authorize?: (token: string, hello: PeerHello) => PeerHello | undefined;
} = {}): AudioTransport {
  const { host = "127.0.0.1", port = 0, webRoot = defaultWebRoot, helloTimeoutMs = 5_000, allowedOrigins = [] } = options;
  let server: Server | undefined;
  let sockets: WebSocketServer | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;

  return {
    id: "ws",
    async start(onPeer) {
      if (server || stopping) throw new Error("WebSocket 传输已启动");
      const token = options.token === undefined
        ? loadOrCreateToken(process.env.PA_DATA_DIR || join(homedir(), ".local", "share"))
        : options.token;
      const http = createServer((request, response) => { void serve(webRoot, request, response); });
      // Validate size per message after decoding so oversized messages do not close the connection.
      const websocket = new WebSocketServer({ noServer: true, maxPayload: 0, skipUTF8Validation: true });
      server = http;
      sockets = websocket;
      http.on("upgrade", (request, socket, head) => {
        if (request.url !== "/ws" || !originAllowed(request, allowedOrigins) || stopping) {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", () => socket.destroy());
          return;
        }
        websocket.handleUpgrade(request, socket, head, (ws) => acceptPeer(ws, token, helloTimeoutMs, onPeer, options.authorize));
      });
      starting = new Promise<void>((ready, reject) => {
        http.once("error", reject);
        http.listen(port, host, () => {
          http.off("error", reject);
          ready();
        });
      });
      try {
        await starting;
      } catch (error) {
        websocket.close();
        server = undefined;
        sockets = undefined;
        throw error;
      } finally {
        starting = undefined;
      }
      const address = http.address();
      if (!address || typeof address === "string") throw new Error("无法读取监听地址");
      const urlHost = host.includes(":") ? `[${host}]` : host;
      return { url: `http://${urlHost}:${address.port}` };
    },
    stop() {
      if (stopping) return stopping;
      if (!server || !sockets) return Promise.resolve();
      const http = server;
      const websocket = sockets;
      const startup = starting;
      stopping = (async () => {
        if (startup) {
          try {
            await startup;
          } catch {
            return;
          }
        }
        for (const ws of websocket.clients) ws.terminate();
        const websocketClosed = new Promise<void>((done) => websocket.close(() => done()));
        const httpClosed = new Promise<void>((done) => http.close(() => done()));
        http.closeAllConnections();
        await Promise.all([websocketClosed, httpClosed]);
      })().finally(() => {
        server = undefined;
        sockets = undefined;
        stopping = undefined;
      });
      return stopping;
    },
  };
}
