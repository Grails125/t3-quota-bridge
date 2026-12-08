"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const readJson = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const normalizeEmail = value => typeof value === "string" ? value.trim().toLowerCase() : "";
const hash = value => crypto.createHash("sha256").update(value).digest("hex");

function credentialIdentity(auth) {
  let email = "";
  try {
    email = normalizeEmail(JSON.parse(Buffer.from(auth.tokens.id_token.split(".")[1], "base64url")).email);
  } catch { /* Some CLI credentials have no ID token. */ }
  return { email, accountId: auth.tokens?.account_id || "" };
}

function managedEmail(stateDir, instanceId) {
  const kind = "codex-chatgpt";
  const file = path.join(stateDir, "secrets", `provider-auth-${hash(`${kind.length}:${kind}${instanceId}`)}.bin`);
  if (!fs.existsSync(file)) return null;
  const store = readJson(file);
  const active = store.sessions?.find(session => session.clientId === store.activeClientId);
  return normalizeEmail(active?.email ?? (store.sessions ? "" : store.email));
}

function discoverCodexAccounts({ home = os.homedir(), env = process.env, configFile } = {}) {
  const stateDir = path.dirname(env.T3_SETTINGS_FILE || path.join(home, ".t3", "userdata", "settings.json"));
  const settingsFile = env.T3_SETTINGS_FILE || path.join(stateDir, "settings.json");
  const settings = fs.existsSync(settingsFile) ? readJson(settingsFile) : {};
  const instances = settings.providerInstances || {};
  const expand = file => file.startsWith("~/") || file.startsWith("~\\") ? path.join(home, file.slice(2)) : path.resolve(file);
  const accountsFile = configFile || env.CODEX_ACCOUNTS_FILE || path.join(__dirname, "codex-accounts.json");
  let definitions;
  if (fs.existsSync(accountsFile)) {
    definitions = readJson(accountsFile).accounts;
    if (!Array.isArray(definitions) || definitions.length === 0) throw Error("codex-accounts.json must contain a nonempty accounts array");
  } else {
    definitions = Object.entries(instances).filter(([, instance]) => instance.driver === "codex" && instance.enabled !== false)
      .map(([providerInstanceId, instance]) => ({ providerInstanceId, label: instance.displayName }));
    if (!definitions.length && !Object.values(instances).some(instance => instance.driver === "codex")) {
      definitions = [{ providerInstanceId: env.CODEX_INSTANCE_ID || "codex", label: "Codex" }];
    }
  }
  const candidates = [env.CODEX_AUTH_FILE, env.CODEX_HOME && path.join(env.CODEX_HOME, "auth.json"), path.join(home, ".codex", "auth.json")];
  for (const [id, instance] of Object.entries(instances)) {
    if (instance.driver !== "codex") continue;
    for (const directory of [instance.config?.homePath, instance.config?.shadowHomePath]) {
      if (directory) candidates.push(path.join(expand(directory), "auth.json"));
    }
    if (id !== "codex") candidates.push(path.join(stateDir, "providers", "codex", id, "shadow", "auth.json"));
  }
  const ids = new Set();
  return definitions.map(definition => {
    const id = definition.providerInstanceId;
    if (typeof id !== "string" || !/^[a-zA-Z0-9._-]+$/.test(id) || ids.has(id)) throw Error("Each Codex account needs a unique providerInstanceId");
    ids.add(id);
    if (instances[id] && instances[id].driver !== "codex") throw Error("A Codex account cannot bind to another provider type");
    const label = definition.label || instances[id]?.displayName || id;
    const savedEmail = managedEmail(stateDir, id);
    const expectedEmail = savedEmail ?? normalizeEmail(definition.expectedEmail);
    const managedStoreExists = savedEmail !== null;
    let files;
    if (definition.authFile) {
      if (typeof definition.authFile !== "string") throw Error("authFile must be a path string");
      files = [expand(definition.authFile)];
    } else if (expectedEmail) files = candidates;
    else {
      const config = instances[id]?.config;
      const directory = config?.homePath || config?.shadowHomePath;
      files = directory ? [path.join(expand(directory), "auth.json")] : id === (env.CODEX_INSTANCE_ID || "codex") ? candidates.slice(0, 3) : [];
    }
    if (managedStoreExists && !expectedEmail) files = [];
    for (const file of [...new Set(files.filter(Boolean).map(expand))]) {
      try {
        const auth = readJson(file);
        if (!auth.tokens?.access_token) continue;
        const identity = credentialIdentity(auth);
        if (expectedEmail && identity.email !== expectedEmail) continue;
        return { providerInstanceId: id, label, authFile: file, expectedEmail,
          identityKey: hash(JSON.stringify([file, expectedEmail, identity.email, identity.accountId])) };
      } catch { /* Do not substitute another account when credentials are missing or invalid. */ }
    }
    return { providerInstanceId: id, label, authFile: null, expectedEmail,
      identityKey: hash(JSON.stringify([id, expectedEmail, "unavailable"])),
      error: "No matching Codex CLI credentials. Sign in to Codex CLI for this account and configure its authFile in codex-accounts.json." };
  });
}

function formatWindow(raw, id, fallbackKind, fallbackLabel) {
  const used = raw?.used_percent ?? raw?.usedPercent;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return null;
  const seconds = Number(raw.limit_window_seconds || 0);
  const kind = seconds >= 25 * 86400 ? "monthly" : seconds >= 5 * 86400 ? "weekly" : seconds >= 3600 ? "session" : fallbackKind;
  const label = kind === "monthly" ? "Monthly" : kind === "weekly" ? "Weekly" : seconds >= 3600 ? `${Math.round(seconds / 3600)}h` : fallbackLabel;
  const result = { id, kind, label, usedPercent: Math.round(used * 10) / 10 };
  const reset = raw.reset_at ?? raw.resets_at ?? raw.resetsAt;
  const date = new Date(typeof reset === "number" ? reset * (reset > 1e12 ? 1 : 1000) : reset);
  if (reset != null && Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 2000) result.resetsAt = date.toISOString();
  if (seconds > 0 && Number.isFinite(seconds)) result.windowDurationMins = Math.round(seconds / 60);
  return result;
}

async function fetchCodexAccount(target, request) {
  if (!target.authFile) throw Error(target.error || "No matching Codex CLI credentials");
  const auth = readJson(target.authFile);
  const tokens = auth.tokens || {};
  const identity = credentialIdentity(auth);
  if (target.expectedEmail && identity.email !== target.expectedEmail) throw Error("Codex account changed; refresh account discovery before reading quota");
  if (target.identityKey && target.identityKey !== hash(JSON.stringify([target.authFile, target.expectedEmail, identity.email, identity.accountId]))) {
    throw Error("Codex account changed; refresh account discovery before reading quota");
  }
  if (!tokens.access_token) throw Error("Codex CLI access token is missing");
  const result = await request("https://chatgpt.com/backend-api/wham/usage", { method: "GET", headers: {
    Authorization: `Bearer ${tokens.access_token}`,
    ...(tokens.account_id ? { "ChatGPT-Account-Id": tokens.account_id } : {}),
    Accept: "application/json", "User-Agent": "codex-cli/0.174.0",
  } });
  if (result.status === 401 || result.status === 403) throw Error("Codex CLI credentials expired or lack quota access. Open Codex or sign in to Codex CLI for this account, then retry.");
  if (result.status !== 200) throw Error(`Codex quota returned HTTP ${result.status}`);
  const data = JSON.parse(result.body);
  if (identity.email && data.email && normalizeEmail(data.email) !== identity.email) throw Error("Codex quota response account does not match the signed-in account");
  const rateLimit = data.rate_limit || data.rate_limits || {};
  const review = formatWindow(data.code_review_rate_limit?.primary_window, "codex_review", "other", "Code review");
  if (review) review.label = "Code review";
  const windows = [formatWindow(rateLimit.primary_window, "codex_primary", "session", "5h"),
    formatWindow(rateLimit.secondary_window, "codex_secondary", "weekly", "Weekly"), review].filter(Boolean);
  if (!windows.length) throw Error("Codex did not return numeric quota windows");
  return { id: `codex:${target.providerInstanceId}`, label: `${target.label || target.providerInstanceId} · Codex`,
    providerInstanceId: target.providerInstanceId, windows };
}

function createQuotaService({ discover = discoverCodexAccounts, fetchAccount, clock = Date.now, ttlMs = 60000, staleMaxMs = 1800000 } = {}) {
  let states = new Map();
  let inflight = null;
  let checkedAt = 0;
  let discoveryError = null;
  function refresh() {
    if (inflight) return inflight;
    inflight = (async () => {
      let targets;
      try { targets = discover(); discoveryError = null; }
      catch { states.clear(); discoveryError = "Could not read Codex account configuration; check settings and codex-accounts.json"; checkedAt = clock(); return; }
      const next = new Map();
      for (const target of targets) {
        const prior = states.get(target.providerInstanceId);
        next.set(target.providerInstanceId, prior?.identityKey === target.identityKey ? { ...prior, target } : { target, identityKey: target.identityKey, account: null, updatedAt: 0, lastError: null });
      }
      states = next;
      await Promise.all([...states.values()].map(async state => {
        try { state.account = await fetchAccount(state.target); state.updatedAt = clock(); state.lastError = null; }
        catch (error) { state.lastError = error instanceof SyntaxError ? "Could not decode Codex credentials or quota response" : error.message || "Codex quota read failed"; }
      }));
      checkedAt = clock();
    })().finally(() => { inflight = null; });
    return inflight;
  }
  const usable = state => Boolean(state.account && clock() - state.updatedAt <= staleMaxMs);
  return { refresh,
    payload: () => ({ version: 1, accounts: [...states.values()].filter(usable).map(state => state.account) }),
    isFresh: () => checkedAt > 0 && clock() - checkedAt < ttlMs,
    health: () => [...states.values()].map(state => ({ providerInstanceId: state.target.providerInstanceId, label: state.target.label,
      ok: usable(state), stale: usable(state) && Boolean(state.lastError),
      updatedAt: state.updatedAt ? new Date(state.updatedAt).toISOString() : null,
      windows: usable(state) ? state.account.windows.length : 0, lastError: state.lastError })),
    error: () => discoveryError,
  };
}

function migrateSettings(settings, port) {
  const sources = { ...(settings.usageLimitSources || {}) };
  const url = `http://127.0.0.1:${port}/quota`;
  if (sources["local-antigravity-codex"]?.url === url) delete sources["local-antigravity-codex"];
  sources["local-codex"] = { kind: "http", label: "Codex quota", url, managementKey: "", enabled: true };
  return { ...settings, usageLimitSources: sources };
}

module.exports = { discoverCodexAccounts, fetchCodexAccount, createQuotaService, migrateSettings, readJson };
