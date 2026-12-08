"use strict";

const fs = require("fs");
const path = require("path");
const net = require("net");
const http = require("http");
const https = require("https");
const tls = require("tls");

const HOST = process.env.QUOTA_BRIDGE_HOST || "127.0.0.1";
const PORT = Number(process.env.QUOTA_BRIDGE_PORT || 18379);
const CACHE_TTL_MS = Number(process.env.QUOTA_CACHE_TTL_MS || 60_000);
const BG_REFRESH_MS = Number(process.env.QUOTA_BG_REFRESH_MS || 120_000);
const STALE_FALLBACK_MAX_MS = 30 * 60_000;
const AUTH_TOKEN = (process.env.QUOTA_BRIDGE_TOKEN || "").trim();
const EXPLICIT_PROXY = (process.env.QUOTA_BRIDGE_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || "").trim();
const LOG_PATH = path.join(__dirname, "bridge.log");
const MAX_LOG_BYTES = 512 * 1024;

function log(level, msg, extra) {
  try {
    if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > MAX_LOG_BYTES) {
      fs.renameSync(LOG_PATH, LOG_PATH + ".1");
    }
    const line = `[${new Date().toISOString()}] [${level}] ${msg}${extra ? " " + JSON.stringify(extra) : ""}\n`;
    fs.appendFileSync(LOG_PATH, line, "utf8");
  } catch {
    // ignore log failures
  }
}

// ============================================================================
// Proxy auto-detection (env -> local Clash/proxy ports -> direct)
// ============================================================================
let detectedProxyCache = { url: EXPLICIT_PROXY || null, checkedAt: 0 };

function probeTcpPort(host, port, timeoutMs = 300) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        sock.destroy();
        resolve(ok);
      }
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on("connect", () => finish(true));
    sock.on("error", () => finish(false));
  });
}

async function resolveProxyUrl() {
  if (EXPLICIT_PROXY) return EXPLICIT_PROXY;
  if (Date.now() - detectedProxyCache.checkedAt < 60_000) {
    return detectedProxyCache.url;
  }
  for (const port of [7897, 7890, 10809, 7891]) {
    if (await probeTcpPort("127.0.0.1", port)) {
      detectedProxyCache = { url: `http://127.0.0.1:${port}`, checkedAt: Date.now() };
      return detectedProxyCache.url;
    }
  }
  detectedProxyCache = { url: null, checkedAt: Date.now() };
  return null;
}

function directHttpsRequest(targetUrl, { method = "GET", headers = {}, body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method,
        headers: {
          ...headers,
          ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("direct https timeout")));
    if (body) req.write(body);
    req.end();
  });
}

function proxyHttpsRequest(targetUrl, { method = "GET", headers = {}, body = null, proxy, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const p = new URL(proxy);
    const targetPort = u.port || 443;
    let settled = false;
    const finishErr = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const connectReq = http.request({
      host: p.hostname,
      port: Number(p.port || 80),
      method: "CONNECT",
      path: `${u.hostname}:${targetPort}`,
      timeout: timeoutMs,
    });

    connectReq.on("error", finishErr);
    connectReq.on("timeout", () => {
      connectReq.destroy();
      finishErr(new Error("proxy connect timeout"));
    });

    connectReq.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return finishErr(new Error(`proxy CONNECT ${res.statusCode}`));
      }
      const tlsSocket = tls.connect({ socket, servername: u.hostname });
      tlsSocket.on("error", finishErr);

      const hreq = https.request(
        {
          host: u.hostname,
          port: targetPort,
          path: u.pathname + u.search,
          method,
          headers: {
            ...headers,
            ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
          },
          createConnection: () => tlsSocket,
          timeout: timeoutMs,
        },
        (hres) => {
          const chunks = [];
          hres.on("data", (c) => chunks.push(c));
          hres.on("end", () => {
            if (!settled) {
              settled = true;
              resolve({ status: hres.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") });
            }
          });
        }
      );
      hreq.on("error", finishErr);
      hreq.on("timeout", () => {
        hreq.destroy();
        finishErr(new Error("https request timeout"));
      });
      if (body) hreq.write(body);
      hreq.end();
    });

    connectReq.end();
  });
}

async function fetchJson(targetUrl, opts = {}, retries = 3) {
  let lastErr;
  const proxyUrl = opts.proxy !== undefined ? opts.proxy : await resolveProxyUrl();
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      if (proxyUrl) {
        try {
          return await proxyHttpsRequest(targetUrl, { ...opts, proxy: proxyUrl });
        } catch (proxyErr) {
          if (proxyErr && (proxyErr.code === "ECONNREFUSED" || proxyErr.code === "EHOSTUNREACH")) {
            return await directHttpsRequest(targetUrl, opts);
          }
          throw proxyErr;
        }
      }
      return await directHttpsRequest(targetUrl, opts);
    } catch (err) {
      lastErr = err;
      if (attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

const { discoverCodexAccounts, fetchCodexAccount, createQuotaService, migrateSettings, readJson } = require("./codex-quota");

function createServer({ quotaService, authToken = AUTH_TOKEN } = {}) {
  const quota = quotaService || createQuotaService({
    fetchAccount: target => fetchCodexAccount(target, fetchJson),
    ttlMs: CACHE_TTL_MS, staleMaxMs: STALE_FALLBACK_MAX_MS,
  });
  const server = http.createServer(async (req, res) => {
    const respond = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };
    try {
      if (req.method !== "GET") return respond(405, { error: "Method Not Allowed" });
      if (authToken && req.headers.authorization !== `Bearer ${authToken}`) return respond(401, { error: "Unauthorized" });
      const url = new URL(req.url || "/", "http://localhost");
      if (url.pathname === "/health") {
        const accounts = quota.health();
        return respond(200, { ok: true, host: HOST, port: PORT, platform: `${process.platform}-${process.arch}`,
          providers: { codex: { ok: accounts.some(account => account.ok), accounts, lastError: quota.error() } } });
      }
      if (url.pathname === "/quota" || url.pathname === "/") {
        if (url.searchParams.get("refresh") === "1" || !quota.isFresh()) await quota.refresh();
        return respond(200, quota.payload());
      }
      return respond(404, { error: "Not Found" });
    } catch {
      log("ERROR", "Quota request failed");
      return respond(500, { error: "Could not read Codex quota; check /health" });
    }
  });
  server.on("listening", () => {
    log("INFO", `Codex quota bridge listening on http://${HOST}:${PORT}/quota`);
    quota.refresh().catch(() => log("ERROR", "Initial quota refresh failed"));
  });
  const timer = setInterval(() => quota.refresh().catch(() => log("ERROR", "Background quota refresh failed")), BG_REFRESH_MS);
  timer.unref();
  server.on("close", () => clearInterval(timer));
  return server;
}

if (require.main === module) {
  if (process.argv[2] === "--install-settings") {
    const settingsPath = process.argv[3];
    const port = Number(process.argv[4] || PORT);
    if (!settingsPath || !Number.isInteger(port) || port < 1 || port > 65535) throw Error("Expected settings path and valid port");
    const updated = migrateSettings(readJson(settingsPath), port);
    const temporary = `${settingsPath}.${process.pid}.quota-tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(updated, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, settingsPath);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  } else {
    const server = createServer();
    server.on("error", error => {
      log("ERROR", "Could not start quota listener", { code: error.code });
      process.exitCode = 1;
    });
    server.listen(PORT, HOST);
  }
}

module.exports = { discoverCodexAccounts, fetchCodexAccount, createQuotaService, migrateSettings, createServer };
