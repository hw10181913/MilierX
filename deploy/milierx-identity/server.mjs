// Run behind a TLS reverse proxy. Only the configured Nextcloud origin receives
// the user's application password. Incoming requests cannot select a backend.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

const LOGIN = "/api/v1/ai/login";
const PROFILE = "/api/v1/ai/profile";
const LOGOUT = "/api/v1/ai/logout";
const MAX_BODY = 16_384;
const providers = new Set(["openai", "openai-compatible", "claude", "anthropic-compatible", "gemini", "deepseek", "kimi", "minimax", "qwen", "zhipu", "ollama", "custom"]);

const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v, bytes) => typeof v === "string" && v.trim() !== "" && Buffer.byteLength(v) <= bytes && !/\p{Cc}/u.test(v);
const validUser = (id) => text(id, 255) && id.trim() === id && id !== "." && id !== ".." && !/[:/\\%]/.test(id);

class Fault extends Error {
  constructor(code) {
    super("Identity request failed");
    this.code = code;
  }
}

function check(ok) {
  if (!ok) throw new Error("Invalid MilierX identity configuration");
}

function address(value, cloud = false) {
  check(text(value, 2048) && !/[?#\\]/.test(value));
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  check((url.protocol === "https:" || (local && url.protocol === "http:")) && !url.username && !url.password);
  if (cloud) check(!/\/(index|remote)\.php/.test(url.pathname));
  return cloud ? url.href.replace(/\/+$/, "") : url.href;
}

function grants(rows, models, env) {
  const ids = new Set();
  check(Array.isArray(rows));
  return rows.map((item) => {
    check(object(item) && text(item.id, 256) && !ids.has(item.id) && text(item.name, 128));
    ids.add(item.id);
    const entry = { id: item.id, name: item.name };
    if (models) {
      check(providers.has(item.provider) && text(item.model, 256));
      entry.provider = item.provider;
      entry.model = item.model;
      entry.endpoint = address(item.endpoint);
      if (item.apiStyle !== undefined) {
        check(["responses", "completions", "anthropic-messages"].includes(item.apiStyle));
        entry.apiStyle = item.apiStyle;
      }
      if (item.authMethod !== undefined) {
        check(["api-key", "bearer"].includes(item.authMethod));
        entry.authMethod = item.authMethod;
      }
    } else {
      entry.url = address(item.url);
    }
    // The adapter does not accept plaintext credentials in the config file.
    const key = models ? "apiKey" : "token";
    const variable = item[key + "Env"];
    check(Object.keys(item).every((name) => Object.hasOwn(entry, name) || name === key + "Env"));
    if (variable !== undefined) {
      check(typeof variable === "string" && /^MILIERX_GRANT_[A-Z0-9_]+$/.test(variable));
      check(text(env[variable], 8192));
      entry[key] = env[variable];
    }
    return entry;
  });
}

function publicSettings(value) {
  if (Array.isArray(value)) return value.every(publicSettings);
  if (!object(value)) return true;
  return Object.entries(value).every(([key, item]) => !/(password|token|apikey|secret|authorization|privatekey|bearer|cookie)/i.test(key.replace(/[-_]/g, "")) && publicSettings(item));
}

function settings(config, env) {
  check(object(config) && object(config.users));
  const cloud = address(config.nextcloud, true);
  const ttlMinutes = config.ttlMinutes ?? 480;
  check(Number.isInteger(ttlMinutes) && ttlMinutes >= 1 && ttlMinutes <= 1440);
  const users = new Map();
  for (const [id, entry] of Object.entries(config.users)) {
    check(validUser(id) && object(entry) && Object.keys(entry).every((key) => ["models", "mcp", "settings"].includes(key)));
    const prefs = entry.settings ?? {};
    check(object(prefs) && publicSettings(prefs));
    const profile = { models: grants(entry.models ?? [], true, env), mcp: grants(entry.mcp ?? [], false, env), settings: prefs };
    check(profile.models.length + profile.mcp.length <= 512 && Buffer.byteLength(JSON.stringify(profile)) < 900_000);
    users.set(id, profile);
  }
  return { users, cloud, ttl: ttlMinutes * 60_000 };
}

async function jsonBody(stream, limit, code) {
  const parts = [];
  let total = 0;
  for await (const part of stream) {
    total += part.length;
    if (total > limit) throw new Fault(code);
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new Fault(code);
  }
}

async function validate(cloud, username, password) {
  const response = await fetch(cloud + "/ocs/v2.php/cloud/user?format=json", {
    redirect: "error",
    signal: AbortSignal.timeout(12000),
    headers: {
      Accept: "application/json",
      "OCS-APIRequest": "true",
      Authorization: "Basic " + Buffer.from(username + ":" + password, "utf8").toString("base64"),
    },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Fault([401, 403].includes(response.status) ? 401 : 502);
  }
  const { ocs } = await jsonBody(response.body, 256 * 1024, 502);
  if (ocs?.meta?.status !== "ok" || ![100, 200].includes(ocs.meta.statuscode) || ocs.data?.id !== username || ocs.data.enabled === false) throw new Fault(401);
  const name = ocs.data["display-name"] ?? ocs.data.displayname ?? ocs.data.displayName;
  return text(name, 512) ? name : username;
}

function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, private",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data === undefined ? undefined : JSON.stringify(data));
}

export function createIdentityServer(config, env = process.env, now = Date.now) {
  const { users, cloud, ttl } = settings(config, env);
  const sessions = new Map();
  const attempts = new Map();
  function reap() {
    const time = now();
    for (const store of [sessions, attempts]) {
      for (const [key, value] of store) if (value.expires <= time) store.delete(key);
    }
  }
  function sessionFor(req) {
    const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
    const session = sessions.get(token);
    if (!session || session.expires <= now()) throw new Fault(401);
    return { token, session };
  }

  async function handle(req, res) {
    if (req.headers.origin !== undefined) throw new Fault(403);
    if (![LOGIN, PROFILE, LOGOUT].includes(req.url)) throw new Fault(404);
    const login = req.url === LOGIN;
    if (req.method !== (req.url === PROFILE ? "GET" : "POST")) throw new Fault(405);
    reap();
    if (req.url === LOGOUT) {
      sessions.delete(sessionFor(req).token);
      send(res, 204);
      return;
    }
    let session;
    let token;
    if (login) {
      if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) throw new Fault(415);
      if (Number(req.headers["content-length"]) > MAX_BODY) throw new Fault(413);
      const body = await jsonBody(req, MAX_BODY, 400);
      if (!object(body) || !validUser(body.username) || !text(body.password, 2048)) throw new Fault(400);
      if (!users.has(body.username)) throw new Fault(401);
      const window = attempts.get(body.username) ?? { count: 0, expires: now() + 60000 };
      attempts.set(body.username, window);
      if (++window.count > 10) throw new Fault(429);
      session = { username: body.username, password: body.password };
    } else {
      ({ token, session } = sessionFor(req));
    }
    const { username, password } = session;
    let displayName;
    try {
      displayName = await validate(cloud, username, password);
    } catch (failure) {
      if (token && failure instanceof Fault && failure.code === 401) sessions.delete(token);
      throw failure;
    }
    const profile = {
      userId: username,
      displayName,
      nextcloud: { serverUrl: cloud, username },
      ...users.get(username),
    };
    if (login) {
      if (sessions.size >= 4096) throw new Fault(503);
      token = randomBytes(32).toString("base64url");
      session.expires = now() + ttl;
      sessions.set(token, session);
      profile.token = token;
      profile.nextcloud.appPassword = password;
    } else if (sessions.get(token) !== session || session.expires <= now()) {
      throw new Fault(401);
    }
    send(res, 200, profile);
  }

  const server = createServer({ requestTimeout: 20000, headersTimeout: 10000 }, (req, res) => {
    void handle(req, res).catch((failure) => {
      const status = failure instanceof Fault ? failure.code : 502;
      send(res, status, { error: status === 401 ? "authentication_required" : "request_failed" });
    });
  });
  const timer = setInterval(reap, 60000);
  timer.unref();
  server.on("close", () => {
    clearInterval(timer);
    sessions.clear();
    attempts.clear();
  });
  return server;
}

if (import.meta.main) {
  try {
    const configPath = process.env.MILIERX_IDENTITY_CONFIG;
    const port = Number(process.env.MILIERX_IDENTITY_PORT ?? 8765);
    check(configPath && Number.isInteger(port) && port >= 1 && port <= 65535);
    const config = JSON.parse((await readFile(configPath, "utf8")).replace(/^\uFEFF/, ""));
    const server = createIdentityServer(config);
    server.on("error", () => {
      console.error("MilierX 身份服务无法监听，请检查端口。");
      process.exitCode = 1;
    });
    server.listen(port, "127.0.0.1", () => console.log("MilierX 身份服务已启动，回环端口 " + port));
  } catch {
    console.error("MilierX 身份服务未启动，请检查配置路径、授权清单和环境变量。");
    process.exitCode = 1;
  }
}
