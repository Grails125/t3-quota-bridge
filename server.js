"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const net = require("net");
const http = require("http");
const https = require("https");
const tls = require("tls");
const { execFile } = require("child_process");

const HOST = process.env.QUOTA_BRIDGE_HOST || "127.0.0.1";
const PORT = Number(process.env.QUOTA_BRIDGE_PORT || 18379);
const CACHE_TTL_MS = Number(process.env.QUOTA_CACHE_TTL_MS || 60_000);
const BG_REFRESH_MS = Number(process.env.QUOTA_BG_REFRESH_MS || 120_000);
const STALE_FALLBACK_MAX_MS = 30 * 60_000;
const AUTH_TOKEN = (process.env.QUOTA_BRIDGE_TOKEN || "").trim();
const ANTIGRAVITY_INSTANCE_ID = (process.env.ANTIGRAVITY_INSTANCE_ID || "antigravity").trim();
const CODEX_INSTANCE_ID = (process.env.CODEX_INSTANCE_ID || "codex").trim();
const EXPLICIT_PROXY = (process.env.QUOTA_BRIDGE_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || "").trim();
const LOG_PATH = path.join(__dirname, "bridge.log");
const MAX_LOG_BYTES = 512 * 1024;
const AGY_ISOLATED_HOME = path.join(__dirname, "agy-home");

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

function clampPercent(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const clamped = Math.max(0, Math.min(100, n));
  return Math.round(clamped * 10) / 10;
}

function toIsoOrUndefined(input) {
  if (input === null || input === undefined || input === "") return undefined;
  let d;
  if (typeof input === "number") {
    d = new Date(input > 1e12 ? input : input * 1000);
  } else {
    d = new Date(String(input));
  }
  if (Number.isNaN(d.getTime())) return undefined;
  if (d.getUTCFullYear() < 2000) return undefined;
  return d.toISOString();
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

// ============================================================================
// Antigravity quota fetcher (primary: official `agy usage --json`, fallback: Cloud Code API)
// ============================================================================
let agCachedProject = { project: null, fetchedAt: 0 };
let agLastGroupsMeta = [];

function findAntigravityTokenFile() {
  if (process.env.ANTIGRAVITY_TOKEN_FILE && fs.existsSync(process.env.ANTIGRAVITY_TOKEN_FILE)) {
    return process.env.ANTIGRAVITY_TOKEN_FILE;
  }
  const candidates = [];
  const home = os.homedir();
  const t3ProvidersDir = path.join(home, ".t3", "userdata", "providers", "antigravity");
  try {
    if (fs.existsSync(t3ProvidersDir)) {
      for (const entry of fs.readdirSync(t3ProvidersDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const tokPath = path.join(t3ProvidersDir, entry.name, "antigravity-acp", "antigravity-oauth-token");
        if (fs.existsSync(tokPath)) {
          candidates.push({ path: tokPath, mtimeMs: fs.statSync(tokPath).mtimeMs });
        }
      }
    }
  } catch {
    // ignore
  }
  for (const rel of [
    path.join(".gemini", "antigravity-cli", "antigravity-oauth-token"),
    path.join(".gemini", "antigravity", "antigravity-oauth-token"),
  ]) {
    const p = path.join(home, rel);
    if (fs.existsSync(p)) {
      candidates.push({ path: p, mtimeMs: fs.statSync(p).mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.path || null;
}

function findAgyExecutable() {
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }
  const home = os.homedir();
  const exeName = process.platform === "win32" ? "agy.exe" : "agy";
  const acpRoot = path.join(home, ".t3", "tools", "antigravity-acp");
  const candidates = [];

  try {
    if (fs.existsSync(acpRoot)) {
      for (const platDir of fs.readdirSync(acpRoot, { withFileTypes: true })) {
        if (!platDir.isDirectory()) continue;
        const versionsDir = path.join(acpRoot, platDir.name, "versions");
        if (!fs.existsSync(versionsDir)) continue;
        for (const verDir of fs.readdirSync(versionsDir, { withFileTypes: true })) {
          if (!verDir.isDirectory()) continue;
          const exe = path.join(versionsDir, verDir.name, exeName);
          if (fs.existsSync(exe)) {
            candidates.push({ path: exe, mtimeMs: fs.statSync(exe).mtimeMs });
          }
        }
      }
    }
  } catch {
    // ignore
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates[0]?.path) return candidates[0].path;

  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function syncAgyIsolatedToken(sourceTokenFile) {
  const destDir = path.join(AGY_ISOLATED_HOME, ".gemini", "antigravity-cli");
  const destFile = path.join(destDir, "antigravity-oauth-token");
  fs.mkdirSync(destDir, { recursive: true });
  const srcStat = fs.statSync(sourceTokenFile);
  let needCopy = !fs.existsSync(destFile);
  if (!needCopy) {
    const dstStat = fs.statSync(destFile);
    if (srcStat.mtimeMs > dstStat.mtimeMs) {
      needCopy = true;
    }
  }
  if (needCopy) {
    fs.copyFileSync(sourceTokenFile, destFile);
  }
  return destFile;
}

async function runAgyUsageCli(agyExe, retries = 2) {
  const proxyUrl = await resolveProxyUrl();
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const stdout = await new Promise((resolve, reject) => {
        const env = {
          ...process.env,
          USERPROFILE: AGY_ISOLATED_HOME,
          HOME: AGY_ISOLATED_HOME,
          GEMINI_HOME: path.join(AGY_ISOLATED_HOME, ".gemini"),
          NO_PROXY: "localhost,127.0.0.1,::1",
        };
        if (proxyUrl) {
          env.HTTP_PROXY = proxyUrl;
          env.HTTPS_PROXY = proxyUrl;
          env.ALL_PROXY = proxyUrl;
        }
        delete env.ANTIGRAVITY_APP_DATA_DIR;
        execFile(
          agyExe,
          ["usage", "--json"],
          {
            env,
            timeout: 25_000,
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true,
          },
          (err, out, errOut) => {
            if (err) {
              const detail = (errOut || out || err.message || "").toString().trim().slice(0, 300);
              return reject(new Error(`agy usage failed: ${detail}`));
            }
            resolve(out);
          }
        );
      });
      const parsed = JSON.parse(stdout);
      if (parsed?.status !== "SUCCESS" || !Array.isArray(parsed?.command?.data?.groups)) {
        throw new Error("agy usage returned unexpected JSON shape");
      }
      return parsed.command.data;
    } catch (err) {
      lastErr = err;
      if (attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  throw lastErr;
}

function shortenAgGroupName(name) {
  const n = String(name || "").trim();
  if (/^gemini\s+models?$/i.test(n)) return "Gemini";
  if (/^claude\s+and\s+gpt\s+models?$/i.test(n)) return "Claude / GPT";
  return n.replace(/\s+models$/i, "").trim() || "Antigravity";
}

function mapAgWindowKind(windowStr) {
  const w = String(windowStr || "").toLowerCase();
  if (w === "weekly" || w === "week" || w === "7d") return "weekly";
  if (w === "monthly" || w === "month" || w === "30d") return "monthly";
  if (w === "5h" || w === "session" || w.endsWith("h")) return "session";
  return "other";
}

function mapAgWindowShort(windowStr, fallbackName) {
  const w = String(windowStr || "").toLowerCase();
  if (w === "weekly" || w === "week") return "Weekly";
  if (w === "monthly" || w === "month") return "Monthly";
  if (w === "5h") return "5h";
  if (w) return w;
  return String(fallbackName || "Limit").trim();
}

function bucketSortWeight(windowStr) {
  const w = String(windowStr || "").toLowerCase();
  if (w === "5h" || w === "session") return 1;
  if (w === "weekly" || w === "week") return 2;
  if (w === "monthly" || w === "month") return 3;
  return 4;
}

async function fetchAntigravityViaCli(tokenFile, email) {
  const agyExe = findAgyExecutable();
  if (!agyExe) {
    throw new Error("agy executable not found");
  }
  syncAgyIsolatedToken(tokenFile);
  const data = await runAgyUsageCli(agyExe, 2);
  const groups = Array.isArray(data.groups) ? data.groups : [];
  agLastGroupsMeta = groups.map((g) => ({
    name: g.name,
    description: g.description || "",
    buckets: (g.buckets || []).map((b) => ({
      id: b.id,
      window: b.window,
      remainingPercent: clampPercent((b.remaining_fraction ?? 0) * 100),
      resetTime: toIsoOrUndefined(b.reset_time) || null,
    })),
  }));

  const windows = [];
  for (const group of groups) {
    const groupShort = shortenAgGroupName(group.name);
    const sortedBuckets = [...(group.buckets || [])].sort(
      (a, b) => bucketSortWeight(a.window) - bucketSortWeight(b.window)
    );
    for (const bucket of sortedBuckets) {
      if (typeof bucket.remaining_fraction !== "number") continue;
      const usedPercent = clampPercent((1 - bucket.remaining_fraction) * 100);
      const kind = mapAgWindowKind(bucket.window);
      const winShort = mapAgWindowShort(bucket.window, bucket.name);
      const id = String(bucket.id || `${groupShort}_${winShort}`).replace(/[^a-zA-Z0-9._-]/g, "_");
      const win = {
        id: `ag_${id}`,
        kind,
        label: `${groupShort} · ${winShort}`,
        usedPercent,
      };
      const resetsAt = toIsoOrUndefined(bucket.reset_time);
      if (resetsAt) win.resetsAt = resetsAt;
      windows.push(win);
    }
  }

  return {
    id: "antigravity",
    label: email ? `Antigravity (${email})` : "Antigravity",
    providerInstanceId: ANTIGRAVITY_INSTANCE_ID,
    windows,
  };
}

async function fetchAntigravityFallbackApi(accessToken, email) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "User-Agent": "antigravity/1.5.25",
  };

  let project = agCachedProject.project;
  if (!project || Date.now() - agCachedProject.fetchedAt > 3600_000) {
    const lcaRes = await fetchJson("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", {
      method: "POST",
      headers,
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
    });
    if (lcaRes.status !== 200) {
      throw new Error(`Antigravity loadCodeAssist HTTP ${lcaRes.status}`);
    }
    const lca = JSON.parse(lcaRes.body);
    project = lca.cloudaicompanionProject || "aicode-consumers";
    agCachedProject = { project, fetchedAt: Date.now() };
  }

  const [quotaRes, summaryRes] = await Promise.all([
    fetchJson("https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota", {
      method: "POST",
      headers,
      body: JSON.stringify({ project }),
    }),
    fetchJson("https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary", {
      method: "POST",
      headers,
      body: JSON.stringify({ project }),
    }).catch(() => null),
  ]);

  const windows = [];
  if (quotaRes.status === 200) {
    const data = JSON.parse(quotaRes.body);
    const geminiBucket = (data.buckets || []).find(
      (b) => String(b.modelId || "").startsWith("gemini-") && typeof b.remainingFraction === "number"
    );
    if (geminiBucket) {
      const win = {
        id: "ag_gemini_5h",
        kind: "session",
        label: "Gemini · 5h",
        usedPercent: clampPercent((1 - geminiBucket.remainingFraction) * 100),
      };
      const resetsAt = toIsoOrUndefined(geminiBucket.resetTime);
      if (resetsAt) win.resetsAt = resetsAt;
      windows.push(win);
    }
  }
  if (summaryRes && summaryRes.status === 200) {
    const sdata = JSON.parse(summaryRes.body);
    for (const g of sdata.groups || []) {
      const groupShort = shortenAgGroupName(g.displayName);
      for (const b of g.buckets || []) {
        if (typeof b.remainingFraction !== "number") continue;
        const win = {
          id: `ag_${String(b.bucketId || "limit").replace(/[^a-zA-Z0-9._-]/g, "_")}`,
          kind: mapAgWindowKind(b.window),
          label: `${groupShort} · ${mapAgWindowShort(b.window, b.displayName)}`,
          usedPercent: clampPercent((1 - b.remainingFraction) * 100),
        };
        const resetsAt = toIsoOrUndefined(b.resetTime);
        if (resetsAt) win.resetsAt = resetsAt;
        windows.push(win);
      }
    }
  }

  if (windows.length === 0) {
    throw new Error(`Antigravity fallback returned no windows (HTTP ${quotaRes.status})`);
  }

  return {
    id: "antigravity",
    label: email ? `Antigravity (${email})` : "Antigravity",
    providerInstanceId: ANTIGRAVITY_INSTANCE_ID,
    windows,
  };
}

async function fetchAntigravityAccount() {
  const tokenFile = findAntigravityTokenFile();
  if (!tokenFile) {
    throw new Error("Antigravity OAuth token file not found");
  }
  const raw = JSON.parse(fs.readFileSync(tokenFile, "utf8"));
  const accessToken = raw?.token?.access_token;
  const email = typeof raw.id_token_email === "string" && raw.id_token_email.trim() ? raw.id_token_email.trim() : null;

  try {
    return await fetchAntigravityViaCli(tokenFile, email);
  } catch (cliErr) {
    log("WARN", "Antigravity CLI usage failed, trying direct API fallback", { error: cliErr?.message || String(cliErr) });
    if (!accessToken) throw cliErr;
    return await fetchAntigravityFallbackApi(accessToken, email);
  }
}

// ============================================================================
// Codex quota fetcher
// ============================================================================
const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
let codexMemToken = null;

function findCodexAuthFile() {
  const candidates = [];
  if (process.env.CODEX_AUTH_FILE) candidates.push(process.env.CODEX_AUTH_FILE);
  if (process.env.CODEX_HOME) candidates.push(path.join(process.env.CODEX_HOME, "auth.json"));
  candidates.push(path.join(os.homedir(), ".codex", "auth.json"));
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function decodeJwtEmail(idToken) {
  try {
    if (!idToken || typeof idToken !== "string") return null;
    const parts = idToken.split(".");
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : null;
  } catch {
    return null;
  }
}

async function refreshCodexAccessToken(refreshToken) {
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: CODEX_OAUTH_CLIENT_ID,
    refresh_token: refreshToken,
  }).toString();
  const res = await fetchJson("https://auth.openai.com/oauth/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form,
  });
  if (res.status !== 200) {
    throw new Error(`OpenAI token refresh HTTP ${res.status}`);
  }
  const j = JSON.parse(res.body);
  if (!j.access_token) throw new Error("OpenAI token refresh returned no access_token");
  return j;
}

function formatCodexWindow(raw, id, fallbackKind, fallbackLabel) {
  if (!raw || typeof raw !== "object") return null;
  const used = raw.used_percent ?? raw.usedPercent;
  if (typeof used !== "number" || !Number.isFinite(used)) return null;
  const secs = Number(raw.limit_window_seconds || 0);
  let kind = fallbackKind;
  let label = fallbackLabel;
  if (secs > 0) {
    const mins = Math.round(secs / 60);
    if (mins >= 60 * 24 * 25) {
      kind = "monthly";
      label = "Monthly";
    } else if (mins >= 60 * 24 * 5) {
      kind = "weekly";
      label = "Weekly";
    } else if (mins >= 60) {
      kind = "session";
      label = `${Math.round(mins / 60)}h`;
    } else {
      kind = "session";
      label = `${mins}m`;
    }
  }
  const win = {
    id,
    kind,
    label,
    usedPercent: clampPercent(used),
  };
  const resetsAt = toIsoOrUndefined(raw.reset_at ?? raw.resets_at ?? raw.resetsAt);
  if (resetsAt) win.resetsAt = resetsAt;
  return win;
}

async function fetchCodexAccount() {
  const authFile = findCodexAuthFile();
  if (!authFile) {
    throw new Error("Codex auth.json not found");
  }
  const stat = fs.statSync(authFile);
  const auth = JSON.parse(fs.readFileSync(authFile, "utf8"));
  const tokens = auth.tokens || {};
  if (!tokens.access_token) {
    throw new Error("Codex access_token missing in auth.json");
  }

  let accessToken = tokens.access_token;
  let accountId = tokens.account_id || "";
  let email = decodeJwtEmail(tokens.id_token);

  if (codexMemToken && codexMemToken.sourceMtimeMs === stat.mtimeMs && codexMemToken.accessToken) {
    accessToken = codexMemToken.accessToken;
    if (codexMemToken.email) email = codexMemToken.email;
  }

  const callUsage = async (tok) =>
    fetchJson("https://chatgpt.com/backend-api/wham/usage", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${tok}`,
        ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
        Accept: "application/json",
        "User-Agent": "codex-cli/0.174.0",
      },
    });

  let res = await callUsage(accessToken);
  if ((res.status === 401 || res.status === 403) && tokens.refresh_token) {
    log("INFO", "Codex token expired, refreshing via refresh_token");
    const refreshed = await refreshCodexAccessToken(tokens.refresh_token);
    accessToken = refreshed.access_token;
    codexMemToken = {
      accessToken,
      accountId,
      email: decodeJwtEmail(refreshed.id_token) || email,
      sourceMtimeMs: stat.mtimeMs,
    };
    res = await callUsage(accessToken);
  }

  if (res.status !== 200) {
    throw new Error(`Codex wham/usage HTTP ${res.status}`);
  }

  const data = JSON.parse(res.body);
  const plan = typeof data.plan_type === "string" && data.plan_type.trim()
    ? data.plan_type.trim().replace(/^./, (c) => c.toUpperCase())
    : null;
  const resolvedEmail = (typeof data.email === "string" && data.email.trim()) || email;

  const windows = [];
  const rl = data.rate_limit || data.rate_limits || {};
  const primary = formatCodexWindow(rl.primary_window, "codex_primary", "session", "5h");
  if (primary) windows.push(primary);
  const secondary = formatCodexWindow(rl.secondary_window, "codex_secondary", "weekly", "Weekly");
  if (secondary) windows.push(secondary);

  if (data.code_review_rate_limit && data.code_review_rate_limit.primary_window) {
    const cr = formatCodexWindow(data.code_review_rate_limit.primary_window, "codex_review", "other", "Review");
    if (cr) windows.push(cr);
  }

  const titleParts = ["Codex"];
  if (plan) titleParts.push(plan);
  const baseTitle = titleParts.join(" · ");

  return {
    id: "codex",
    label: resolvedEmail ? `${baseTitle} (${resolvedEmail})` : baseTitle,
    providerInstanceId: CODEX_INSTANCE_ID,
    windows,
  };
}

// ============================================================================
// Coordinator with caching and last-good-reading fallback
// ============================================================================
const providerState = {
  antigravity: { account: null, updatedAt: 0, lastError: null },
  codex: { account: null, updatedAt: 0, lastError: null },
};

let inflightRefresh = null;

async function refreshAll() {
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = (async () => {
    const now = Date.now();
    await Promise.all([
      fetchAntigravityAccount()
        .then((account) => {
          providerState.antigravity = { account, updatedAt: Date.now(), lastError: null };
        })
        .catch((err) => {
          providerState.antigravity.lastError = err?.message || String(err);
          log("WARN", "Antigravity quota fetch failed", { error: providerState.antigravity.lastError });
        }),
      fetchCodexAccount()
        .then((account) => {
          providerState.codex = { account, updatedAt: Date.now(), lastError: null };
        })
        .catch((err) => {
          providerState.codex.lastError = err?.message || String(err);
          log("WARN", "Codex quota fetch failed", { error: providerState.codex.lastError });
        }),
    ]);
    log("INFO", "Refresh complete", {
      elapsedMs: Date.now() - now,
      antigravityWindows: providerState.antigravity.account?.windows?.length ?? 0,
      codexWindows: providerState.codex.account?.windows?.length ?? 0,
    });
  })().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

function buildQuotaPayload() {
  const now = Date.now();
  const accounts = [];
  for (const key of ["antigravity", "codex"]) {
    const st = providerState[key];
    if (st.account && now - st.updatedAt <= STALE_FALLBACK_MAX_MS) {
      accounts.push(st.account);
    }
  }
  return {
    version: 1,
    accounts,
  };
}

function isCacheFresh() {
  const now = Date.now();
  const agOk = providerState.antigravity.updatedAt > 0 && now - providerState.antigravity.updatedAt < CACHE_TTL_MS;
  const cxOk = providerState.codex.updatedAt > 0 && now - providerState.codex.updatedAt < CACHE_TTL_MS;
  return agOk && cxOk;
}

function isAuthorized(req) {
  if (!AUTH_TOKEN) return true;
  const auth = String(req.headers.authorization || "");
  return auth === `Bearer ${AUTH_TOKEN}`;
}

// ============================================================================
// HTTP server
// ============================================================================
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || "/", `http://${HOST}:${PORT}`);
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method Not Allowed" }));
      return;
    }

    if (!isAuthorized(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (u.pathname === "/health") {
      const proxyUrl = await resolveProxyUrl();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify(
          {
            ok: true,
            host: HOST,
            port: PORT,
            platform: `${process.platform}-${process.arch}`,
            proxy: proxyUrl || "direct",
            providers: {
              antigravity: {
                ok: Boolean(providerState.antigravity.account),
                updatedAt: providerState.antigravity.updatedAt ? new Date(providerState.antigravity.updatedAt).toISOString() : null,
                windows: providerState.antigravity.account?.windows?.length ?? 0,
                groups: agLastGroupsMeta,
                lastError: providerState.antigravity.lastError,
              },
              codex: {
                ok: Boolean(providerState.codex.account),
                updatedAt: providerState.codex.updatedAt ? new Date(providerState.codex.updatedAt).toISOString() : null,
                windows: providerState.codex.account?.windows?.length ?? 0,
                lastError: providerState.codex.lastError,
              },
            },
          },
          null,
          2
        )
      );
      return;
    }

    if (u.pathname === "/quota" || u.pathname === "/") {
      const force = u.searchParams.get("refresh") === "1";
      const hasAnyData = Boolean(providerState.antigravity.account || providerState.codex.account);
      if (force || !hasAnyData) {
        await refreshAll();
      } else if (!isCacheFresh()) {
        refreshAll().catch(() => {});
      }
      const payload = buildQuotaPayload();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(payload));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found" }));
  } catch (err) {
    log("ERROR", "HTTP handler error", { error: err?.message || String(err) });
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Internal Server Error" }));
  }
});

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    log("INFO", `Port ${PORT} already in use; assuming quota bridge is already running`);
    process.exit(0);
  }
  log("ERROR", "Server error", { error: err?.message || String(err) });
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  log("INFO", `T3 Quota Bridge listening on http://${HOST}:${PORT}/quota`, {
    platform: `${process.platform}-${process.arch}`,
    explicitProxy: EXPLICIT_PROXY || null,
  });
  refreshAll().catch(() => {});
  const timer = setInterval(() => {
    refreshAll().catch(() => {});
  }, BG_REFRESH_MS);
  timer.unref();
});
