import { describe, expect, it } from "vitest";
import { addressText } from "../address";
import { encodeLibrary } from "../library";
import { createRequest, type ApiRequest } from "../model";
import { exportPostmanCollection, exportPostmanEnvironment, importPostmanCollection, importPostmanEnvironment, isPostmanCollection, isPostmanEnvironment } from "../postmanFiles";
import { runPostmanTests, validatePostmanTests } from "../postmanScript";

const schema = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
const collection = (item: unknown[], extra = {}) => JSON.stringify({ info: { name: "示例", schema }, item, ...extra });
const endpoint = "{{base}}/books";
const pair = (key: string, value: string, active = true) => ({ key, value, active });
const event = (exec: string | string[], listen = "test") => ({ listen, script: { type: "text/javascript", exec } });
const check = 'pm.test("正常", () => pm.response.to.have.status(200));';
const request = { name: "列表", request: { method: "get", url: endpoint } };
const rule = { target: "status", operator: "eq", path: "", expected: "200", active: true } as const;

describe("Postman environment files", () => {
  it("detects BOMs, avoids name collisions, retains disabled variables and clears secrets in both directions", () => {
    const source =
      "\uFEFF" +
      JSON.stringify({
        name: "示例",
        _postman_variable_scope: "environment",
        values: [
          { key: "base", value: "https://example.org" },
          { key: "limit", value: 8, enabled: false },
          { key: "hidden", type: "secret", value: "private-data" },
          { key: "token", value: "private-data" },
        ],
      });
    expect(isPostmanEnvironment(source)).toBe(true);
    expect(isPostmanCollection(source)).toBe(false);
    const env = importPostmanEnvironment(source, [{ name: "示例", id: "existing", values: [] }]);
    expect(env).toMatchObject({ name: "示例 (2)", values: [pair("base", "https://example.org"), pair("limit", "8", false), { ...pair("hidden", ""), secret: true }, { ...pair("token", ""), secret: true }] });
    env.values[2].value = "temporary";
    const exported = exportPostmanEnvironment(env);
    expect(exported).not.toContain("temporary");
    expect(importPostmanEnvironment(exported, []).values[1].active).toBe(false);
    expect(env.values[2].value).toBe("temporary");
  });
  it("rejects malformed environment data, duplicates, other scopes and oversized files", () => {
    const source = JSON.stringify({ name: "示例", values: [], _postman_variable_scope: "globals" });
    expect(isPostmanEnvironment(source)).toBe(false);
    expect(isPostmanEnvironment("x")).toBe(false);
    expect(() => importPostmanEnvironment(source, [])).toThrow(/环境/);
    expect(() => importPostmanEnvironment(JSON.stringify({ name: "示例", values: [{ key: "id" }, { key: " id " }] }), [])).toThrow(/重复/);
    expect(() => importPostmanEnvironment("图".repeat(360000), [])).toThrow(/1 MiB/);
  });
});

describe("Postman collection v2.1 files", () => {
  it("imports nested folders with escaped names, inherited auth, variables and response tests in order", () => {
    const middle = 'pm.test("列表", function () { pm.expect(pm.response.json()).to.be.an("array"); });';
    const last = 'pm.test("耗时", () => pm.expect(pm.response.responseTime).below(500));';
    const input =
      "\ufeff" +
      collection(
        [
          {
            name: "图/书\\架",
            event: [event(middle)],
            item: [
              { ...request, event: [event([last]), { ...event("disabled"), disabled: true }] },
              { name: "新增", request: { url: endpoint, method: "POST", auth: { type: "noauth" } } },
            ],
          },
        ],
        {
          auth: { type: "bearer", bearer: [{ key: "token", value: "{{token}}" }] },
          variable: [
            { key: "base", value: "https://example.org" },
            { key: "token", value: "private-data" },
          ],
          event: [event(check)],
        },
      );
    expect(isPostmanCollection(input)).toBe(true);
    expect(isPostmanEnvironment(input)).toBe(false);
    const { requests, environment } = importPostmanCollection(input);
    expect(environment).toMatchObject({ name: "示例", values: [pair("base", "https://example.org"), pair("token", "")] });
    expect(requests[0]).toMatchObject({ name: "列表", folder: "示例/图\\/书\\\\架", method: "GET", authType: "bearer", authValue: "{{token}}", testScript: [check, middle, last].join("\n") });
    expect(requests[1]).toMatchObject({ authType: "none", testScript: [check, middle].join("\n") });
    expect(encodeLibrary({ requests, environments: [environment!] })).not.toContain("private-data");
    const exported = exportPostmanCollection(requests);
    expect(JSON.parse(exported)).toMatchObject({ info: { name: "MilierX", schema }, item: [{ name: "示例", item: [{ name: "图/书\\架" }] }] });
    const again = importPostmanCollection(exported).requests;
    expect(again[0].folder).toBe(requests[0].folder);
    expect(again[0].testScript).toBe(requests[0].testScript);
    expect(again[0].id).not.toBe(requests[0].id);
  });

  it("uses structured query rows once, retains disabled and repeated keys, builds component URLs and supports path variables", () => {
    const url = {
      raw: endpoint + "?tag=a&tag=b",
      query: [
        { key: "tag", value: "a" },
        { key: "tag", value: "b" },
        { key: "q", value: "{{query}}", disabled: true, description: { content: "搜索" } },
      ],
    };
    const second = { protocol: "https", host: ["example", "org"], port: "444", path: ["books", ":id"], variable: [{ key: "id", value: "1" }] };
    const { requests, warnings } = importPostmanCollection(collection([{ request: { url } }, { request: { url: second } }, { request: endpoint + "?tag=中文" }]));
    expect(requests[0].params).toMatchObject([pair("tag", "a"), pair("tag", "b"), { ...pair("q", "{{query}}", false), description: "搜索" }]);
    expect(addressText(requests[0])).toBe(url.raw);
    expect(requests[1].url).toBe("https://example.org:444/books/{{id}}");
    expect(warnings.join()).toContain("路径变量");
    expect(requests[2].url).toBe(endpoint + "?tag=中文");
    expect(requests[1].importWarnings?.join()).toContain("路径变量");
    delete requests[1].importWarnings;
    const again = importPostmanCollection(exportPostmanCollection(requests)).requests;
    expect(again[0].params).toEqual(requests[0].params);
    expect(addressText(again[0])).toBe(url.raw);
  });

  it("converts raw JSON, XML, URL-encoded form and GraphQL requests, preserving variable references", () => {
    const bodies = [
      { mode: "raw", raw: '{"id":1}', options: { raw: { language: "json" } } },
      { mode: "raw", raw: "<book/>" },
      {
        mode: "urlencoded",
        urlencoded: [
          { key: "id", value: "{{id}}" },
          { key: "q", value: "a", disabled: true },
        ],
      },
      { mode: "graphql", graphql: { query: "query {books{id}}", variables: { id: "{{id}}" } } },
    ];
    const { requests } = importPostmanCollection(collection(bodies.map((body, i) => ({ request: { url: endpoint, method: "POST", header: i === 1 ? "Content-Type: application/xml; charset=utf-8" : "", body } }))));
    requests[0].url = "<<base>>/books";
    requests[0].params = [pair("id", "<<id>>")];
    const exported = exportPostmanCollection(requests);
    expect(JSON.parse(exported).item[0].item[0].request.url.raw).toBe(endpoint + "?id={{id}}");
    const again = importPostmanCollection(exported).requests;
    expect(again).toMatchObject([
      { bodyType: "json", body: '{"id":1}' },
      { bodyType: "xml", body: "<book/>" },
      { bodyType: "form", form: [pair("id", "{{id}}"), pair("q", "a", false)] },
      { kind: "graphql", method: "POST", body: "query {books{id}}", variables: '{"id":"{{id}}"}' },
    ]);
  });

  it("removes literal authentication, query and header secrets, and skips pre-request events and examples", () => {
    const auth = {
      type: "basic",
      basic: [
        { key: "username", value: "{{user}}" },
        { key: "password", value: "private-data" },
      ],
    };
    const item = {
      name: "示例",
      request: {
        url: endpoint + "?token=private-data#private-data",
        method: "POST",
        auth,
        header: [
          { key: "Cookie", value: "private-data" },
          { key: "Authorization", value: "Bearer {{token}}" },
        ],
        body: { mode: "formdata", formdata: [{ key: "key", value: "private-data" }] },
      },
      response: [{ body: "private-data" }],
      event: [event("private-data", "prerequest"), { listen: "prerequest", script: { src: "private-data" } }],
    };
    const { requests, warnings } = importPostmanCollection(collection([item]));
    expect(JSON.stringify(requests)).not.toContain("private-data");
    expect(requests[0]).toMatchObject({ authType: "basic", username: "{{user}}", password: "", headers: [pair("Cookie", ""), pair("Authorization", "Bearer {{token}}")], bodyType: "none" });
    expect(warnings.join()).toMatch(/前置脚本/);
    expect(warnings.join()).toMatch(/多段表单/);
    expect(requests[0].importWarnings?.join()).toMatch(/前置脚本/);
    expect(requests[0].importWarnings?.join()).toMatch(/多段表单/);
    expect(requests[0].importWarnings?.join()).toMatch(/认证/);
    expect(() => exportPostmanCollection(requests)).toThrow(/检查/);
    delete requests[0].importWarnings;
    requests[0].username = requests[0].password = requests[0].headers[0].value = "temporary";
    expect(exportPostmanCollection(requests)).not.toContain("temporary");
    expect(requests[0].password).toBe("temporary");
  });

  it("tracks missing prerequisites on the affected requests and prevents unreviewed exports", () => {
    const { requests } = importPostmanCollection(
      collection([
        { name: "folder", event: [event("pm.sendRequest()", "prerequest")], item: [request, request] },
        { name: "other", auth: { type: "oauth2" }, item: [request, { request: { url: endpoint, auth: { type: "noauth" } } }] },
        { ...request, event: [event([""], "prerequest"), { ...event("disabled", "prerequest"), disabled: true }] },
        { request: { url: endpoint, method: "POST", body: { mode: "file" } } },
        { request: { url: endpoint, header: [{ key: "Authorization", value: "private-data" }] } },
      ]),
    );
    expect(requests[0].importWarnings?.join()).toContain("前置脚本");
    expect(requests[1].importWarnings?.join()).toContain("前置脚本");
    expect(requests[2].importWarnings?.join()).toContain("认证");
    expect(requests[3].importWarnings).toBeUndefined();
    expect(requests[4].importWarnings).toBeUndefined();
    expect(requests[5].importWarnings?.join()).toContain("请求体");
    expect(requests[6].importWarnings?.join()).toContain("敏感");
    expect(() => exportPostmanCollection(requests)).toThrow(/检查/);
    expect(encodeLibrary({ requests, environments: [] })).not.toContain("private-data");
    const parent = importPostmanCollection(collection([request, { name: "nested", item: [request] }], { event: [event("let a=1;", "prerequest")] }));
    expect(parent.requests.every((r) => r.importWarnings?.join().includes("前置脚本"))).toBe(true);
  });

  it("supports id-only collection variables and JSON data while protecting nested sensitive fields", () => {
    const { environment } = importPostmanCollection(
      collection([request], {
        variable: [
          { id: "base", value: "https://example.org" },
          { key: "input", type: "any", value: { id: 1, active: true } },
          { key: "hidden", type: "any", value: { nested: [{ token: "private-data" }] } },
        ],
      }),
    );
    expect(environment?.values).toMatchObject([pair("base", "https://example.org"), pair("input", '{"id":1,"active":true}'), { ...pair("hidden", ""), secret: true }]);
  });

  it("rejects a broken response test rather than importing only the passing subset", () => {
    for (const broken of [
      null,
      {},
      { listen: "test" },
      { listen: "test", script: { exec: 42 } },
      { listen: "test", script: { exec: [check, null] } },
      { listen: "test", script: { src: "https://example.org/test.js" } },
      { listen: "test", script: { type: "text/plain", exec: check } },
      { ...event(check), disabled: "false" },
    ]) {
      expect(() => importPostmanCollection(collection([{ ...request, event: [event(check), broken] }]))).toThrow(/响应测试/);
    }
    expect(() => importPostmanCollection(collection([request], { event: event(check) }))).toThrow(/响应测试/);
    expect(() => importPostmanCollection(collection([{ name: "folder", item: [request], event: [{ listen: "test", script: { exec: {} } }] }]))).toThrow(/响应测试/);
    expect(() => importPostmanCollection(collection([{ ...request, "x-milierx-test-script": [check] }]))).toThrow(/响应测试/);
  });

  it("keeps every active test from JavaScript events while skipping disabled events and empty lines", () => {
    const failure = 'pm.test("失败", () => pm.response.to.have.status(500));';
    const { requests } = importPostmanCollection(collection([{ ...request, event: [{ listen: "test", disabled: true, script: { src: "https://example.org/test.js" } }, event(["", " "]), event(check), { listen: "test", script: { type: "application/javascript", exec: [failure] } }] }]));
    const results = runPostmanTests(requests[0].testScript!, { status: 200, statusText: "OK", headers: [], body: "{}", binary: false, durationMs: 1, size: 2, truncated: false });
    expect(results.map((t) => t.passed)).toEqual([true, false]);
  });

  it("preserves custom API key placeholders and secret markers in headers and queries", () => {
    const inputs = ["header", "query"].map((place) => ({
      request: {
        url: endpoint + "?region=cn",
        auth: {
          type: "apikey",
          apikey: [
            { key: "key", value: "client" },
            { key: "value", value: "{{secret}}" },
            { key: "in", value: place },
          ],
        },
      },
    }));
    const { requests } = importPostmanCollection(collection(inputs));
    const again = importPostmanCollection(exportPostmanCollection(requests)).requests;
    expect(again[0]).toMatchObject({ authType: "api-key", authKey: "client", authValue: "{{secret}}" });
    expect(again[1].params).toMatchObject([pair("region", "cn"), { ...pair("client", "{{secret}}"), secret: true }]);
    again[1].params[1].value = "temporary";
    expect(exportPostmanCollection(again)).not.toContain("temporary");
  });

  it("emits runnable numeric rules and avoids duplicate checks after reimport", () => {
    const req: ApiRequest = { ...createRequest(), url: endpoint, name: "断言", timeoutMs: 4500, testScript: check, assertions: [rule, { ...rule, target: "time", operator: "lte", expected: "300" }, { ...rule, target: "json", path: "data.id", expected: "1" }, { ...rule, active: false }] };
    const output = exportPostmanCollection([req, createRequest("websocket")]);
    const item = JSON.parse(output).item;
    expect(item).toHaveLength(1);
    const source = item[0].event[0].script.exec.join("\n");
    expect(validatePostmanTests(source)).toBeNull();
    const result = runPostmanTests(source, { status: 200, statusText: "OK", headers: [], body: "{}", binary: false, durationMs: 301, size: 2, truncated: false });
    expect(result.map((r) => r.passed)).toEqual([true, true, false]);
    const again = importPostmanCollection(output).requests[0];
    expect(again).toMatchObject({ assertions: req.assertions, testScript: check, timeoutMs: 4500, folder: "" });
    expect(JSON.parse(exportPostmanCollection([again]))).toEqual(JSON.parse(output));
  });

  it("converts portable JSON, text and presence checks, keeping expected text inert", () => {
    const literal = '"); throw new Error("example"); //\n';
    const req: ApiRequest = {
      ...createRequest(),
      url: endpoint,
      name: "测试",
      assertions: [
        { ...rule, target: "validJson", operator: "valid", expected: "" },
        { ...rule, target: "header", operator: "exists", path: "Content-Type", expected: "" },
        { ...rule, target: "header", operator: "missing", path: "X-Example", expected: "" },
        { ...rule, target: "json", operator: "exists", path: "items", expected: "" },
        { ...rule, target: "json", operator: "missing", path: "internal", expected: "" },
        { ...rule, target: "body", operator: "contains", expected: '"items"' },
        { ...rule, target: "body", operator: "notContains", expected: literal },
        { ...rule, target: "body", operator: "eq", expected: "{{raw}}" },
      ],
    };
    const output = exportPostmanCollection([req]);
    const source = JSON.parse(output).item[0].event[0].script.exec.join("\n");
    expect(validatePostmanTests(source)).toBeNull();
    const results = runPostmanTests(source, { status: 200, statusText: "OK", headers: [{ key: "Content-Type", value: "application/json" }], body: '{"items":[]}', binary: false, durationMs: 1, size: 12, truncated: false });
    expect(results).toHaveLength(7);
    expect(results.every((r) => r.passed)).toBe(true);
    const restored = importPostmanCollection(output).requests[0];
    expect(restored.testScript).toBeUndefined();
    expect(restored.assertions).toEqual(req.assertions);
  });

  it("never runs unsupported JavaScript or turns it into executable event data on export", () => {
    const script = 'throw new Error("unsupported");';
    const { requests } = importPostmanCollection(collection([{ ...request, event: [event(script)], "x-milierx-assertions": [rule, { ...rule, expected: "200);throw Error()" }] }]));
    expect(requests[0].testScript).toBe(script);
    const output = exportPostmanCollection(requests);
    const eventSource = JSON.parse(output).item[0].item[0].event[0].script.exec.join("\n");
    expect(eventSource).not.toContain("throw");
    expect(validatePostmanTests(eventSource)).toBeNull();
    expect(importPostmanCollection(output).requests[0].testScript).toBe(script);
  });

  it("rejects invalid formats and enforces source, depth, row, script and count limits", () => {
    expect(isPostmanCollection("{")).toBe(false);
    expect(() => importPostmanCollection("{}")).toThrow(/Postman/);
    expect(() => importPostmanCollection(collection([request]).replace("v2.1.0", "v2.0.0"))).toThrow(/v2.1/);
    expect(() => importPostmanCollection("图".repeat(1800000))).toThrow(/5 MiB/);
    expect(() => importPostmanCollection(collection([{ request: { method: "OTHER", url: endpoint } }]))).toThrow(/没有可导入/);
    expect(() => importPostmanCollection(collection(Array(501).fill(request)))).toThrow(/500/);
    expect(() => importPostmanCollection(collection([{ request: { url: endpoint, header: Array(257).fill({ key: "x" }) } }]))).toThrow(/256/);
    expect(() => importPostmanCollection(collection([{ ...request, event: [event("x".repeat(32769))] }]))).toThrow(/32768/);
    expect(() => importPostmanCollection(collection([{ ...request, "x-milierx-assertions": [{ ...rule, operator: "unknown" }] }]))).toThrow(/断言/);
    let nested: unknown[] = [request];
    for (let i = 0; i < 16; i++) nested = [{ name: "深层", item: nested }];
    expect(() => importPostmanCollection(collection(nested))).toThrow(/16/);
  });
});
