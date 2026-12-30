import { evaluateTests } from "./assertions";
import { clone, sensitive } from "./library";
import type { ApiRequest, Pair, TestResult } from "./model";
import { validatePostmanTests } from "./postmanScript";
import { expandVariables, prepareRequest, type PreparedRequest } from "./request";
import { sendRequest } from "./transport";

// Keep the resolved target out of JSON and reports. Dynamic path/query variables
// must not select a different resource between confirmation and dispatch.
const exactUrl = Symbol("preview URL");
export interface Preview {
  request: ApiRequest;
  method: string;
  target: string;
  origin: string;
  [exactUrl]?: string;
  changesData: boolean;
  issue: string;
  timeoutMs: number;
}

export const resultLabels = {
  queued: "等待中",
  running: "运行中",
  passed: "通过",
  failed: "失败",
  untested: "未配置断言",
  cancelled: "已取消",
  skipped: "已跳过",
};
export const reasonLabels = {
  http: "HTTP 错误，未配置断言",
  timeout: "请求超时",
  network: "请求失败，请检查网络、证书或跨域设置",
  truncated: "响应已截断，无法验证完整内容",
  evaluation: "无法完成断言，请检查测试配置",
  invalid: "请求未通过发送前检查",
  stopped: "已提前停止",
  cancelled: "用户取消了运行",
};
export interface RunResult {
  name: string;
  method: string;
  state: keyof typeof resultLabels;
  reason?: keyof typeof reasonLabels;
  status?: number;
  durationMs?: number;
  tests: TestResult[];
}

function mayChange(request: ApiRequest) {
  return request.kind === "graphql" || !["GET", "HEAD", "OPTIONS"].includes(request.method);
}

function checkedRequest(request: ApiRequest, variables: Pair[], timeoutMs: number) {
  if (request.kind !== "rest" && request.kind !== "graphql") throw new Error("仅支持 REST 和 GraphQL");
  if (request.importWarnings?.length) throw new Error("导入时有配置未转换，请先打开并检查该请求。");
  if (request.testScript?.trim()) {
    const problem = validatePostmanTests(request.testScript);
    if (problem) throw new Error("测试脚本需修改。" + problem);
  }
  // A stored request can have an intentionally cleared secret. Never turn that
  // placeholder into an unauthenticated call without the user noticing.
  const values = variables.filter((v) => !v.active || v.value.trim() || !(v.secret || sensitive(v.key)));
  const wire = prepareRequest(request, values, timeoutMs);
  const emptySecret = (key: string, value: string) => sensitive(key) && (!value.trim() || /^(Bearer|Basic)\s*$/i.test(value));
  const explicitAuth = request.headers.some((h) => h.active && expandVariables(h.key.trim(), values).toLowerCase() === "authorization");
  const missingBasic = request.authType === "basic" && !explicitAuth && (!expandVariables(request.username, values) || !expandVariables(request.password, values));
  const key = request.authType === "api-key" ? expandVariables(request.authKey.trim(), values).toLowerCase() : "";
  const missingHeader = wire.headers.some((h) => emptySecret(h.key, h.value) || (h.key.toLowerCase() === key && !h.value.trim()));
  const missingQuery = Array.from(new URL(wire.url).searchParams).some(([name, value]) => emptySecret(name, value));
  const missingForm = request.kind === "rest" && request.bodyType === "form" && wire.body && Array.from(new URLSearchParams(wire.body)).some(([name, value]) => emptySecret(name, value));
  const missingPrivate = (pairs: Pair[]) => pairs.some((p) => p.active && p.secret && p.key.trim() && !expandVariables(p.value, values).trim());
  if (missingBasic || missingHeader || missingQuery || missingForm || missingPrivate(request.headers) || missingPrivate(request.params) || (request.kind === "rest" && request.bodyType === "form" && wire.body !== null && missingPrivate(request.form))) {
    throw new Error("认证值为空，请改用环境变量并填写私密值。");
  }
  return wire;
}

// Preview only the origin and path. Avoid retaining expanded bodies or headers.
export function previewRequest(request: ApiRequest, variables: Pair[], override?: number): Preview {
  const timeoutMs = override ?? request.timeoutMs ?? 30000;
  const base = { request, method: request.kind === "graphql" ? "POST" : request.method, changesData: mayChange(request), timeoutMs };
  try {
    const wire = checkedRequest(request, variables, timeoutMs);
    const url = new URL(wire.url);
    const hasPrivateSegment = variables.some((p) => p.active && p.value && (p.secret || sensitive(p.key)) && (url.pathname.includes(p.value) || url.pathname.includes(encodeURIComponent(p.value))));
    return { ...base, [exactUrl]: wire.url, origin: url.origin, target: url.origin + (hasPrivateSegment ? "/…" : url.pathname) + (url.search ? "?…" : ""), issue: "" };
  } catch (e) {
    const issue = e instanceof Error ? e.message : "请求配置无效。";
    return { ...base, target: "", origin: "", issue };
  }
}

type RunOptions = {
  signal: AbortSignal;
  stopOnFailure: boolean;
  confirmed: boolean;
  update: (rows: RunResult[]) => void;
};

export async function runCollection(selected: Preview[], values: Pair[], options: RunOptions) {
  if (selected.some((item) => !item.issue && mayChange(item.request)) && !options.confirmed) throw new Error("请先确认发送可能变更数据的请求。");
  const urls = selected.map((item) => item[exactUrl]);
  const plan = clone(selected),
    variables = clone(values);
  const rows: RunResult[] = plan.map((item) => ({ name: item.request.name, method: item.method, state: "queued", tests: [] }));
  const publish = () => options.update(rows.slice());
  const { signal } = options;
  publish();
  let stopped = false;
  for (const [index, item] of plan.entries()) {
    const result = rows[index];
    if (signal.aborted || stopped || item.issue) {
      rows[index] = { ...result, state: "skipped", reason: signal.aborted ? "cancelled" : stopped ? "stopped" : "invalid" };
      continue;
    }
    let wire: PreparedRequest;
    try {
      wire = checkedRequest(item.request, variables, item.timeoutMs);
      const url = urls[index];
      if (!url || wire.method !== item.method || new URL(wire.url).origin !== item.origin) throw new Error("目标变化");
      wire.url = url;
    } catch {
      rows[index] = { ...result, state: "skipped", reason: "invalid" };
      stopped = options.stopOnFailure;
      continue;
    }
    rows[index] = { ...result, state: "running" };
    publish();
    const start = performance.now();
    try {
      const response = await sendRequest(wire, signal);
      if (signal.aborted) throw new Error("已取消");
      const metadata = { ...result, status: response.status, durationMs: response.durationMs };
      try {
        const tests = evaluateTests(item.request, response, variables);
        const httpError = !tests.length && response.status >= 400;
        const reason = !tests.length && response.truncated ? "truncated" : httpError ? "http" : undefined;
        const failed = !!reason || tests.some((t) => !t.passed);
        rows[index] = { ...metadata, state: failed ? "failed" : tests.length ? "passed" : "untested", tests, reason };
      } catch {
        rows[index] = { ...metadata, state: "failed", reason: "evaluation" };
      }
    } catch (e) {
      const timedOut = /超时|timed?\s*out/i.test(String(e));
      rows[index] = { ...result, state: signal.aborted ? "cancelled" : "failed", reason: signal.aborted ? "cancelled" : timedOut ? "timeout" : "network", durationMs: Math.round(performance.now() - start) };
    }
    stopped = options.stopOnFailure && rows[index].state === "failed";
    publish();
  }
  publish();
  return rows;
}

export function summarize(rows: RunResult[]) {
  const counts = { passed: 0, failed: 0, untested: 0, skipped: 0, cancelled: 0, queued: 0, running: 0, tests: 0, testsPassed: 0 };
  for (const row of rows) {
    counts[row.state]++;
    counts.tests += row.tests.length;
    counts.testsPassed += row.tests.filter((t) => t.passed).length;
  }
  return counts;
}

// Assertion names, error messages and request names are arbitrary user input.
// Refer to them by their visible sequence numbers in the shareable report.
export function exportRunReport(rows: RunResult[], startedAt: string) {
  return JSON.stringify(
    {
      startedAt,
      counts: summarize(rows),
      results: rows.map(({ method, state, status, reason, durationMs, tests }, i) => ({
        index: i + 1,
        method,
        state,
        status,
        reason,
        durationMs,
        tests: tests.map(({ passed }, n) => ({ index: n + 1, passed })),
      })),
    },
    null,
    2,
  );
}
