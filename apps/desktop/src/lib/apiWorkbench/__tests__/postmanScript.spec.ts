import { describe, expect, it } from "vitest";
import { type ApiResponse } from "../model";
import { runPostmanTests, validatePostmanTests } from "../postmanScript";

const response: ApiResponse = {
  status: 200,
  statusText: "OK",
  durationMs: 18,
  size: 75,
  truncated: false,
  binary: false,
  headers: [
    { key: "Content-Type", value: "application/json" },
    { key: "X-Test", value: "private-header" },
  ],
  body: JSON.stringify({ ok: true, data: [{ id: 7, name: "MilierX" }], empty: [], n: null }),
};
const test = (expression: string) => 'pm.test("示例",()=>{' + expression + "});";

describe("read-only Postman tests", () => {
  it("accepts the standard status, timing and JSON snippets and keeps callback variables local", () => {
    const source = [
      "const jsonData = pm.response.json();",
      'pm.test("状态码为 200", function () { pm.response.to.have.status(200); });',
      'pm.test("快速响应", () => pm.expect(pm.response.responseTime).to.be.below(1000));',
      'pm.test("支持 JSON", () => { pm.response.to.be.json; pm.response.to.have.jsonBody("data[0].id",7); pm.expect(jsonData.ok).to.be.true; });',
      'pm.test("字段", () => { let item=jsonData.data[0]; pm.expect(item).to.have.property("id").that.is.a("number"); pm.expect(item["id"]).to.eql(7); });',
      'pm.test("变量", function () { var item=pm.environment.get("project"); pm.expect(jsonData.data[0].name).to.equal(item); });',
    ].join("\n");
    expect(validatePostmanTests(source)).toBeNull();
    const results = runPostmanTests(source, response, [{ key: "project", value: "MilierX", active: true }]);
    expect(results.map((r) => r.name)).toEqual(["状态码为 200", "快速响应", "支持 JSON", "字段", "变量"]);
    expect(results.every((r) => r.passed)).toBe(true);
  });

  it.each([
    "pm.expect(pm.response.code).to.be.within(200,299)",
    "pm.response.to.be.ok",
    "pm.response.to.be.success",
    "pm.response.to.not.be.error",
    'pm.response.to.have.status("OK")',
    'pm.response.to.have.header("content-type","application/json")',
    'pm.expect(pm.response.headers.get("CONTENT-TYPE")).to.include("application/json")',
    'pm.expect(pm.response.headers.has("content-type")).to.be.true',
    'pm.expect(pm.response.text()).to.not.include("404")',
    "pm.expect(pm.response.code).to.be.oneOf([200,201])",
    "pm.expect(pm.response.code).to.be.at.least(200).and.below(300)",
    'pm.expect(pm.response.status).to.equal("OK")',
    "pm.expect(pm.response.responseTime).to.be.above(-1)",
    "pm.expect(pm.response.responseTime).to.be.lessThan(180)",
    'pm.expect(pm.response.json().data[0]).to.deep.equal({name:"MilierX",id:7})',
    'pm.expect(pm.response.json().data).to.eql([{name:"MilierX",id:7}])',
    "pm.expect(pm.response.json().data[0]).to.include({id:7})",
    'pm.expect(pm.response.json().data).to.be.an("array").and.have.lengthOf(1)',
    'pm.expect(pm.response.json()).to.have.property("ok",true)',
    'pm.expect(pm.response.json()).to.not.have.property("absent")',
    "pm.expect(pm.response.json().n).to.be.null",
    "pm.expect(pm.response.json().empty).to.be.empty",
    "pm.expect(pm.response.json().missing).to.be.undefined",
    "pm.expect(pm.response.json().ok).to.exist",
  ])("checks %s", (expr) => {
    const source = test(expr);
    expect(validatePostmanTests(source)).toBeNull();
    expect(runPostmanTests(source, response)).toEqual([{ name: "示例", passed: true, message: "通过" }]);
  });

  it("distinguishes code 200 and any 2xx, attempts later tests, and masks failed values", () => {
    const source = [
      test("pm.response.to.be.ok"),
      test("pm.response.to.be.success"),
      test("pm.response.to.have.status(201); pm.expect(pm.response.code).to.eql(200)"),
      test('pm.expect(pm.response.headers.get("x-test")).to.eql("private-assertion")'),
      test('pm.expect(pm.environment.get("input")).to.eql("private-assertion")'),
      test('pm.expect(pm.response.text()).to.eql("private-assertion")'),
      test("pm.response.to.have.status(201)"),
    ].join("\n");
    const results = runPostmanTests(source, { ...response, status: 201, statusText: "Created", body: "private-response" }, [{ key: "input", value: "private-value", active: true }]);
    expect(results.map((r) => r.passed)).toEqual([false, true, false, false, false, false, true]);
    expect(results[0].message).toContain("201");
    expect(JSON.stringify(results)).not.toMatch(/private-/);
  });

  it("requires exact equality for primitive types, deep object shapes and array order", () => {
    const results = runPostmanTests(
      [
        test('pm.expect(1).to.equal("1")'),
        test("pm.expect({a:1}).to.deep.equal({a:1,b:2})"),
        test("pm.expect([1,2]).to.deep.equal([2,1])"),
        test("pm.expect([1,2]).to.deep.equal({0:1,1:2})"),
        test("pm.expect({a:1}).to.equal({a:1})"),
        test("pm.expect(0).to.be.false"),
        test('pm.expect(pm.variables.get("off")).to.be.undefined'),
      ].join("\n"),
      response,
      [{ key: "off", value: "unused", active: false }],
    );
    expect(results.map((r) => r.passed)).toEqual([false, false, false, false, false, false, true]);
  });

  it.each([{ binary: true }, { truncated: true }])("rejects assertions about incomplete bodies even when negated (%j)", (flags) => {
    const results = runPostmanTests([test('pm.expect(pm.response.text()).to.not.include("missing")'), test("pm.expect(pm.response.json().ok).to.be.true"), test("pm.response.to.have.jsonBody()"), test("pm.response.to.have.status(200)")].join("\n"), { ...response, ...flags });
    expect(results.map((r) => r.passed)).toEqual([false, false, false, true]);
    expect(results[0].message).toMatch(/二进制|截断/);
  });

  it("does not expose invalid response contents or report a false JSON success", () => {
    const results = runPostmanTests(test("pm.response.to.be.json"), { ...response, body: "private-bad-json" });
    expect(results[0].passed).toBe(false);
    expect(results[0].message).toContain("JSON");
    expect(results[0].message).not.toContain("private-bad-json");
  });

  it.each([
    "pm.test(",
    test(""),
    test("const data=1"),
    test("pm.expect(true).to"),
    test("pm.expect(1).to.unknown(1)"),
    test("pm.response.to.have.status(200, 201)"),
    test("pm.response.to.be.ok()"),
    test("pm.expect(pm.response.json().constructor).to.exist"),
    test('pm.expect(pm.response.json()["__proto__"]).to.exist'),
    test('pm.expect(pm.response.json()).to.have.property("prototype")'),
    test('pm.expect(pm.response.json()[pm.variables.get("key")]).to.exist'),
    test("pm.expect(data).to.exist"),
    test("pm.expect(pm.response.body).to.exist"),
    test("pm.expect(pm.response.json()).to.be.an('invalid-type')"),
    test("pm.expect(1).to.eql(999999999999999999999)"),
    test("pm.expect(pm.response.text()).to.match(/a/)"),
    test('pm.environment.set("x","y")'),
    test("pm.sendRequest()"),
    test("while(true){}"),
    test("if(true) pm.response.to.be.ok"),
    test("const local=()=>42; pm.expect(local()).to.eq(42)"),
    'pm.test("x",async function(){pm.response.to.be.ok})',
    "pm.test('x', () => pm.response.to.be.ok); unknown()",
    "pm.test(pm.response.text(), () => pm.response.to.be.ok)",
  ])("fails closed on unrecognized syntax: %s", (source) => {
    expect(validatePostmanTests(source)).toBeTruthy();
    const results = runPostmanTests(source, response);
    expect(results).toHaveLength(1);
    expect(results[0].passed).toBe(false);
  });

  it("refuses comparisons against imprecise values or truncated sizes instead of passing on negation", () => {
    const number = runPostmanTests(test("pm.expect(pm.response.json().id).to.not.equal(1)"), { ...response, body: '{"id":9007199254740993}' });
    expect(number[0].passed).toBe(false);
    const size = runPostmanTests(test("pm.expect(pm.response.responseSize).to.equal(75)"), { ...response, truncated: true });
    expect(size[0].passed).toBe(false);
    const invalid = runPostmanTests(test("pm.response.to.not.have.status(false)"), response);
    expect(invalid[0].passed).toBe(false);
  });

  it("limits comparison work for extremely large collections", () => {
    const results = runPostmanTests(test("pm.expect(pm.response.json()).to.contain(2)"), { ...response, body: JSON.stringify(Array(61000).fill(1)) });
    expect(results[0].passed).toBe(false);
    expect(results[0].message).toContain("计算量");
  });
  it("bounds source, tests and recursive input and accepts absent scripts", () => {
    expect(validatePostmanTests("")).toBeNull();
    expect(runPostmanTests(" ", response)).toEqual([]);
    expect(validatePostmanTests(" ".repeat(32769))).toMatch(/32768/);
    expect(validatePostmanTests(test("pm.response.to.be.ok").repeat(101))).toMatch(/100/);
    expect(validatePostmanTests("(".repeat(12000) + ")".repeat(12000))).toBeTruthy();
    expect(validatePostmanTests(";\n".repeat(6100))).toBeTruthy();
    expect(validatePostmanTests(test("pm.expect(pm.response.json()" + ".item".repeat(90) + ").to.exist"))).toMatch(/嵌套/);
  });
});
