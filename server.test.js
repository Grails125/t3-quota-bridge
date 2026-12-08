"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { discoverCodexAccounts, fetchCodexAccount, createQuotaService, migrateSettings, createServer } = require("./server");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-quota-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const write = (name, data) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const auth = (email, accountId = email) => ({ tokens: {
    access_token: "fixture-access-token", account_id: accountId,
    id_token: `header.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.signature`,
  } });
  const managed = (id, email) => {
    const kind = "codex-chatgpt";
    const hash = crypto.createHash("sha256").update(`${kind.length}:${kind}${id}`).digest("hex");
    write(`.t3/userdata/secrets/provider-auth-${hash}.bin`, {
      activeClientId: "fixture-client", sessions: [{ clientId: "fixture-client", email }],
    });
  };
  return { home, write, auth, managed };
}

test("managed instances never share a different account's CLI quota", (t) => {
  const f = fixture(t);
  f.write(".t3/userdata/settings.json", { providerInstances: {
    codex: { driver: "codex", enabled: true, displayName: "PRO1" },
    codex_pro2: { driver: "codex", enabled: true, displayName: "PRO2" },
    antigravity: { driver: "antigravity", enabled: true },
  } });
  f.managed("codex", "first@example.invalid");
  f.managed("codex_pro2", "second@example.invalid");
  f.write(".codex/auth.json", f.auth("FIRST@example.invalid"));
  const accounts = discoverCodexAccounts({ home: f.home, env: {}, configFile: path.join(f.home, "absent.json") });
  assert.deepEqual(accounts.map(a => a.providerInstanceId), ["codex", "codex_pro2"]);
  assert.ok(accounts[0].authFile);
  assert.equal(accounts[1].authFile, null);
  assert.match(accounts[1].error, /Codex CLI/);
});

test("explicit per-account paths map each Codex identity independently", (t) => {
  const f = fixture(t);
  const first = f.write("first/auth.json", f.auth("first@example.invalid"));
  const second = f.write("second/auth.json", f.auth("second@example.invalid"));
  const configFile = f.write("accounts.json", { accounts: [
    { providerInstanceId: "codex", authFile: first },
    { providerInstanceId: "codex_pro2", authFile: second },
  ] });
  const accounts = discoverCodexAccounts({ home: f.home, env: {}, configFile });
  assert.equal(accounts[0].authFile, first);
  assert.equal(accounts[1].authFile, second);
  f.managed("codex_pro2", "different@example.invalid");
  assert.equal(discoverCodexAccounts({ home: f.home, env: {}, configFile })[1].authFile, null);
});

test("real quota percentages and reset times use the T3 v1 contract", async (t) => {
  const f = fixture(t);
  const authFile = f.write("auth.json", f.auth("first@example.invalid", "account-1"));
  const account = await fetchCodexAccount({ providerInstanceId: "codex", label: "PRO1", authFile }, async (url, options) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(options.headers["ChatGPT-Account-Id"], "account-1");
    return { status: 200, body: JSON.stringify({ email: "first@example.invalid", rate_limit: {
      primary_window: { used_percent: 37.5, reset_at: 1800000000, limit_window_seconds: 18000 },
      secondary_window: { used_percent: 72, reset_at: 1800100000, limit_window_seconds: 604800 },
    } }) };
  });
  assert.equal(account.providerInstanceId, "codex");
  assert.equal(account.label, "PRO1 · Codex");
  assert.equal(account.windows[0].usedPercent, 37.5);
  assert.equal(account.windows[0].resetsAt, "2027-01-15T08:00:00.000Z");
  assert.equal(account.windows[1].kind, "weekly");
});

test("invalid, missing or rejected quotas never become fabricated zeros", async (t) => {
  const f = fixture(t);
  const target = { providerInstanceId: "codex", authFile: f.write("auth.json", f.auth("first@example.invalid")) };
  for (const response of [{ status: 200, body: '{}' }, { status: 200, body: JSON.stringify({ rate_limit: { primary_window: { used_percent: "0" } } }) }, { status: 401, body: '{}' }]) {
    await assert.rejects(fetchCodexAccount(target, async () => response));
  }
  await assert.rejects(fetchCodexAccount({ ...target, expectedEmail: "other@example.invalid" }, async () => { throw Error("must not send mismatched credentials"); }), /account/i);
});

test("partial failure, bounded stale data and account switches stay isolated", async () => {
  let now = 1000;
  let failing = false;
  let targets = [{ providerInstanceId: "codex", identityKey: "first" }, { providerInstanceId: "codex_pro2", identityKey: "second" }];
  let calls = 0;
  const service = createQuotaService({ clock: () => now, staleMaxMs: 500, discover: () => targets, fetchAccount: async target => {
    calls++;
    if (failing || target.providerInstanceId === "codex_pro2") throw Error("Sign in to Codex CLI");
    return { id: target.providerInstanceId, providerInstanceId: target.providerInstanceId, windows: [{ usedPercent: 50 }] };
  } });
  await Promise.all([service.refresh(), service.refresh()]);
  assert.equal(calls, 2);
  assert.equal(service.payload().accounts.length, 1);
  failing = true;
  now += 100;
  await service.refresh();
  assert.equal(service.payload().accounts.length, 1);
  assert.equal(service.health()[0].stale, true);
  targets[0] = { ...targets[0], identityKey: "switched-account" };
  await service.refresh();
  assert.equal(service.payload().accounts.length, 0);
  now += 600;
  assert.equal(service.health()[0].ok, false);
});

test("settings upgrade removes the owned AGY bridge source and preserves unrelated settings", () => {
  const input = { providerInstances: { antigravity: { enabled: true } }, usageLimitSources: {
    "local-antigravity-codex": { kind: "http", url: "http://127.0.0.1:18379/quota" },
    unrelated: { kind: "http", url: "https://example.invalid/quota" },
  } };
  const output = migrateSettings(input, 18379);
  assert.equal(output.usageLimitSources["local-antigravity-codex"], undefined);
  assert.equal(output.usageLimitSources["local-codex"].label, "Codex quota");
  assert.deepEqual(output.providerInstances, input.providerInstances);
  assert.deepEqual(output.usageLimitSources.unrelated, input.usageLimitSources.unrelated);
});

test("CLI account changes between discovery and fetch never make an outbound request", async (t) => {
  const f = fixture(t);
  f.write(".codex/auth.json", f.auth("first@example.invalid"));
  const [target] = discoverCodexAccounts({ home: f.home, env: {}, configFile: path.join(f.home, "absent.json") });
  f.write(".codex/auth.json", f.auth("second@example.invalid"));
  await assert.rejects(fetchCodexAccount(target, async () => { assert.fail("must not send another account's token"); }), /account changed/);
});

test("stale quotas expire and malformed configuration cannot retain old readings", async () => {
  let now = 1000;
  let fail = false;
  let configFail = false;
  const service = createQuotaService({ clock: () => now, staleMaxMs: 100, discover: () => {
    if (configFail) throw Error("bad config");
    return [{ providerInstanceId: "codex", identityKey: "same" }];
  }, fetchAccount: async () => {
    if (fail) throw Error("unavailable");
    return { windows: [{ usedPercent: 10 }] };
  } });
  await service.refresh();
  fail = true;
  now += 101;
  await service.refresh();
  assert.equal(service.payload().accounts.length, 0);
  assert.equal(service.health()[0].ok, false);
  configFail = true;
  await service.refresh();
  assert.equal(service.payload().accounts.length, 0);
  assert.match(service.error(), /configuration/);
});

test("real HTTP endpoints expose only Codex windows and enforce bearer auth", async (t) => {
  const service = createQuotaService({ discover: () => [{ providerInstanceId: "codex", label: "PRO1", identityKey: "same" }],
    fetchAccount: async () => ({ id: "codex:codex", providerInstanceId: "codex", windows: [{ id: "primary", kind: "session", usedPercent: 37 }] }) });
  const server = createServer({ quotaService: service, authToken: "fixture-token" });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: "Bearer fixture-token" };
  assert.equal((await fetch(url + "/quota")).status, 401);
  assert.equal((await fetch(url + "/quota", { method: "POST", headers })).status, 405);
  const result = await (await fetch(url + "/quota", { headers })).json();
  assert.equal(result.version, 1);
  assert.equal(result.accounts[0].windows[0].usedPercent, 37);
  const health = await (await fetch(url + "/health", { headers })).json();
  assert.deepEqual(Object.keys(health.providers), ["codex"]);
  assert.equal(health.providers.codex.accounts[0].ok, true);
});
