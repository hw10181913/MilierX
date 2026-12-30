import { uuid } from "@/lib/common/utils";

export interface Pair {
  key: string;
  value: string;
  active: boolean;
  description?: string;
  secret?: boolean;
}
export const protocols = { rest: "REST", graphql: "GraphQL", websocket: "WebSocket", sse: "SSE" } as const;
export const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
export const contentTypes = { none: "无", json: "JSON", form: "表单", text: "文本", xml: "XML" } as const;
export type Protocol = keyof typeof protocols;

export interface ApiRequest {
  id: string;
  name: string;
  folder: string;
  kind: Protocol;
  method: string;
  url: string;
  params: Pair[];
  headers: Pair[];
  bodyType: keyof typeof contentTypes;
  body: string;
  form: Pair[];
  authType: "none" | "bearer" | "basic" | "api-key";
  authKey: string;
  authValue: string;
  username: string;
  password: string;
  variables: string;
  protocols?: string;
  eventName?: string;
  importWarnings?: string[];
  assertions?: ApiAssertion[];
  testScript?: string;
  timeoutMs?: number;
}

export function createRequest(kind: Protocol = "rest"): ApiRequest {
  return {
    id: uuid(),
    name: "",
    folder: "",
    kind,
    method: kind === "graphql" ? "POST" : "GET",
    url: "",
    params: [],
    headers: [],
    bodyType: "none",
    body: "",
    form: [],
    variables: "{}",
    authType: "none",
    authKey: "X-API-Key",
    authValue: "",
    username: "",
    password: "",
  };
}

export function methodLabel(request: ApiRequest) {
  if (request.kind === "rest") return request.method;
  return { graphql: "GQL", websocket: "WS", sse: "SSE" }[request.kind];
}

export const assertionTargets = { status: "状态码", time: "耗时 (ms)", size: "大小 (B)", header: "响应头", body: "响应正文", json: "JSON 字段", validJson: "有效 JSON" } as const;
export const assertionOperators = { eq: "等于", neq: "不等于", lt: "小于", lte: "小于等于", gt: "大于", gte: "大于等于", contains: "包含", notContains: "不包含", exists: "存在", missing: "不存在", type: "类型为", valid: "格式正确" } as const;
export interface ApiAssertion {
  target: keyof typeof assertionTargets;
  operator: keyof typeof assertionOperators;
  path: string;
  expected: string;
  active: boolean;
}
export interface TestResult {
  name: string;
  passed: boolean;
  message: string;
}

export interface ApiEnvironment {
  id: string;
  name: string;
  values: Pair[];
}
export interface ApiResponse {
  status: number;
  statusText: string;
  headers: { key: string; value: string }[];
  body: string;
  binary: boolean;
  durationMs: number;
  size: number;
  truncated: boolean;
}
export const bodyLimit = 4 * 1024 * 1024;

const numericConditions: ApiAssertion["operator"][] = ["eq", "neq", "lt", "lte", "gt", "gte"];
export const allowedOperators: Record<ApiAssertion["target"], ApiAssertion["operator"][]> = {
  status: numericConditions,
  time: numericConditions,
  size: numericConditions,
  header: ["contains", "eq", "neq", "notContains", "exists", "missing"],
  body: ["contains", "notContains", "eq", "neq"],
  json: ["exists", "missing", "type", "eq", "neq", "contains", "notContains", "lt", "lte", "gt", "gte"],
  validJson: ["valid"],
};
export const maxAssertions = 50;
export const maxTestScriptLength = 32768;
export function validAssertions(value: unknown): value is ApiAssertion[] {
  return (
    Array.isArray(value) &&
    value.length <= maxAssertions &&
    value.every(
      (a: ApiAssertion) =>
        a &&
        typeof a.target === "string" &&
        Object.prototype.hasOwnProperty.call(allowedOperators, a.target) &&
        allowedOperators[a.target].includes(a.operator) &&
        typeof a.path === "string" &&
        a.path.length <= 512 &&
        typeof a.expected === "string" &&
        a.expected.length <= 4096 &&
        typeof a.active === "boolean",
    )
  );
}
