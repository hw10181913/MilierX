import { describe, expect, it } from "vitest";
import { createAssertion, evaluateTests, configuredTests } from "../assertions";
import { createRequest, type ApiAssertion, type ApiResponse } from "../model";
import { encodeLibrary, loadLibrary } from "../library";
import { prepareRequest } from "../request";
import { addressText } from "../address";

const env = [
  { key: "base", value: "https://example.invalid", active: true },
  { key: "color", value: "green", active: true },
  { key: "count", value: "2", active: true },
];
const response: ApiResponse = {
  status: 200,
  statusText: "OK",
  durationMs: 123,
  size: 78,
  binary: false,
  truncated: false,
  body: JSON.stringify({ items: [{ id: 17, color: "green" }, null], note: false }),
  headers: [
    { key: "content-TYPE", value: "application/json; charset=utf-8" },
    { key: "X-Flag", value: "alpha" },
    { key: "X-Flag", value: "beta" },
  ],
};
const rule = (target: ApiAssertion["target"], values: Partial<ApiAssertion> = {}) => ({ ...createAssertion(target), ...values });
const run = (assertions: ApiAssertion[], overrides: Partial<ApiResponse> = {}, testScript = "") => evaluateTests({ ...createRequest(), assertions, testScript }, { ...response, ...overrides }, env);

describe("response assertions", () => {
  it("returns ordered results including repeats, ignoring disabled rules", () => {
    const rows = [rule("status"), rule("status", { expected: "418" }), rule("time"), rule("size"), rule("header"), rule("header", { path: "x-FLAG", operator: "eq", expected: "alpha, beta" }), rule("body", { expected: "green" }), rule("validJson"), rule("status", { active: false })];
    const results = run(rows);
    expect(results.map((r) => r.passed)).toEqual([true, false, true, true, true, true, true, true]);
    expect(results[1].message).toMatch(/418.*200/);
    expect(run([])).toEqual([]);
    expect(configuredTests({ ...createRequest(), assertions: [rule("status", { active: false })] })).toBe(false);
  });
  it("checks paths, arrays, null, missing keys and environment expansion with a script", () => {
    const results = run(
      [
        rule("json", { path: "$.items[0].id", operator: "gt", expected: "16" }),
        rule("json", { path: "items[0].color", operator: "eq", expected: "{{color}}" }),
        rule("json", { path: "items[1]", operator: "type", expected: "null" }),
        rule("json", { path: "items.length", operator: "eq", expected: "<<count>>" }),
        rule("json", { path: "note", operator: "exists" }),
        rule("json", { path: "no", operator: "missing" }),
        rule("json", { path: "$", operator: "type", expected: "object" }),
      ],
      {},
      'pm.test("项目颜色", () => pm.expect(pm.response.json().items[0].color).to.eql(pm.environment.get("color")));',
    );
    expect(results).toHaveLength(8);
    expect(results.every((t) => t.passed)).toBe(true);
    expect(results.at(-1)?.name).toBe("项目颜色");
    expect(JSON.stringify(results)).not.toContain("green");
    expect(run([rule("json", { path: "$[0].id" })], { body: '[{"id":1}]' })[0].passed).toBe(true);
  });
  it("never infers success from a truncated preview, binary text or invalid JSON", () => {
    const rows = [rule("status"), rule("validJson"), rule("body", { operator: "notContains", expected: "unseen" }), rule("json", { path: "items" }), rule("size")];
    expect(run(rows, { truncated: true }).map((t) => t.passed)).toEqual([true, false, false, false, false]);
    expect(run(rows, { binary: true }).map((t) => t.passed)).toEqual([true, false, false, false, true]);
    expect(run([rule("json", { path: "unknown", operator: "missing" }), rule("validJson")], { body: "invalid" }).every((t) => !t.passed)).toBe(true);
  });
  it("rejects invalid conditions, cyclic variables and unsupported scripts without false passes", () => {
    const results = run(
      [
        rule("json", { path: "__proto__.foo", operator: "missing" }),
        rule("json", { path: "items[*].id" }),
        rule("json", { path: "items[1]", operator: "lt", expected: "5" }),
        rule("json", { path: "items", operator: "neq", expected: "anything" }),
        rule("status", { expected: "{{unset}}" }),
        rule("header", { path: "missing", operator: "neq", expected: "v" }),
        rule("body"),
      ],
      {},
      'pm.test("not supported", () => pm.sendRequest("https://example.invalid"))',
    );
    expect(results).toHaveLength(8);
    expect(results.every((r) => !r.passed)).toBe(true);
    expect(run([rule("status", { operator: "contains" })])[0].passed).toBe(false);
    expect(run([rule("json", { path: "id", operator: "eq", expected: "9007199254740992" })], { body: '{"id":9007199254740993}' })[0].passed).toBe(false);
    expect(() =>
      prepareRequest(
        { ...createRequest(), url: "{{a}}" },
        [
          { key: "a", value: "<<b>>", active: true },
          { key: "b", value: "{{a}}", active: true },
        ],
        500,
      ),
    ).toThrow(/循环/);
  });
  it("reopens earlier requests and persists tests, dual placeholders and per-request timeout", () => {
    const old = { ...createRequest(), name: "previous", url: "{{base}}/list", params: [{ key: "q", active: true, value: "{{color}}" }] };
    const lib = loadLibrary(JSON.stringify({ requests: [old], environments: [] }));
    expect(lib.requests[0]).toEqual(old);
    const req = { ...old, authType: "bearer" as const, authValue: "{{token}}", testScript: 'pm.test("OK",()=>pm.response.to.have.status(200));', timeoutMs: 5040, assertions: [rule("validJson")] };
    const saved = loadLibrary(encodeLibrary({ ...lib, requests: [req] })).requests[0];
    expect(saved).toEqual(req);
    expect(addressText(saved)).toBe("{{base}}/list?q={{color}}");
    expect(prepareRequest(saved, [...env, { key: "token", value: "sample", active: true }], saved.timeoutMs!)).toMatchObject({ url: "https://example.invalid/list?q=green", timeoutMs: 5040 });
    for (const change of [{ timeoutMs: 0 }, { assertions: Array(51).fill(rule("status")) }, { testScript: [] }, { importWarnings: "invalid" }]) {
      expect(() => loadLibrary(JSON.stringify({ ...lib, requests: [{ ...req, ...change }] }))).toThrow();
    }
    expect(() => prepareRequest({ ...old, importWarnings: ["缺少正文"] }, env, 1000)).toThrow(/检查/);
  });
});
