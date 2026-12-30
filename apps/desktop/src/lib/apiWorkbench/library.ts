import { validAssertions, maxTestScriptLength, createRequest, protocols, contentTypes, methods, type Pair, type ApiEnvironment, type ApiRequest } from "./model";

export interface Library {
  requests: ApiRequest[];
  environments: ApiEnvironment[];
}
export const libraryKey = "milierx.api-library.v1";
export const emptyLibrary = (): Library => ({ requests: [], environments: [] });
export const clone = <T>(item: T): T => JSON.parse(JSON.stringify(item));
export const sensitive = (name: string) => /authorization|cookie|token|api[-_ ]?key|secret|passw(?:or)?d|credential|session[-_ ]?id|signature|^key$/i.test(name.trim());
const placeholder = (value: string) => (/^(?:(?:Bearer|Basic)\s+)?(?:<<[^<>]+>>|\{\{[^{}]+\}\})$/i.test(value.trim()) ? value : "");
const cleanRows = (rows: Pair[], extraKey?: string) => rows.map((row) => (row.secret || sensitive(row.key) || (extraKey && row.key.toLowerCase() === extraKey.toLowerCase()) ? { ...row, value: placeholder(row.value) } : { ...row }));

export function forStorage(req: ApiRequest): ApiRequest {
  const r = clone(req);
  r.authValue = placeholder(r.authValue);
  r.password = placeholder(r.password);
  r.headers = cleanRows(r.headers, r.authType === "api-key" ? r.authKey : undefined);
  r.params = cleanRows(r.params);
  r.form = cleanRows(r.form);
  if (/^[a-z]+:\/\/[^/?#]*@/i.test(r.url.trim()) || (/^[a-z]+:\/\//i.test(r.url.trim()) && /[\r\n]/.test(r.url))) throw new Error("请移除接口地址中的账号和密码。");
  r.url = r.url.split("#")[0].replace(/([?&])([^&=?]+)=([^&]*)/g, (match, prefix, name, value) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(name);
    } catch {
      throw new Error("接口参数的编码无效。");
    }
    return sensitive(decoded) ? prefix + name + "=" + placeholder(value) : match;
  });
  return r;
}

function validPairs(rows: unknown): rows is Pair[] {
  return Array.isArray(rows) && rows.length <= 1000 && rows.every((p) => p && typeof p.key === "string" && typeof p.value === "string" && typeof p.active === "boolean" && (p.secret === undefined || typeof p.secret === "boolean"));
}
function validate(lib: Library) {
  if (!Array.isArray(lib?.requests) || !Array.isArray(lib.environments)) throw new Error("接口数据格式不正确。");
  if (lib.requests.length > 500 || lib.environments.length > 100) throw new Error("本机最多保存 500 个请求和 100 个环境。");
  const ids = new Set<string>();
  for (const item of [...lib.requests, ...lib.environments]) {
    if (!item || typeof item.name !== "string" || !item.name.trim() || typeof item.id !== "string" || !item.id || ids.has(item.id)) throw new Error("名称为空或数据标识重复。");
    ids.add(item.id);
  }
  for (const env of lib.environments) {
    if (!validPairs(env.values)) throw new Error("环境变量格式不正确。");
    const names = env.values.map((p) => p.key.trim());
    if (new Set(names).size !== names.length || names.some((k) => !k || /[<>]/.test(k))) throw new Error("环境变量名称不能为空、重复或包含尖括号。");
  }
  const fields = Object.keys(createRequest()).filter((k) => !["params", "headers", "form"].includes(k)) as (keyof ApiRequest)[];
  for (const r of lib.requests) {
    if (
      !fields.every((k) => typeof r[k] === "string") ||
      !Object.prototype.hasOwnProperty.call(protocols, r.kind) ||
      !Object.prototype.hasOwnProperty.call(contentTypes, r.bodyType) ||
      !methods.includes(r.method) ||
      !["none", "bearer", "basic", "api-key"].includes(r.authType) ||
      ![r.params, r.headers, r.form].every(validPairs) ||
      (r.importWarnings !== undefined && (!Array.isArray(r.importWarnings) || r.importWarnings.length > 20 || r.importWarnings.some((note) => typeof note !== "string" || note.length > 512))) ||
      (r.assertions !== undefined && !validAssertions(r.assertions)) ||
      (r.testScript !== undefined && (typeof r.testScript !== "string" || r.testScript.length > maxTestScriptLength)) ||
      (r.timeoutMs !== undefined && (!Number.isInteger(r.timeoutMs) || r.timeoutMs < 1 || r.timeoutMs > 120000)) ||
      [r.protocols, r.eventName].some((s) => s !== undefined && typeof s !== "string")
    )
      throw new Error("请求数据格式不正确。");
  }
}

export function loadLibrary(raw: string | null) {
  if (!raw) return emptyLibrary();
  const data = JSON.parse(raw) as Library;
  validate(data);
  return data;
}
export function encodeLibrary(library: Library) {
  validate(library);
  const raw = JSON.stringify({
    requests: library.requests.map(forStorage),
    environments: library.environments.map((env) => ({ ...env, values: env.values.map((p) => (p.secret || sensitive(p.key) ? { ...p, value: "" } : p)) })),
  });
  if (new TextEncoder().encode(raw).length > 5 * 1024 * 1024) throw new Error("集合和环境超过 5 MiB，请精简后再保存。");
  return raw;
}
