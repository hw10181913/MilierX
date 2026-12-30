// Postman Collection Format v2.1.0: https://schema.getpostman.com/json/collection/v2.1.0/collection.json
import { uuid } from "@/lib/common/utils";
import { addressText, parameterRows } from "./address";
import { importEnvironments } from "./environments";
import { forStorage, sensitive } from "./library";
import { createRequest, methods, maxTestScriptLength, validAssertions, type ApiEnvironment, type ApiRequest, type Pair } from "./model";
import { validatePostmanTests } from "./postmanScript";

type Data = Record<string, unknown>;
const object = (value: unknown): value is Data => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const scalar = (value: unknown) => (typeof value === "boolean" || typeof value === "number" ? String(value) : text(value));
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const mib = 1024 * 1024;
const schema = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
const encoder = new TextEncoder();
const asPostman = (str: string) => str.replace(/<<([^<>]+)>>/g, "{{$1}}");
const placeholder = (value: string) => (/^(?:{{[^{}\r\n]+}}|<<[^<>\r\n]+>>)$/.test(value) ? value : "");
function parse(source: string, limit: number): Data {
  if (source.length > limit || encoder.encode(source).length > limit) throw new Error("Postman 文件超过 " + limit / mib + " MiB");
  let item: unknown;
  try {
    item = JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Postman 文件不是有效的 JSON");
  }
  if (!object(item)) throw new Error("请选择 Postman JSON 文件");
  return item;
}

export function isPostmanCollection(source: string): boolean {
  try {
    const data = parse(source, 5 * mib);
    return object(data.info) && Array.isArray(data.item);
  } catch {
    return false;
  }
}
export function isPostmanEnvironment(source: string): boolean {
  try {
    const data = parse(source, mib);
    return Array.isArray(data.values) && (!data._postman_variable_scope || data._postman_variable_scope === "environment") && typeof data.name === "string";
  } catch {
    return false;
  }
}

function environment(name: string, values: unknown, existing: ApiEnvironment[]) {
  if (!name.trim() || !Array.isArray(values) || values.length > 1000) throw new Error("环境名称或变量列表无效，每个环境最多 1000 个变量");
  const seen = new Set<string>();
  const rows = values.map((row) => {
    if (!object(row)) throw new Error("环境变量格式不正确");
    const key = text(row.key).trim() || text(row.id).trim();
    if (!key || /[<>]/.test(key) || seen.has(key)) throw new Error("环境变量名称不能为空、重复或包含尖括号");
    seen.add(key);
    let secret = row.type === "secret" || !!row.secret;
    const value =
      object(row.value) || Array.isArray(row.value)
        ? JSON.stringify(row.value, (name, entry) => {
            if (sensitive(name)) secret = true;
            return entry;
          })
        : scalar(row.value);
    return { key, value, secret, active: row.enabled !== false && !row.disabled };
  });
  const [result] = importEnvironments(JSON.stringify({ name, variables: rows }), existing);
  result.values.forEach((v, i) => (v.active = rows[i].active));
  return result;
}
export function importPostmanEnvironment(source: string, existing: ApiEnvironment[]): ApiEnvironment {
  const data = parse(source, mib);
  if (data._postman_variable_scope && data._postman_variable_scope !== "environment") throw new Error("请选择 Postman 环境文件");
  return environment(text(data.name), data.values, existing);
}
export function exportPostmanEnvironment(env: ApiEnvironment): string {
  const values = env.values
    .filter((p) => p.key.trim())
    .map((p) => {
      const secret = !!p.secret || sensitive(p.key);
      return { key: p.key.trim(), value: secret ? "" : asPostman(p.value), type: secret ? "secret" : "default", enabled: p.active };
    });
  return JSON.stringify({ id: uuid(), name: env.name, values, _postman_variable_scope: "environment" }, null, 2);
}

function pairs(value: unknown): Pair[] {
  const rows = list(value);
  if (rows.length > 256) throw new Error("单组请求参数最多 256 项");
  return rows
    .filter(object)
    .filter((p) => text(p.key).trim())
    .map((p) => ({
      key: text(p.key),
      value: scalar(p.value),
      active: !p.disabled,
      description: text(object(p.description) ? p.description.content : p.description),
      ...(p.type === "secret" || p.secret === true || p["x-milierx-secret"] === true ? { secret: true } : {}),
    }));
}
function headers(value: unknown) {
  if (typeof value !== "string") return pairs(value);
  return pairs(
    value.split(/\r?\n/, 257).map((line) => {
      const i = line.indexOf(":");
      return i > 0 ? { key: line.slice(0, i).trim(), value: line.slice(i + 1).trim() } : null;
    }),
  );
}

function readAddress(url: unknown, request: ApiRequest, warnings: Set<string>) {
  if (!object(url)) {
    request.url = text(url).trim();
    if (request.url.length > 16384) throw new Error("请求地址超过 16384 个字符");
    return;
  }
  let raw = text(url.raw).trim();
  if (!raw) {
    const host = Array.isArray(url.host) ? url.host.map(text).join(".") : text(url.host);
    const path = Array.isArray(url.path) ? url.path.map((p) => (object(p) ? text(p.value) : text(p))).join("/") : text(url.path);
    if (!host) return;
    raw = (url.protocol ? text(url.protocol) + "://" : "") + host + (url.port ? ":" + scalar(url.port) : "") + (path ? "/" + path.replace(/^\//, "") : "");
  }
  // A Postman URL normally has both raw and query. Its structured query is
  // authoritative, including disabled, duplicate and empty-valued rows.
  if (list(url.query).length) {
    request.params = pairs(url.query);
    raw = raw.split(/[?#]/, 1)[0];
  }
  if (list(url.variable).length) {
    warnings.add("URL 路径变量已转换为环境变量引用，请在环境中补充");
    const names = new Set(pairs(url.variable).map((p) => p.key));
    raw = raw.replace(/\/:([a-zA-Z0-9_.-]+)(?=\/|[?#]|$)/g, (part, name) => (names.has(name) ? "/{{" + name + "}}" : part));
  }
  if (raw.length > 16384) throw new Error("请求地址超过 16384 个字符");
  request.url = raw;
}

function readAuth(auth: unknown, r: ApiRequest, warnings: Set<string>) {
  if (auth == null || (object(auth) && auth.type === "noauth")) return;
  if (!object(auth) || !auth.type) {
    warnings.add("原认证配置无效，请重新配置认证");
    return;
  }
  const type = text(auth.type);
  const props = new Map(pairs(auth[type]).map((row) => [row.key, row.value]));
  function field(key: string) {
    const value = props.get(key) ?? "";
    if (!placeholder(value)) warnings.add(value ? "已清除明文认证信息，请在发送前补充" : "原认证信息不完整，请补充");
    return placeholder(value);
  }
  if (type === "bearer") {
    r.authType = "bearer";
    r.authValue = field("token");
  } else if (type === "basic") {
    r.authType = "basic";
    r.username = field("username");
    r.password = field("password");
  } else if (type === "apikey" && props.get("key")) {
    const key = props.get("key")!;
    if (props.get("in") === "query") {
      const existing = parameterRows(r).filter((p) => p.key !== key);
      r.url = r.url.split("?")[0];
      r.params = [...existing, { key, value: field("value"), active: true, secret: true }];
    } else {
      r.authType = "api-key";
      r.authKey = key;
      r.authValue = field("value");
    }
  } else warnings.add("已跳过不支持的认证方式，请重新配置");
}

function readBody(body: unknown, r: ApiRequest, warnings: Set<string>) {
  if (body == null || (object(body) && body.disabled === true)) return;
  if (!object(body)) {
    warnings.add("原请求体格式无效，请重新配置");
    return;
  }
  if (body.mode === "raw" && typeof body.raw === "string") {
    const options = object(body.options) ? body.options.raw : null;
    const language = object(options) ? text(options.language) : "";
    const mime = r.headers.find((h) => h.active && h.key.toLowerCase() === "content-type")?.value.split(";")[0] ?? "";
    r.bodyType = language === "json" || /[+/]json$/i.test(mime) ? "json" : language === "xml" || /[+/]xml$/i.test(mime) ? "xml" : "text";
    r.body = text(body.raw);
  } else if (body.mode === "urlencoded" && Array.isArray(body.urlencoded)) {
    r.bodyType = "form";
    r.form = pairs(body.urlencoded);
  } else if (body.mode === "graphql" && object(body.graphql) && typeof body.graphql.query === "string") {
    r.kind = "graphql";
    r.method = "POST";
    r.body = text(body.graphql.query);
    const variables = body.graphql.variables;
    r.variables = object(variables) ? JSON.stringify(variables) : text(variables) || "{}";
  } else warnings.add("已跳过文件、多段表单或不支持的请求体，请检查后再发送");
  if (r.bodyType !== "none" && (r.method === "GET" || r.method === "HEAD")) warnings.add("GET 和 HEAD 不发送请求体，请检查请求方法");
}

function scripts(item: Data, warnings: Set<string>, issues: Set<string>) {
  const code: string[] = [];
  // A partial test import could report success after omitting a failing check.
  if (item.event !== undefined && !Array.isArray(item.event)) throw new Error("Postman 响应测试事件必须是数组");
  for (const event of list(item.event)) {
    if (!object(event) || !text(event.listen).trim() || (event.disabled !== undefined && typeof event.disabled !== "boolean")) throw new Error("Postman 响应测试事件格式无效");
    if (event.disabled) continue;
    if (event.listen === "prerequest") {
      const script = event.script;
      if (object(script) && !script.src && (typeof script.exec === "string" ? !script.exec.trim() : Array.isArray(script.exec) && script.exec.every((line) => typeof line === "string" && !line.trim()))) continue;
      issues.add("已跳过前置脚本，请检查请求参数和认证");
      continue;
    }
    const script = event.script;
    if (event.listen !== "test" || !object(script)) throw new Error("Postman 响应测试事件类型不支持或缺少脚本");
    if (script.src !== undefined) throw new Error("不支持外部响应测试，请将测试内容写入集合后再导入");
    if (script.type !== undefined && !/^(text|application)\/javascript$/i.test(text(script.type))) throw new Error("响应测试仅支持 JavaScript 脚本");
    const lines = script.exec;
    if (typeof lines !== "string" && !(Array.isArray(lines) && lines.every((line) => typeof line === "string"))) throw new Error("响应测试脚本必须是文本或字符串数组");
    const exec = typeof lines === "string" ? lines : lines.join("\n");
    if (exec.trim()) code.push(exec);
  }
  const preserved = item["x-milierx-test-script"];
  if (preserved !== undefined && typeof preserved !== "string") throw new Error("MilierX 响应测试脚本必须是文本");
  if (preserved) code.unshift(preserved);
  if (code.length) warnings.add("响应测试仅支持部分 pm.test 语法，导入不会执行脚本，请在发送前检查");
  return code.join("\n");
}
function joinTests(parent: string, own: string) {
  const result = parent && own ? parent + "\n" + own : parent || own;
  if (result.length > maxTestScriptLength) throw new Error("响应测试脚本超过 " + maxTestScriptLength + " 个字符");
  return result;
}

// Only use fixed expressions, normalized numbers and JSON-quoted string literals.
// Preserve all visual rules in an extension even when they cannot be translated.
function portableTests(r: ApiRequest) {
  const operations = { eq: "equal", neq: "not.equal", lt: "below", gt: "above", lte: "most", gte: "least" };
  const lines: string[] = [];
  for (const [i, a] of (r.assertions ?? []).entries()) {
    if (!a.active) continue;
    const path = a.path.trim();
    const emit = (expr: string) => lines.push('pm.test("MilierX ' + (i + 1) + " • " + a.target + '", function () { ' + expr + "; });");
    if (a.target === "validJson") {
      emit("pm.response.to.have.jsonBody()");
      continue;
    }
    const absence = a.operator === "missing";
    if (absence || a.operator === "exists") {
      const neg = absence ? ".not" : "";
      if (a.target === "header" && path) emit("pm.response.to" + neg + ".have.header(" + JSON.stringify(path) + ")");
      if (a.target === "json" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(path) && !["__proto__", "constructor", "prototype"].includes(path)) emit("pm.expect(pm.response.json()).to" + neg + ".have.property(" + JSON.stringify(path) + ")");
      continue;
    }
    if (a.target === "body" && !a.expected.includes("{{") && !a.expected.includes("<<")) {
      const ops = { eq: "equal", neq: "not.equal", contains: "include", notContains: "not.include" };
      const op = ops[a.operator as keyof typeof ops];
      if (op && (a.expected || !op.endsWith("include"))) emit("pm.expect(pm.response.text()).to." + op + "(" + JSON.stringify(a.expected) + ")");
      continue;
    }
    if (!(a.target === "status" || a.target === "time") || !a.expected.trim()) continue;
    const n = Number(a.expected);
    if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) continue;
    const op = operations[a.operator as keyof typeof operations];
    if (!op) continue;
    const field = a.target === "status" ? "code" : "responseTime";
    lines.push('pm.test("MilierX ' + (i + 1) + " • " + field + '", function () { pm.expect(pm.response.' + field + ").to.be." + op + "(" + n + "); });");
  }
  return lines.join("\n");
}

export function importPostmanCollection(source: string): { requests: ApiRequest[]; warnings: string[]; environment?: ApiEnvironment } {
  const data = parse(source, 5 * mib);
  if (!object(data.info) || !Array.isArray(data.item)) throw new Error("请选择 Postman Collection v2.1 JSON 文件");
  if (data.info.schema && !/\/v2\.1(?:\.\d+)?\//i.test(text(data.info.schema))) throw new Error("请在 Postman 中导出 Collection v2.1 格式");
  const warnings = new Set<string>();
  const requests: ApiRequest[] = [];
  const name = text(data.info.name).trim() || "Postman";
  const folderName = (s: string) => s.replaceAll("\\", "\\\\").replaceAll("/", "\\/");
  let count = 0,
    bytes = 0;
  function visit(items: unknown[], path: string[], auth: unknown, parentTests: string, inherited: Set<string>) {
    if (path.length > 16) throw new Error("文件夹层级超过 16 层");
    for (const item of items) {
      if (++count > 1500) throw new Error("集合条目超过 1500 项");
      if (!object(item)) throw new Error("Postman 集合条目格式无效");
      const issues = new Set(inherited);
      if (list(item.variable).length) issues.add("目录和请求级变量请在环境中手动配置");
      const own = scripts(item, warnings, issues);
      if (Array.isArray(item.item)) {
        visit(item.item, [...path, folderName(text(item.name).trim() || "未分组")], item.auth ?? auth, joinTests(parentTests, own), issues);
        continue;
      }
      const req: Data = object(item.request) ? item.request : { url: text(item.request) };
      const r = createRequest();
      r.name = text(item.name).trim() || "未命名请求";
      r.folder = path.join("/");
      r.method = text(req.method).toUpperCase() || "GET";
      readAddress(req.url, r, issues);
      if (!r.url || !methods.includes(r.method)) {
        warnings.add("已跳过地址或请求方法无效的条目");
        continue;
      }
      if (requests.length >= 500) throw new Error("请求数量超过 500 项");
      if (list(item.response).length) warnings.add("历史响应和示例已略过");
      r.headers = headers(req.header);
      readBody(req.body, r, issues);
      readAuth(req.auth ?? auth, r, issues);
      const rules = item["x-milierx-assertions"];
      if (rules !== undefined) {
        if (!validAssertions(rules)) throw new Error("MilierX 可视化断言格式无效");
        r.assertions = rules.map(({ active, target, operator, path, expected }) => ({ active, target, operator, path, expected }));
      }
      const timeout = item["x-milierx-timeout-ms"];
      if (typeof timeout === "number" && Number.isInteger(timeout) && timeout >= 1 && timeout <= 120000) r.timeoutMs = timeout;
      const generated = portableTests(r);
      const script = generated && (own === generated || own.endsWith("\n" + generated)) ? own.slice(0, -generated.length).replace(/\n$/, "") : own;
      const tests = joinTests(parentTests, script);
      if (tests) r.testScript = tests;
      bytes += encoder.encode(JSON.stringify(r)).length;
      if (bytes > 5 * mib) throw new Error("展开后集合超过 5 MiB");
      const clean = forStorage(r);
      if (r.url.includes("#")) warnings.add("已移除网址片段");
      if (JSON.stringify(clean) !== JSON.stringify({ ...r, url: r.url.split("#")[0] })) issues.add("已清除地址、参数或请求头中的敏感值，请补充");
      if (issues.size) {
        clean.importWarnings = [...issues];
        issues.forEach((issue) => warnings.add(issue));
      }
      requests.push(clean);
    }
  }
  const env = list(data.variable).length ? environment(name, data.variable, []) : undefined;
  if (env) warnings.add("集合变量将另存为环境，私密值留空");
  const inherited = new Set<string>();
  const parentTests = scripts(data, warnings, inherited);
  visit(data.item, data["x-milierx-root"] === true ? [] : [folderName(name)], data.auth, parentTests, inherited);
  if (!requests.length) throw new Error("集合中没有可导入的 REST 或 GraphQL 请求");
  return { requests, warnings: [...warnings], environment: env };
}

function rows(items: Pair[]) {
  return items.filter((p) => p.key.trim()).map((p) => ({ key: asPostman(p.key), value: asPostman(p.value), disabled: !p.active, description: p.description || undefined, "x-milierx-secret": p.secret || undefined }));
}
function writeUrl(r: ApiRequest) {
  const raw = asPostman(addressText(r));
  // The Postman SDK also builds URLs from components when it receives an object.
  const [base] = raw.split("?");
  const [, protocol, host, port, path] = base.match(/^(?:([a-z]+):\/\/)?(\[[^\]]+\]|[^/:]+)(?::([^/]+))?(?:\/(.*))?$/i) ?? [];
  if (!host) return raw;
  return { raw, protocol, host: [host], port, path: path?.split("/"), query: rows(parameterRows(r)) };
}
function writeAuth(r: ApiRequest) {
  function attr(key: string, value: string) {
    return { key, value: asPostman(value), type: "string" };
  }
  if (r.authType === "bearer") return { type: "bearer", bearer: [attr("token", r.authValue)] };
  if (r.authType === "basic") return { type: "basic", basic: [attr("username", placeholder(r.username)), attr("password", r.password)] };
  if (r.authType === "api-key") return { type: "apikey", apikey: [attr("in", "header"), attr("key", r.authKey), attr("value", r.authValue)] };
  return { type: "noauth" };
}
function writeBody(r: ApiRequest) {
  if (r.kind === "graphql") return { mode: "graphql", graphql: { query: asPostman(r.body), variables: asPostman(r.variables || "{}") } };
  if (r.bodyType === "form") return { mode: "urlencoded", urlencoded: rows(r.form) };
  if (r.bodyType !== "none") return { mode: "raw", raw: asPostman(r.body), options: { raw: { language: r.bodyType } } };
}
function writeItem(request: ApiRequest) {
  const r = forStorage(request);
  const source = r.testScript ?? "";
  const unsupported = source && validatePostmanTests(source);
  const exec = [unsupported ? "" : source, portableTests(r)].filter(Boolean).join("\n");
  return {
    name: r.name || "未命名请求",
    request: { method: r.kind === "graphql" ? "POST" : r.method, url: writeUrl(r), header: rows(r.headers), auth: writeAuth(r), body: writeBody(r) },
    event: exec ? [{ listen: "test", script: { type: "text/javascript", exec: exec.split(/\r?\n/) } }] : undefined,
    "x-milierx-assertions": r.assertions,
    "x-milierx-timeout-ms": r.timeoutMs,
    "x-milierx-test-script": unsupported ? source : undefined,
  };
}

interface Group {
  name: string;
  item: (Group | ReturnType<typeof writeItem>)[];
}
export function exportPostmanCollection(requests: ApiRequest[]): string {
  const files = requests.filter((r) => r.kind === "rest" || r.kind === "graphql");
  if (!files.length || files.length > 500) throw new Error("请选择 1 至 500 个 REST 或 GraphQL 请求");
  if (files.some((r) => r.importWarnings?.length)) throw new Error("请先检查并确认导入不完整的请求，保存后再导出");
  const item: Group["item"] = [];
  for (const r of files) {
    const path = r.folder.match(/(?:\\.|[^/\\]|\\$)+/g) ?? [];
    if (path.length > 16) throw new Error("文件夹层级超过 16 层");
    let children = item;
    for (const segment of path) {
      const name = segment.replace(/\\([/\\])/g, "$1").trim();
      let folder = children.find((entry): entry is Group => "item" in entry && entry.name === name);
      if (!folder) {
        folder = { name, item: [] };
        children.push(folder);
      }
      children = folder.item;
    }
    children.push(writeItem(r));
  }
  return JSON.stringify({ info: { name: "MilierX", schema }, item, "x-milierx-root": true }, null, 2);
}
