import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { createIdentityServer } from "./server.mjs";

const users = {
  alice: {
    settings: { interval: 60 },
    models: [{ id: "chat", name: "本地模型", provider: "openai-compatible", model: "sample", endpoint: "https://model.invalid/v1", apiKeyEnv: "MILIERX_GRANT_MODEL" }],
    mcp: [{ id: "docs", name: "文档", url: "https://mcp.invalid/docs", tokenEnv: "MILIERX_GRANT_DOCS" }],
  },
  bob: {},
};
const env = { MILIERX_GRANT_MODEL: "test-only-model", MILIERX_GRANT_DOCS: "test-only-docs" };

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + server.address().port;
}

async function fixture(t) {
  let time = 100;
  const upstream = { mode: "ok", calls: 0 };
  const cloud = await listen(
    t,
    createServer((req, res) => {
      upstream.calls++;
      assert.equal(req.method, "GET");
      assert.equal(req.url, "/office/ocs/v2.php/cloud/user?format=json");
      assert.equal(req.headers["ocs-apirequest"], "true");
      const basic = Buffer.from(req.headers.authorization.split(" ")[1], "base64").toString("utf8");
      const [id, password] = basic.split(":");
      if (password !== "test-" + id || upstream.mode === "revoked") {
        res.writeHead(401);
        res.end("DO_NOT_FORWARD");
        return;
      }
      if (upstream.mode === "redirect") {
        res.writeHead(302, { Location: "/do-not-follow" });
        res.end();
        return;
      }
      if (upstream.mode === "error") {
        res.writeHead(503);
        res.end("DO_NOT_FORWARD");
        return;
      }
      res.end(
        JSON.stringify({
          ocs: {
            meta: { status: "ok", statuscode: 100 },
            data: { id: upstream.mode === "other" ? "eve" : id, "display-name": "测试 " + id, enabled: upstream.mode !== "disabled" },
          },
        }),
      );
    }),
  );
  const nextcloud = cloud + "/office";
  const base = await listen(
    t,
    createIdentityServer({ users, nextcloud: nextcloud + "/", ttlMinutes: 1 }, env, () => time),
  );
  const url = base + "/api/v1/ai/";
  const login = (username = "alice", password = "test-" + username, extra = {}) =>
    fetch(url + "login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, ...extra }),
    });
  const withToken = (token, path = "profile") =>
    fetch(url + path, {
      method: path === "logout" ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token },
    });
  return {
    url,
    nextcloud,
    login,
    withToken,
    expire: () => {
      time += 60001;
    },
    upstream,
  };
}

test("login, refresh, account isolation and explicit logout over real loopback HTTP", async (t) => {
  const { login, withToken, nextcloud, upstream } = await fixture(t);
  const auth = await login("alice", undefined, { nextcloud: "https://ignored.invalid", userId: "bob" });
  assert.equal(auth.status, 200);
  assert.match(auth.headers.get("cache-control"), /no-store/);
  const profile = await auth.json();
  assert.equal(profile.displayName, "测试 alice");
  assert.equal(profile.userId, "alice");
  assert.deepEqual(profile.nextcloud, { username: "alice", serverUrl: nextcloud, appPassword: "test-alice" });
  assert.match(profile.token, /^[\w-]{43}$/);
  assert.equal(profile.models[0].apiKey, env.MILIERX_GRANT_MODEL);
  assert.equal(profile.mcp[0].token, env.MILIERX_GRANT_DOCS);
  assert.equal(profile.settings.interval, 60);
  assert.equal(profile.models[0].apiKeyEnv, undefined);
  const refreshed = await (await withToken(profile.token)).json();
  assert.equal(refreshed.token, undefined);
  assert.equal(refreshed.nextcloud.appPassword, undefined);
  assert.deepEqual(refreshed.models, profile.models);
  assert.equal(upstream.calls, 2);
  const bob = await (await login("bob")).json();
  assert.deepEqual(bob.models, []);
  assert.deepEqual(bob.mcp, []);
  assert.notEqual(bob.token, profile.token);
  assert.equal((await withToken(profile.token, "logout")).status, 204);
  assert.equal((await withToken(profile.token)).status, 401);
  assert.equal((await withToken(bob.token)).status, 200);
});

test("rejects invalid accounts, malformed requests, mismatched OCS user and revoked app password", async (t) => {
  const { login, url, withToken, upstream } = await fixture(t);
  assert.equal((await login("unknown")).status, 401);
  assert.equal((await login("../bob")).status, 400);
  assert.equal((await login("alice", "")).status, 400);
  assert.equal((await login("alice", "x".repeat(20000))).status, 413);
  assert.equal((await fetch(url + "profile")).status, 401);
  assert.equal((await fetch(url + "login", { method: "POST", body: "text" })).status, 415);
  assert.equal((await fetch(url + "login", { method: "POST", headers: { Origin: "https://denied.invalid" } })).status, 403);
  assert.equal(upstream.calls, 0);
  const unauthorized = await login("alice", "bad");
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.text()).includes("DO_NOT_FORWARD"), false);
  for (const mode of ["other", "disabled"]) {
    upstream.mode = mode;
    assert.equal((await login()).status, 401);
  }
  upstream.mode = "ok";
  const { token } = await (await login()).json();
  upstream.mode = "revoked";
  assert.equal((await withToken(token)).status, 401);
  upstream.mode = "ok";
  assert.equal((await withToken(token)).status, 401);
});

test("expiry does not slide, upstream outages do not revoke a valid ticket, redirects never receive passwords", async (t) => {
  const { login, withToken, upstream, expire } = await fixture(t);
  upstream.mode = "redirect";
  assert.equal((await login()).status, 502);
  assert.equal(upstream.calls, 1);
  upstream.mode = "ok";
  const { token } = await (await login()).json();
  upstream.mode = "error";
  assert.equal((await withToken(token)).status, 502);
  upstream.mode = "ok";
  assert.equal((await withToken(token)).status, 200);
  expire();
  assert.equal((await withToken(token)).status, 401);
});

test("session-independent per-account login limit resets after a minute", async (t) => {
  const { login, expire } = await fixture(t);
  for (let i = 0; i < 10; i++) assert.equal((await login()).status, 200);
  assert.equal((await login()).status, 429);
  assert.equal((await login("bob")).status, 200);
  expire();
  assert.equal((await login()).status, 200);
});

test("invalid configuration fails closed without exposing keys", () => {
  const nextcloud = "https://cloud.invalid";
  for (const invalid of ["http://external.invalid", "https://name:secret@cloud.invalid", nextcloud + "/remote.php/dav", nextcloud + "?key=value"]) {
    assert.throws(() => createIdentityServer({ nextcloud: invalid, users }, env));
  }
  for (const rule of [
    { settings: { nested: [{ apiKey: "bad" }] } },
    { mcp: [{ ...users.alice.mcp[0], token: "bad" }] },
    { models: [{ ...users.alice.models[0], apiKeyEnv: "PATH" }] },
    { models: [{ ...users.alice.models[0], apiKeyEnv: "MILIERX_GRANT_MISSING" }] },
    { mcp: [{ ...users.alice.mcp[0], url: "https://unsafe.invalid/?secret=value" }] },
  ]) {
    assert.throws(() => createIdentityServer({ nextcloud, users: { alice: rule } }, env), /Invalid MilierX/);
  }
});
