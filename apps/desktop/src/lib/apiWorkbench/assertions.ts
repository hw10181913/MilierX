import { assertionTargets, assertionOperators, validAssertions, type ApiAssertion, type ApiRequest, type ApiResponse, type Pair, type TestResult } from "./model";
import { expandVariables } from "./request";
import { runPostmanTests } from "./postmanScript";

export type Target = ApiAssertion["target"];
export const jsonTypes = { string: "字符串", number: "数字", boolean: "布尔值", array: "数组", object: "对象", null: "null" } as const;
const defaults: Record<Target, [ApiAssertion["operator"], string, string]> = {
  status: ["eq", "", "200"],
  time: ["lt", "", "1000"],
  size: ["gt", "", "0"],
  header: ["contains", "Content-Type", "application/json"],
  body: ["contains", "", ""],
  json: ["exists", "data", ""],
  validJson: ["valid", "", ""],
};

export function createAssertion(target: Target = "status"): ApiAssertion {
  const [operator, path, expected] = defaults[target];
  return { target, operator, path, expected, active: true };
}
export function configuredTests(req: ApiRequest) {
  return !!req.assertions?.some((row) => row.active) || !!req.testScript?.trim();
}

export function testDefinition(req: ApiRequest) {
  return JSON.stringify([req.assertions ?? [], req.testScript ?? ""]);
}
export const needsExpected = (op: ApiAssertion["operator"]) => !["exists", "missing", "valid"].includes(op);

// Explicit own properties only. No evaluation, wildcard expansion, or inherited access.
function readPath(data: unknown, raw: string) {
  const path = raw.trim();
  if (path === "$") return data;
  if (!path || path.length > 512) throw new Error("请填写 JSON 路径，例如 data.items[0].id。");
  const rest = path.startsWith("$.") ? path.slice(2) : path.startsWith("$[") ? path.slice(1) : path;
  if (!/^(?:[^\s.[\]]+|\[\d+\])(?:\.[^\s.[\]]+|\[\d+\])*$/.test(rest)) throw new Error("路径只支持字段名、点号和数组下标。");
  const fields = rest
    .replace(/\[(\d+)\]/g, ".$1")
    .replace(/^\./, "")
    .split(".");
  let value: unknown = data;
  for (const field of fields) {
    if (["constructor", "__proto__", "prototype"].includes(field)) throw new Error("不能读取此字段。");
    if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, field)) return undefined;
    value = (value as Record<string, unknown>)[field];
  }
  return value;
}

function numeric(value: unknown) {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) throw new Error("请使用数字进行比较。");
  const n = Number(value);
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) throw new Error("数字无效或超过可精确比较的范围。");
  return n;
}
function compare(actual: unknown, op: ApiAssertion["operator"], expected: string) {
  if (op === "exists") return actual !== undefined;
  if (op === "missing") return actual === undefined;
  if (actual === undefined) throw new Error("没有找到指定字段或响应头。");
  if (op === "type") return (actual === null ? "null" : Array.isArray(actual) ? "array" : typeof actual) === expected;
  if (op === "eq" || op === "neq") {
    if (typeof actual === "object" && actual !== null) throw new Error("请指定具体字段，或选择类型判断。");
    const equal = typeof actual === "number" ? numeric(actual) === numeric(expected) : String(actual) === expected;
    return op === "eq" ? equal : !equal;
  }
  if (op === "contains" || op === "notContains") {
    if (!expected) throw new Error("请填写需要查找的内容。");
    if (typeof actual !== "string") throw new Error("包含判断只适用于文本。");
    return actual.includes(expected) === (op === "contains");
  }
  const a = numeric(actual),
    b = numeric(expected);
  if (op === "lt") return a < b;
  if (op === "lte") return a <= b;
  if (op === "gt") return a > b;
  if (op === "gte") return a >= b;
  throw new Error("比较方式无效。");
}

function evaluateRows(rows: ApiAssertion[], response: ApiResponse, variables: Pair[]): TestResult[] {
  let valid: boolean | undefined;
  let json: unknown;
  function decoded() {
    if (valid === undefined) {
      try {
        json = JSON.parse(response.body);
        valid = true;
      } catch {
        valid = false;
      }
    }
    if (!valid) throw new Error("响应不是有效的 JSON。");
    return json;
  }
  return rows
    .filter((a) => a.active)
    .map((a) => {
      const label = assertionTargets[a.target];
      const path = a.path.trim();
      const name = label + (["header", "json"].includes(a.target) && path ? " · " + path.slice(0, 100) : "");
      try {
        if (["json", "validJson", "body", "size"].includes(a.target) && response.truncated) throw new Error("响应已截断，无法校验完整内容。");
        if (["json", "validJson", "body"].includes(a.target) && response.binary) throw new Error("二进制响应无法校验文本或 JSON。");
        if (a.target === "validJson") {
          decoded();
          return { name, passed: true, message: "格式正确" };
        }
        let actual: unknown;
        switch (a.target) {
          case "status":
            actual = response.status;
            break;
          case "time":
            actual = response.durationMs;
            break;
          case "size":
            actual = response.size;
            break;
          case "body":
            actual = response.body;
            break;
          case "json":
            actual = readPath(decoded(), path);
            break;
          case "header": {
            if (!path) throw new Error("请填写响应头名称。");
            const matching = response.headers.filter((h) => h.key.toLowerCase() === path.toLowerCase());
            actual = matching.length ? matching.map((h) => h.value).join(", ") : undefined;
            break;
          }
        }
        const expected = needsExpected(a.operator) ? expandVariables(a.expected, variables) : "";
        const passed = compare(actual, a.operator, expected);
        const metric = ["status", "time", "size"].includes(a.target);
        const detail = metric ? "期望" + assertionOperators[a.operator] + " " + a.expected.slice(0, 40) + "，实际 " + actual : assertionOperators[a.operator] + (a.operator === "type" ? " " + (jsonTypes[expected as keyof typeof jsonTypes] ?? "") : "");
        return { name, passed, message: metric ? detail : detail + " · " + (passed ? "符合预期" : "不符合预期") };
      } catch (e) {
        return { name, passed: false, message: e instanceof Error ? e.message : "校验失败" };
      }
    });
}

export function evaluateTests(request: ApiRequest, response: ApiResponse, variables: Pair[]): TestResult[] {
  const rows = request.assertions ?? [];
  const results: TestResult[] = validAssertions(rows) ? evaluateRows(rows, response, variables) : [{ name: "断言配置", passed: false, message: "断言配置无效，请检查条件和数量。" }];
  if (request.testScript?.trim()) {
    try {
      const scriptResults = runPostmanTests(request.testScript, response, variables);
      if (scriptResults.length) results.push(...scriptResults);
      else results.push({ name: "Postman 测试", passed: false, message: "没有找到可执行的测试。" });
    } catch {
      results.push({ name: "Postman 测试", passed: false, message: "无法处理测试表达式，请检查语法。" });
    }
  }
  return results;
}
