// Adapted from Hoppscotch's environment and EffectiveURL helpers. See vendor/hoppscotch.
import { uuid } from "@/lib/common/utils";
import { HOPP_SUPPORTED_PREDEFINED_VARIABLES } from "./hoppscotch/predefinedVariables";
import { bodyLimit, methods, type ApiRequest, type Pair } from "./model";

const variablePattern = /<<([^<>]+)>>|\{\{([^{}]+)\}\}/;
const allVariables = new RegExp(variablePattern.source, "g");
const predefined = new Map<string, () => string>(HOPP_SUPPORTED_PREDEFINED_VARIABLES.map((variable) => [variable.key, variable.getValue]));
const prohibitedHeaders = /^(?:host|content-length|connection|transfer-encoding|upgrade|te|trailer|keep-alive|proxy-authorization|proxy-connection)$/i;
const encoder = new TextEncoder();

export function expandVariables(input: string, variables: Pair[]) {
  let result = input;
  const values = new Map(variables.filter((v) => v.active).map((v) => [v.key.trim(), v.value]));
  for (let depth = 0; depth < 10; depth++) {
    let size = result.length;
    const resolved = result.replace(allVariables, (match, hoppName: string | undefined, postmanName: string | undefined) => {
      const name = (hoppName ?? postmanName ?? "").trim();
      const value = predefined.get(name)?.() ?? values.get(name);
      if (value === undefined) throw new Error("请先设置环境变量 " + match.slice(0, 80));
      size += value.length - match.length;
      if (size > bodyLimit) throw new Error("变量展开后超出 4 MiB 限制。");
      return value;
    });
    if (!resolved.includes("<<") && !resolved.includes("{{")) return resolved;
    if (!variablePattern.test(resolved)) return resolved;
    result = resolved;
  }
  throw new Error("环境变量存在循环引用或嵌套超过 10 层。");
}

function basicValue(username: string, password: string) {
  if (username.includes(":")) throw new Error("Basic 用户名不能含冒号。");
  const bytes = encoder.encode(username + ":" + password);
  if (bytes.length > 32768) throw new Error("认证信息过长。");
  return "Basic " + btoa(String.fromCharCode(...bytes));
}

export function resolveUrl(request: ApiRequest, variables: Pair[]) {
  const raw = expandVariables(request.url.trim(), variables);
  const ws = request.kind === "websocket";
  if (!(ws ? /^wss?:\/\//i : /^https?:\/\//i).test(raw) || /[\r\n]/.test(raw)) {
    throw new Error(ws ? "请输入以 ws:// 或 wss:// 开头的地址。" : "请输入以 http:// 或 https:// 开头的地址。");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("接口地址格式无效。");
  }
  if (url.username || url.password) throw new Error("请勿在地址中写账号密码，请使用认证选项。");
  url.hash = "";
  const query = new URLSearchParams();
  for (const { key, value, active } of request.params) {
    if (active && key.trim()) query.append(expandVariables(key.trim(), variables), expandVariables(value, variables));
  }
  // Keep an existing query's exact encoding, including the order of repeated keys.
  if (query.toString()) url.search += (url.search ? "&" : "") + query.toString();
  if (url.href.length > 16384) throw new Error("接口地址超过 16 KiB。");
  return url.href;
}

export function parseJson(content: string, label: string) {
  try {
    return JSON.parse(content);
  } catch (error) {
    const position = String(error).match(/position (\d+)/)?.[1];
    throw new Error(label + "不是有效的 JSON" + (position ? "，请检查第 " + (Number(position) + 1) + " 个字符附近。" : "。"));
  }
}

export function prepareRequest(r: ApiRequest, variables: Pair[], timeoutMs: number) {
  if (r.importWarnings?.length) throw new Error("请先检查导入时缺失的配置并确认。");
  const url = resolveUrl(r, variables);
  const method = r.kind === "graphql" ? "POST" : r.method;
  if (!methods.includes(method)) throw new Error("不支持此请求方法。");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error("超时时间应为 1 至 120000 毫秒。");
  const expand = (str: string) => expandVariables(str, variables);
  const active = (pair: Pair) => pair.active && pair.key.trim().length > 0;
  const headers = r.headers.filter(active).map(({ key, value }) => ({ key: expand(key.trim()), value: expand(value) }));
  const has = (name: string) => headers.some((h) => h.key.toLowerCase() === name.toLowerCase());
  const add = (key: string, value: string) => {
    if (!has(key)) headers.push({ key, value });
  };
  if (r.authType !== "none") {
    const key = r.authType === "api-key" ? expand(r.authKey.trim()) : "Authorization";
    if (!has(key)) {
      if (r.authType === "basic") {
        if (!r.username) throw new Error("请在认证中填写用户名。");
        add(key, basicValue(expand(r.username), expand(r.password)));
      } else {
        const value = expand(r.authValue);
        if (!value) throw new Error("请在认证中填写令牌或 API Key。");
        add(key, r.authType === "bearer" ? "Bearer " + value : value);
      }
    }
  }
  let body: string | null = null;
  if (r.kind === "graphql") {
    const query = expand(r.body);
    if (!query.trim()) throw new Error("请填写 GraphQL 查询。");
    const vars = parseJson(expand(r.variables.trim() || "{}"), "GraphQL 变量");
    if (!vars || typeof vars !== "object" || Array.isArray(vars)) throw new Error("GraphQL 变量必须是 JSON 对象。");
    body = JSON.stringify({ query, variables: vars });
    add("Content-Type", "application/json");
  } else if (r.bodyType !== "none" && method !== "GET" && method !== "HEAD") {
    if (r.bodyType === "form") {
      const form = new URLSearchParams();
      for (const { key, value } of r.form.filter(active)) form.append(expand(key), expand(value));
      body = form.toString();
      add("Content-Type", "application/x-www-form-urlencoded");
    } else {
      body = expand(r.body);
      if (r.bodyType === "json") parseJson(body, "请求体");
      add("Content-Type", { json: "application/json", text: "text/plain", xml: "application/xml" }[r.bodyType]);
    }
  }
  for (const h of headers) {
    if (!/^[!#$%&'*+.^_|~A-Za-z0-9-]+$/.test(h.key) || /[\r\n\0]/.test(h.value)) throw new Error("请检查请求头名称和值，不能含换行或非法字符。");
    if (prohibitedHeaders.test(h.key)) throw new Error(h.key + " 由客户端管理，请关闭这项请求头。");
  }
  if (headers.length > 128 || headers.reduce((size, h) => size + encoder.encode(h.key + h.value).length, 0) > 65536) throw new Error("请求头超过 128 行或 64 KiB。");
  if (body && encoder.encode(body).length > bodyLimit) throw new Error("请求体不能超过 4 MiB。");
  return { id: uuid(), method, url, headers, body, timeoutMs };
}

export type PreparedRequest = ReturnType<typeof prepareRequest>;
