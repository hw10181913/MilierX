import { parse, type Expression, type Node, type SpreadElement, type Super, type VariableDeclaration } from "acorn";
import { bodyLimit, maxTestScriptLength, type ApiResponse, type Pair, type TestResult } from "./model";

// Compile a closed set of Postman expressions into read-only checks. Nothing from
// the source is executed as JavaScript, including the body of a pm.test callback.
class TestError extends Error {}
const message = (error: unknown) => (error instanceof TestError ? error.message : "测试表达式无效或超出处理上限。");
function invalid(node: Node, reason = "不支持此写法，请使用 pm.test 和受支持的断言。"): never {
  throw new TestError("第 " + (node.loc?.start.line ?? 1) + " 行，" + reason);
}

type Input = Expression | SpreadElement | Super;
type Run = {
  response: ApiResponse;
  variables: Map<string, string>;
  locals: Map<string, unknown>;
  json: () => unknown;
  text: () => string;
  header: (key: string) => string | undefined;
  spend: (units?: number) => void;
};
type ReadValue = (run: Run) => unknown;
type Step = (run: Run) => void;
type Test = { name: string; steps: Step[] };

function context(response: ApiResponse, variables: Pair[]): Run {
  let remaining = 60000,
    parsed: unknown;
  let malformed = false;
  const text = () => {
    if (response.truncated || response.binary || response.body.length > bodyLimit) throw new TestError("响应为二进制或已截断，无法判断完整正文。");
    return response.body;
  };
  return {
    response,
    locals: new Map(),
    variables: new Map(variables.filter((p) => p.active).map((p) => [p.key.trim(), p.value])),
    text,
    json() {
      if (parsed !== undefined) return parsed;
      const body = text();
      if (!malformed) {
        try {
          parsed = JSON.parse(body);
          return parsed;
        } catch {
          malformed = true;
        }
      }
      throw new TestError("响应正文不是有效的 JSON。");
    },
    header(key) {
      const name = key.toLowerCase();
      return response.headers.find((h) => h.key.toLowerCase() === name)?.value;
    },
    spend(units = 1) {
      remaining -= units;
      if (remaining < 0) throw new TestError("测试计算量超限，请缩小断言范围。");
    },
  };
}

function preciseNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
}
const blocked = new Set(["constructor", "__proto__", "prototype", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);
function field(node: Node, key: unknown) {
  if (typeof key !== "string" || blocked.has(key)) invalid(node, "字段名无效或受限。");
  return key;
}
function memberName(node: Node, key: Expression | { type: "PrivateIdentifier" }, computed: boolean) {
  if (!computed && key.type === "Identifier") return field(node, key.name);
  if (key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number")) return field(node, String(key.value));
  return invalid(node, "仅支持固定字段名和数字下标。");
}
const own = (data: unknown, key: string) => data !== null && data !== undefined && Object.prototype.hasOwnProperty.call(data, key);
const lookup = (data: unknown, key: string) => (own(data, key) ? (data as Record<string, unknown>)[key] : undefined);

function stringArg(node: Node, arg?: Input): string {
  if (arg?.type === "Literal" && typeof arg.value === "string") return arg.value;
  if (arg?.type === "TemplateLiteral" && !arg.expressions.length) return arg.quasis[0].value.cooked ?? "";
  return invalid(node, "此处需要固定的字符串。");
}

// Only literal dot notation on pm participates in built-in method lookup.
function pathOf(node: Input): string {
  const parts: string[] = [];
  while (node.type === "MemberExpression" && !node.optional && !node.computed && node.property.type === "Identifier") {
    if (parts.length > 5) return "";
    parts.unshift(node.property.name);
    node = node.object;
  }
  return node.type === "Identifier" && node.name === "pm" ? ["pm", ...parts].join(".") : "";
}
function value(node: Input, scope: Set<string>, depth = 0): ReadValue {
  if (depth > 32) invalid(node, "表达式嵌套过深。");
  const nested = (expr: Input) => value(expr, scope, depth + 1);
  if (node.type === "Identifier") {
    if (node.name === "undefined") return () => undefined;
    if (!scope.has(node.name)) invalid(node, "仅可读取已声明的局部变量。");
    return (run) => run.locals.get(node.name);
  }
  if (node.type === "Literal") {
    const v = node.value;
    if (typeof v === "number" && !preciseNumber(v)) invalid(node, "数值超出精确范围，请使用字符串。");
    if (v === null || typeof v === "boolean" || typeof v === "string" || typeof v === "number") return () => v;
  }
  if (node.type === "TemplateLiteral") {
    const text = stringArg(node, node);
    return () => text;
  }
  if (node.type === "UnaryExpression" && node.operator === "-" && node.argument.type === "Literal" && typeof node.argument.value === "number") {
    const read = nested(node.argument);
    return (run) => -Number(read(run));
  }
  if (node.type === "ArrayExpression") {
    const elements = node.elements.map((e) => (e ? nested(e) : invalid(node)));
    return (run) => elements.map((read) => read(run));
  }
  if (node.type === "ObjectExpression") {
    const entries = node.properties.map((p) => {
      if (p.type !== "Property" || p.kind !== "init" || p.method || p.computed) invalid(p);
      return [memberName(p, p.key, false), nested(p.value)] as const;
    });
    return (run) => Object.fromEntries(entries.map(([key, read]) => [key, read(run)]));
  }
  if (node.type === "MemberExpression" && !node.optional) {
    switch (pathOf(node)) {
      case "pm.response.code":
        return (run) => run.response.status;
      case "pm.response.status":
        return (run) => run.response.statusText;
      case "pm.response.responseTime":
        return (run) => run.response.durationMs;
      case "pm.response.responseSize":
        return (run) => {
          if (run.response.truncated) invalid(node, "响应已截断，无法判断完整大小。");
          return run.response.size;
        };
    }
    const key = memberName(node, node.property, node.computed);
    const parent = nested(node.object);
    return (run) => {
      const data = parent(run);
      if (data === null || data === undefined) invalid(node, "父字段不存在，无法继续读取。");
      return lookup(data, key);
    };
  }
  if (node.type === "CallExpression" && !node.optional) {
    const method = pathOf(node.callee);
    if (!node.arguments.length) {
      if (method === "pm.response.json") return (run) => run.json();
      if (method === "pm.response.text") return (run) => run.text();
    }
    if (node.arguments.length === 1) {
      const key = stringArg(node, node.arguments[0]);
      if (method === "pm.response.headers.get") return (run) => run.header(key);
      if (method === "pm.response.headers.has") return (run) => run.header(key) !== undefined;
      if (method === "pm.environment.get" || method === "pm.variables.get") return (run) => run.variables.get(key);
    }
  }
  return invalid(node);
}

function same(run: Run, a: unknown, b: unknown, deep = false, depth = 0): boolean {
  run.spend(typeof a === "string" ? 1 + Math.floor(a.length / 512) : 1);
  if ((typeof a === "number" && !preciseNumber(a)) || (typeof b === "number" && !preciseNumber(b))) throw new TestError("数值超出精确范围。");
  if (a === b) return true;
  if (!deep || !a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  if (depth > 48) throw new TestError("比较的对象嵌套过深。");
  for (const key in a) if (own(a, key) && (!own(b, key) || !same(run, lookup(a, key), lookup(b, key), true, depth + 1))) return false;
  for (const key in b) if (own(b, key) && !own(a, key)) return false;
  return true;
}

type Predicate = (run: Run, actual: unknown, expected: unknown[]) => boolean;
function contains(run: Run, actual: unknown, [expected]: unknown[], deep: boolean) {
  if (typeof actual === "string" && typeof expected === "string") {
    run.spend(1 + Math.floor(actual.length / 512));
    return actual.includes(expected);
  }
  if (Array.isArray(actual)) return actual.some((entry) => same(run, entry, expected, deep));
  if (actual && typeof actual === "object" && expected && typeof expected === "object") {
    for (const key in expected) if (own(expected, key) && (!own(actual, key) || !same(run, lookup(actual, key), lookup(expected, key), deep))) return false;
    return true;
  }
  throw new TestError("包含断言需要字符串、数组或对象。");
}

type Link = { key: string; args: Input[] | null; node: Node };
function chain(expr: Expression): Link[] {
  let node: Input = expr;
  const links: Link[] = [];
  while (node.type !== "Identifier") {
    if (links.length > 32) invalid(node, "断言链过长。");
    const args: Input[] | null = node.type === "CallExpression" && !node.optional ? node.arguments : null;
    if (args && node.type === "CallExpression") node = node.callee;
    if (node.type !== "MemberExpression" || node.optional || node.computed || node.property.type !== "Identifier") invalid(node);
    links.unshift({ key: node.property.name, args, node });
    node = node.object;
  }
  if (node.name !== "pm" || links.length < 2) invalid(node);
  return links;
}

const connectors = new Set(["to", "be", "is", "that", "which", "has", "have", "with", "at", "of", "same", "but", "does", "and"]);
function assertion(expr: Expression, scope: Set<string>): Step {
  const [root, ...links] = chain(expr);
  const response = root.key === "response" && root.args === null;
  let target: ReadValue = () => undefined;
  if (!response) {
    if (root.key !== "expect" || !root.args || ![1, 2].includes(root.args.length)) invalid(expr);
    if (root.args.length === 2) stringArg(expr, root.args[1]);
    target = value(root.args[0], scope);
  }
  const checks: ((run: Run, actual: unknown) => unknown)[] = [];
  let deep = false,
    not = false,
    complete = false;
  for (const { key, args, node } of links) {
    complete = false;
    if (!args) {
      if (connectors.has(key)) continue;
      if (key === "deep") {
        deep = true;
        continue;
      }
      if (key === "not") {
        not = !not;
        continue;
      }
    }
    const negate = not,
      compareDeep = deep;
    const count = args?.length ?? -1;
    const isResponse = response && checks.length === 0;
    const reads = args?.map((arg) => value(arg, scope)) ?? [];
    let property: string | undefined;
    let pred: Predicate | undefined;
    if (isResponse) {
      if (key === "status" && count === 1)
        pred = (r, _, [status]) => {
          if (typeof status === "number") return r.response.status === status;
          if (typeof status === "string") return status.toLowerCase() === r.response.statusText.toLowerCase();
          return invalid(node, "请使用状态码或状态描述。");
        };
      if (key === "ok" && !args) pred = (r) => r.response.status === 200 && (!r.response.statusText || r.response.statusText.toUpperCase() === "OK");
      if (key === "success" && !args) pred = (r) => r.response.status >= 200 && r.response.status < 300;
      if (key === "error" && !args) pred = (r) => r.response.status >= 400 && r.response.status < 600;
      if (key === "header" && args && (count === 1 || count === 2)) {
        const header = stringArg(node, args[0]);
        pred = (r, _, values) => {
          const v = r.header(header);
          return v !== undefined && (count === 1 || v === values[1]);
        };
      }
      if (key === "body" && count === 1) pred = (r, _, [text]) => same(r, r.text(), text);
      if (key === "withBody" && !args) pred = (r) => r.text().length > 0;
      if ((key === "json" && !args) || (key === "jsonBody" && args && count <= 2)) {
        const path =
          count > 0
            ? stringArg(node, args?.[0])
                .replace(/\[(\d+)\]/g, ".$1")
                .replace(/^\./, "")
                .split(".")
                .map((k) => field(node, k))
            : [];
        pred = (r, _, values) => {
          let data = r.json();
          for (const k of path) {
            if (!own(data, k)) return false;
            data = lookup(data, k);
          }
          return count !== 2 || same(r, data, values[1], true);
        };
      }
    } else if (!args) {
      switch (key) {
        case "true":
          pred = (_, a) => a === true;
          break;
        case "false":
          pred = (_, a) => a === false;
          break;
        case "ok":
          pred = (_, a) => !!a;
          break;
        case "null":
          pred = (_, a) => a === null;
          break;
        case "undefined":
          pred = (_, a) => a === undefined;
          break;
        case "exist":
        case "exists":
          pred = (_, a) => a != null;
          break;
        case "empty":
          pred = (_, a) => {
            if (typeof a === "string" || Array.isArray(a)) return a.length === 0;
            if (a && typeof a === "object") {
              for (const k in a) if (own(a, k)) return false;
              return true;
            }
            return invalid(node, "empty 断言需要字符串、数组或对象。");
          };
          break;
      }
    } else if (key === "property" && [1, 2].includes(count)) {
      const name = field(node, stringArg(node, args[0]));
      property = name;
      pred = (r, a, v) => own(a, name) && (count === 1 || same(r, lookup(a, name), v[1], compareDeep));
    } else if (key === "within" && count === 2) {
      pred = (_, actual, [lower, upper]) => {
        if (!preciseNumber(actual) || !preciseNumber(lower) || !preciseNumber(upper)) invalid(node, "范围比较需要可精确表示的数值。");
        return actual >= lower && actual <= upper;
      };
    } else if (count === 1) {
      switch (key) {
        case "eql":
        case "eqls":
        case "eq":
        case "equal":
        case "equals":
          pred = (r, a, [b]) => same(r, a, b, compareDeep || key.startsWith("eql"));
          break;
        case "include":
        case "includes":
        case "contain":
        case "contains":
          pred = (r, a, v) => contains(r, a, v, compareDeep);
          break;
        case "oneOf":
          pred = (r, a, [b]) => {
            if (!Array.isArray(b)) invalid(node, "oneOf 需要数组。");
            return b.some((item) => same(r, a, item, compareDeep));
          };
          break;
        case "an":
        case "a": {
          const type = stringArg(node, args[0]).toLowerCase();
          if (!["number", "string", "array", "object", "boolean", "null", "undefined"].includes(type)) invalid(node, "不支持该类型。");
          pred = (_, a) => type === (a === null ? "null" : Array.isArray(a) ? "array" : typeof a);
          break;
        }
        case "length":
        case "lengthOf":
          pred = (_, a, [b]) => (typeof a === "string" || Array.isArray(a)) && a.length === b;
          break;
        case "below":
        case "above":
        case "lt":
        case "gt":
        case "greaterThan":
        case "lessThan":
        case "least":
        case "most":
        case "lte":
        case "gte":
          pred = (_, a, [b]) => {
            if (!preciseNumber(a) || !preciseNumber(b)) invalid(node, "比较大小需要可精确表示的数值。");
            if (["above", "gt", "greaterThan"].includes(key)) return a > b;
            if (["below", "lt", "lessThan"].includes(key)) return a < b;
            return key === "least" || key === "gte" ? a >= b : a <= b;
          };
          break;
      }
    }
    if (compareDeep && !["eql", "eqls", "eq", "equal", "equals", "include", "includes", "contain", "contains", "property", "oneOf"].includes(key)) invalid(node, "此断言不支持 deep。");
    if (!pred || (isResponse && links[links.length - 1].node !== node)) invalid(node, "不支持该断言或参数数量有误。");
    const compare = pred;
    checks.push((run, actual) => {
      if (
        compare(
          run,
          actual,
          reads.map((read) => read(run)),
        ) === negate
      ) {
        if (isResponse && (key === "status" || key === "ok" || key === "success" || key === "error")) invalid(node, "状态断言未通过，实际状态码 " + run.response.status + "。");
        invalid(node, (negate ? "not." : "") + key + " 断言未通过。");
      }
      return property === undefined ? actual : lookup(actual, property);
    });
    complete = true;
    not = deep = false;
  }
  if (!complete) invalid(expr, "断言未完成。");
  return (run) => {
    let actual = target(run);
    for (const check of checks) actual = check(run, actual);
  };
}

function declaration(node: VariableDeclaration, scope: Set<string>): Step {
  if (!["const", "let", "var"].includes(node.kind)) invalid(node);
  const assignments = node.declarations.map((d) => {
    if (d.id.type !== "Identifier" || !d.init) invalid(d);
    const name = d.id.name;
    if (scope.has(name) || name === "pm" || name === "undefined" || blocked.has(name)) invalid(d, "变量名重复或受限。");
    const read = value(d.init, scope);
    scope.add(name);
    return (run: Run) => run.locals.set(name, read(run));
  });
  return (run) => assignments.forEach((assign) => assign(run));
}

function compile(source: string): { init: Step[]; tests: Test[] } {
  if (source.length > maxTestScriptLength) throw new TestError("测试脚本不能超过 " + maxTestScriptLength + " 个字符。");
  let program,
    tokens = 0;
  try {
    program = parse(source, {
      ecmaVersion: 2022,
      sourceType: "script",
      locations: true,
      onToken() {
        if (++tokens > 6000) throw new TestError("测试脚本过于复杂。");
      },
    });
  } catch (error) {
    if (error instanceof TestError) throw error;
    const loc = (error as { loc?: { line: number; column: number } }).loc;
    throw new TestError(loc ? "第 " + loc.line + " 行第 " + (loc.column + 1) + " 列，测试语法有误。" : "测试脚本结构过于复杂。");
  }
  const init: Step[] = [],
    tests: Test[] = [];
  const scope = new Set<string>();
  for (const node of program.body) {
    if (node.type === "EmptyStatement") continue;
    if (node.type === "VariableDeclaration") {
      init.push(declaration(node, scope));
      continue;
    }
    if (node.type !== "ExpressionStatement" || node.expression.type !== "CallExpression" || node.expression.optional || pathOf(node.expression.callee) !== "pm.test" || node.expression.arguments.length !== 2) invalid(node);
    const [label, fn] = node.expression.arguments;
    const name = stringArg(node, label).trim();
    if (!name || name.length > 160) invalid(node, "测试名称需为 1 至 160 个字符。");
    if ((fn.type !== "FunctionExpression" && fn.type !== "ArrowFunctionExpression") || fn.params.length || fn.async || fn.generator || fn.id) invalid(fn, "请提供无参数的同步测试函数。");
    const locals = new Set(scope);
    const steps: Step[] = [];
    let hasAssertion = false;
    if (fn.body.type !== "BlockStatement") {
      steps.push(assertion(fn.body, locals));
      hasAssertion = true;
    } else {
      for (const s of fn.body.body) {
        if (s.type === "EmptyStatement") continue;
        if (s.type === "VariableDeclaration") steps.push(declaration(s, locals));
        else if (s.type === "ExpressionStatement") {
          steps.push(assertion(s.expression, locals));
          hasAssertion = true;
        } else invalid(s);
      }
    }
    if (!hasAssertion) invalid(fn, "测试必须至少包含一条断言。");
    if (tests.length >= 100) invalid(node, "最多支持 100 条测试。");
    tests.push({ name, steps });
  }
  if (!tests.length && source.trim()) throw new TestError("请使用 pm.test 定义至少一项测试。");
  return { init, tests };
}

export function inspectPostmanTests(source: string) {
  try {
    return { count: compile(source).tests.length, error: null };
  } catch (error) {
    return { count: 0, error: message(error) };
  }
}
export function validatePostmanTests(source: string): string | null {
  return inspectPostmanTests(source).error;
}

export function runPostmanTests(source: string, response: ApiResponse, variables: Pair[] = []): TestResult[] {
  try {
    const { init, tests } = compile(source);
    const run = context(response, variables);
    for (const step of init) step(run);
    return tests.map(({ name, steps }) => {
      try {
        const local = { ...run, locals: new Map(run.locals) };
        for (const step of steps) step(local);
        return { name, passed: true, message: "通过" };
      } catch (error) {
        return { name, passed: false, message: message(error) };
      }
    });
  } catch (error) {
    return [{ name: "Postman 测试脚本", passed: false, message: message(error) }];
  }
}
