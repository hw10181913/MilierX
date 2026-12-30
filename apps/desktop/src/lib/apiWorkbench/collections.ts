/**
 * Adapted from Hoppscotch's collection, REST, GraphQL and rawKeyValue modules.
 * MIT, Copyright (c) 2022. Source revision and changes in vendor/hoppscotch.
 */
import { createRequest, methods, type ApiRequest, type Pair } from "./model";
import { forStorage } from "./library";

type RecordValue = Record<string, unknown>;
type Kind = "rest" | "graphql";
interface Collection {
  v: typeof CollectionSchemaVersion;
  name: string;
  folders: Collection[];
  requests: ReturnType<typeof exportRequest>[];
  auth: { authType: "inherit"; authActive: true };
  headers: Pair[];
  variables: never[];
  description: null;
  preRequestScript: "";
  testScript: "";
}

const CollectionSchemaVersion = 12;
const RESTReqSchemaVersion = "17"; // The REST version is a string, unlike the GraphQL and collection versions.
const GQL_REQ_SCHEMA_VERSION = 10;
const maxBytes = 5 * 1024 * 1024;
const maxRequests = 500;
const maxDepth = 16;
const maxPairs = 256;
const text = (value: unknown) => (typeof value === "string" ? value : "");
const object = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function isGQLRequest(req: RecordValue) {
  return "query" in req && "url" in req && !("endpoint" in req);
}

// Hoppscotch URL-encoded forms use the raw key-value editor's line syntax,
// not the encoded wire bytes. Disabled fields start with '#'.
function applyEscapeIfNeeded(input: string) {
  const stringified = JSON.stringify(input);
  return /[#:]/.test(input) || stringified.slice(1, -1).trim() !== input ? stringified : input;
}

function rawKeyValueEntriesToString(entries: Pair[]) {
  return entries.map(({ key, value, active }) => (active ? "" : "# ") + applyEscapeIfNeeded(key) + ": " + applyEscapeIfNeeded(value)).join("\n");
}

function unquote(part: string) {
  if (part.startsWith('"') && part.endsWith('"')) {
    try {
      return text(JSON.parse(part));
    } catch {
      /* Tolerate unescaped quotes in legacy raw text. */
    }
  }
  return part;
}

function parseRawKeyValueEntries(raw: string): Pair[] {
  const pairs: Pair[] = [];
  const lines = raw.split("\n", maxPairs + 1);
  checkSize(lines.length, maxPairs, "表单行数");
  for (const line of lines) {
    const entry = line.trim();
    if (!entry) continue;
    const active = !entry.startsWith("#");
    const content = active ? entry : entry.slice(1).trimStart();
    const quoted = /^"(?:[^"\\]|\\.)*"\s*:/.exec(content);
    const colon = quoted ? quoted[0].length - 1 : content.indexOf(":");
    const key = unquote((colon < 0 ? content : content.slice(0, colon)).trim());
    const value = colon < 0 ? "" : unquote(content.slice(colon + 1).trim());
    if (key) pairs.push({ key, value, active });
  }
  return pairs;
}

function checkSize(size: number, limit: number, what: string) {
  if (size > limit) throw new Error(what + "超过限制（" + limit + "）");
}

function pairs(value: unknown): Pair[] {
  const rows = list(value);
  checkSize(rows.length, maxPairs, "单组参数数量");
  return rows
    .filter(object)
    .filter((row) => text(row.key).trim())
    .map((row) => ({
      key: text(row.key),
      value: text(row.value),
      active: row.active !== false,
      description: text(row.description),
    }));
}

function mergeHeaders(parent: Pair[], value: unknown) {
  const own = pairs(value);
  const keys = new Set(own.map((pair) => pair.key.toLowerCase()));
  const inherited = parent.filter((pair) => !keys.has(pair.key.toLowerCase())).map((pair) => ({ ...pair }));
  checkSize(own.length + inherited.length, maxPairs, "请求头数量");
  return [...inherited, ...own];
}

function readBody(req: RecordValue, result: ApiRequest, warnings: Set<string>) {
  const body = object(req.body) ? req.body : { contentType: req.contentType, body: req.rawParams ?? req.body };
  const type = text(body.contentType).split(";")[0].trim().toLowerCase();
  if (!type) return;
  if (type === "application/x-www-form-urlencoded") {
    result.bodyType = "form";
    result.form = parseRawKeyValueEntries(text(body.body));
  } else if (type === "multipart/form-data" || type === "application/octet-stream" || type === "binary") {
    warnings.add("不支持的文件或多段表单正文已略过，请检查后再发送");
  } else {
    result.bodyType = /[+/]json$/.test(type) ? "json" : /[+/]xml$/.test(type) ? "xml" : "text";
    result.body = text(body.body);
    if (!["application/json", "application/xml", "text/plain"].includes(type) && !result.headers.some((p) => p.key.toLowerCase() === "content-type")) {
      result.headers.push({ key: "Content-Type", value: text(body.contentType), active: true });
    }
  }
}

function authFor(value: unknown, parent: RecordValue): RecordValue {
  if (!value || (object(value) && value.authType === "inherit")) return parent;
  if (object(value)) return value;
  return { authType: value === "Bearer Token" ? "bearer" : value === "Basic Auth" ? "basic" : "none" };
}

function readAuth(auth: RecordValue, result: ApiRequest, warnings: Set<string>) {
  if (auth.authActive === false || !auth.authType || auth.authType === "none") return;
  function placeholder(value: unknown) {
    if (/^<<[^<>\r\n]+>>$/.test(text(value))) return text(value);
    if (value) warnings.add("已移除明文认证信息，请在发送前补充");
    return "";
  }
  switch (auth.authType) {
    case "bearer":
      result.authType = "bearer";
      result.authValue = placeholder(auth.token);
      break;
    case "basic":
      result.authType = "basic";
      result.username = placeholder(auth.username);
      result.password = placeholder(auth.password);
      break;
    case "api-key":
      if (auth.addTo === "QUERY_PARAMS" || auth.addTo === "Query params") {
        result.params.push({ key: text(auth.key), value: placeholder(auth.value), active: true });
      } else {
        result.authType = "api-key";
        result.authKey = text(auth.key);
        result.authValue = placeholder(auth.value);
      }
      break;
    default:
      warnings.add("已略过不支持的认证方式，请重新配置");
  }
}

function cleanRequest(request: ApiRequest, warnings: Set<string>) {
  const clean = forStorage(request);
  if (clean.url !== request.url || (["headers", "params", "form"] as const).some((key) => clean[key].some((item, index) => item.value !== request[key][index].value))) {
    warnings.add("地址、参数或请求头中的敏感值和网址片段已清除");
  }
  return clean;
}

export function importCollections(source: string): { requests: ApiRequest[]; warnings: string[] } {
  if (source.length > maxBytes || new TextEncoder().encode(source).length > maxBytes) throw new Error("集合文件不能超过 5 MiB");
  let parsed: unknown;
  try {
    parsed = JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("集合文件不是有效的 JSON");
  }
  const requests: ApiRequest[] = [];
  const warnings = new Set<string>();
  let nodes = 0;
  let expandedSize = 0;

  function noteUnsupported(item: RecordValue, collection: boolean) {
    if (text(item.preRequestScript).trim() || text(item.testScript).trim()) warnings.add("脚本已忽略，未执行或保存");
    if (list(collection ? item.variables : item.requestVariables).length) warnings.add("请在环境中单独配置集合和请求变量");
    if (object(item.responses) && Object.keys(item.responses).length) warnings.add("已略过历史响应示例");
  }

  // Adapted from translateToNewCollection. Flatten inherited defaults once,
  // assign independent local IDs, and never instantiate imported scripts.
  function visit(node: unknown, path: string[], parentHeaders: Pair[], parentAuth: RecordValue, inheritedScript = false) {
    checkSize(++nodes, 1000, "集合数量");
    checkSize(path.length + 1, maxDepth, "文件夹层级");
    if (!object(node) || (!Array.isArray(node.requests) && !Array.isArray(node.folders))) throw new Error("请选择 Hoppscotch 集合 JSON 文件");
    noteUnsupported(node, true);
    const hasPreRequest = inheritedScript || !!text(node.preRequestScript).trim();
    const name = text(node.name).trim() || "未分组";
    const folder = [...path, name.replaceAll("\\", "\\\\").replaceAll("/", "\\/")];
    const headers = mergeHeaders(parentHeaders, node.headers);
    const auth = authFor(node.auth, parentAuth);
    for (const raw of list(node.requests)) {
      if (!object(raw)) {
        warnings.add("已略过无效请求");
        continue;
      }
      const gql = isGQLRequest(raw);
      const url = gql ? text(raw.url) : text(raw.endpoint) || text(raw.url) + text(raw.path);
      const method = gql ? "POST" : text(raw.method).toUpperCase();
      if (!url.trim() || !methods.includes(method) || (gql && typeof raw.query !== "string")) {
        warnings.add("已略过地址或方法无效的请求");
        continue;
      }
      checkSize(requests.length + 1, maxRequests, "请求数量");
      noteUnsupported(raw, false);
      const issues = new Set<string>();
      if (hasPreRequest || text(raw.preRequestScript).trim()) issues.add("未导入前置脚本，请检查请求参数");
      const result = createRequest(gql ? "graphql" : "rest");
      result.name = text(raw.name).trim() || "未命名请求";
      result.folder = folder.join("/");
      result.url = url;
      result.method = method;
      result.headers = mergeHeaders(headers, raw.headers);
      if (gql) {
        result.body = text(raw.query);
        result.variables = text(raw.variables) || "{}";
      } else {
        result.params = pairs(raw.params);
        readBody(raw, result, issues);
      }
      readAuth(authFor(raw.auth, auth), result, issues);
      if (raw.httpUser || raw.httpPassword || raw.bearerToken) issues.add("已移除明文认证信息，请在发送前补充");
      // A single large inherited header can be multiplied across all requests.
      expandedSize += JSON.stringify(result).length;
      checkSize(expandedSize, maxBytes * 2, "展开后集合字符数");
      const clean = cleanRequest(result, issues);
      if (issues.size) clean.importWarnings = [...issues];
      for (const issue of issues) warnings.add(issue);
      requests.push(clean);
    }
    for (const child of list(node.folders)) visit(child, folder, headers, auth, hasPreRequest);
  }

  for (const node of Array.isArray(parsed) ? parsed : [parsed]) visit(node, [], [], {});
  if (!requests.length) throw new Error("集合中没有可导入的 REST 或 GraphQL 请求");
  return { requests, warnings: [...warnings] };
}

function makeCollection(name: string): Collection {
  return {
    v: CollectionSchemaVersion,
    name,
    folders: [],
    requests: [],
    auth: { authType: "inherit", authActive: true },
    headers: [],
    variables: [],
    description: null,
    preRequestScript: "",
    testScript: "",
  };
}

function writePairs(items: Pair[]) {
  return items.filter((item) => item.key.trim()).map(({ key, value, active, description }) => ({ key, value, active, description: description ?? "" }));
}

function exportRequest(source: ApiRequest) {
  const request = forStorage(source);
  const auth = { authType: request.authType, authActive: true };
  const common = {
    name: request.name || "未命名请求",
    headers: writePairs(request.headers),
    auth:
      request.authType === "api-key" ? { ...auth, key: request.authKey, value: request.authValue, addTo: "HEADERS" } : request.authType === "bearer" ? { ...auth, token: request.authValue } : request.authType === "basic" ? { ...auth, username: request.username, password: request.password } : auth,
    preRequestScript: "",
    testScript: "",
    description: null,
    responses: {},
  };
  if (request.kind === "graphql") {
    // GraphQL's schema stores query parameters on the URL itself.
    const encode = (input: string) =>
      input
        .split(/(<<[^<>]+>>)/g)
        .map((part, i) => (i % 2 ? part : encodeURIComponent(part)))
        .join("");
    const params = request.params
      .filter((p) => p.active && p.key.trim())
      .map((p) => encode(p.key) + "=" + encode(p.value))
      .join("&");
    const url = params ? request.url + (request.url.includes("?") ? "&" : "?") + params : request.url;
    return { v: GQL_REQ_SCHEMA_VERSION, ...common, url, query: request.body, variables: request.variables || "{}" };
  }
  const contentType = { none: null, json: "application/json", form: "application/x-www-form-urlencoded", xml: "application/xml", text: "text/plain" }[request.bodyType];
  const body = request.bodyType === "form" ? rawKeyValueEntriesToString(request.form.filter((p) => p.key)) : contentType ? request.body : null;
  return { v: RESTReqSchemaVersion, ...common, endpoint: request.url, method: request.method, params: writePairs(request.params), requestVariables: [], body: { contentType, body } };
}

// Whitelist fields so internal IDs, responses and UI state cannot reach a file.
export function exportCollections(requests: ApiRequest[], kind: Kind): string {
  const collections: Collection[] = [];
  for (const request of requests) {
    if (request.kind !== kind) continue;
    if (request.importWarnings?.length) throw new Error("请先检查并保存请求「" + request.name + "」后再导出。");
    const path = request.folder.match(/(?:\\.|[^/\\]|\\$)+/g) ?? ["未分组"];
    checkSize(path.length, maxDepth, "文件夹层级");
    let siblings = collections;
    let node: Collection | undefined;
    for (const segment of path) {
      const name = segment.replace(/\\([/\\])/g, "$1").trim() || "未分组";
      node = siblings.find((item) => item.name === name);
      if (!node) {
        node = makeCollection(name);
        siblings.push(node);
      }
      siblings = node.folders;
    }
    node?.requests.push(exportRequest(request));
  }
  return JSON.stringify(collections, null, 2);
}
