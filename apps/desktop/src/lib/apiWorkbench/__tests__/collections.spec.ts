import { describe, expect, it } from "vitest";
import { exportCollections, importCollections } from "../collections";
import { createRequest, type ApiRequest } from "../model";

const rest = { v: "17", name: "阅读", method: "GET", endpoint: "<<base>>/books" };
const gql = { v: 10, name: "作者", url: "<<base>>/graphql", query: "query($id: ID!) { author(id: $id) { name } }", variables: '{"id":"a"}' };
const collection = (requests: unknown[]) => JSON.stringify({ v: 12, name: "书店", folders: [], requests });
const pair = (key: string, value: string, active = true) => ({ key, value, active });

describe("Hoppscotch collection adapters", () => {
  it("imports mixed formats, inherits defaults and reassigns IDs without linking sibling edits", () => {
    const input = [
      {
        v: 12,
        name: "图书",
        auth: { authType: "bearer", authActive: true, token: "<<token>>" },
        headers: [pair("X-Lang", "en"), pair("X-Org", "demo")],
        folders: [
          {
            v: 12,
            name: "新书",
            requests: [
              { ...rest, _ref_id: "foreign", auth: { authType: "inherit" }, headers: [pair("x-lang", "zh")], params: [pair("q", "中文"), pair("q", "Other", false)] },
              { ...gql, _ref_id: "foreign", auth: { authType: "none" } },
            ],
          },
        ],
      },
    ];
    const {
      requests: [first, second],
      warnings,
    } = importCollections("\ufeff" + JSON.stringify(input));
    expect(warnings).toEqual([]);
    expect(first).toMatchObject({
      folder: "图书/新书",
      kind: "rest",
      url: rest.endpoint,
      authType: "bearer",
      authValue: "<<token>>",
      headers: [pair("X-Org", "demo"), pair("x-lang", "zh")],
      params: [pair("q", "中文"), pair("q", "Other", false)],
    });
    expect(second).toMatchObject({ folder: "图书/新书", kind: "graphql", method: "POST", body: gql.query, variables: gql.variables, authType: "none" });
    expect(first.id).not.toBe("foreign");
    expect(first.id).not.toBe(second.id);
    first.headers[0].value = "changed";
    expect(second.headers[1].value).toBe("demo");
  });

  it("reads single legacy REST collections with url/path and rawParams", () => {
    const { requests } = importCollections(collection([{ name: "legacy", url: "https://example.org", path: "/books", method: "post", contentType: "application/json", rawParams: '{"id":12}' }]));
    expect(requests[0]).toMatchObject({ url: "https://example.org/books", bodyType: "json", body: '{"id":12}', method: "POST" });
  });

  it("exports independent REST v17 and GraphQL v10 files compatible with the v12 collection hierarchy", () => {
    const { requests } = importCollections(collection([rest, gql]));
    requests[1].params = [pair("lang", "zh CN"), pair("v", "<<version>>"), pair("disabled", "skip", false)];
    const input = [...requests, createRequest("sse"), createRequest("websocket")];
    const output = JSON.parse(exportCollections(input, "rest"));
    expect(output).toMatchObject([
      {
        v: 12,
        name: "书店",
        folders: [],
        headers: [],
        variables: [],
        auth: { authType: "inherit", authActive: true },
        requests: [{ ...rest, auth: { authType: "none", authActive: true }, params: [], body: { contentType: null, body: null }, requestVariables: [], responses: {} }],
      },
    ]);
    const gqlOutput = exportCollections(input, "graphql");
    expect(JSON.parse(gqlOutput)[0].requests).toMatchObject([{ ...gql, url: gql.url + "?lang=zh%20CN&v=<<version>>" }]);
    expect(importCollections(gqlOutput).requests[0]).toMatchObject({ body: gql.query, variables: gql.variables });
    expect(gqlOutput).not.toContain(requests[1].id);
    expect(gqlOutput).not.toContain("_ref_id");
  });

  it("keeps sibling folders and escaped slash or backslash names distinct", () => {
    const root = {
      name: "书/画",
      folders: [
        { name: "A", requests: [rest, rest] },
        { name: "B\\C", requests: [rest] },
        { name: "A/B", requests: [rest] },
      ],
    };
    const output = JSON.parse(exportCollections(importCollections(JSON.stringify(root)).requests, "rest"));
    expect(output[0].name).toBe(root.name);
    expect(output[0].folders.map((folder: { name: string }) => folder.name)).toEqual(root.folders.map((folder) => folder.name));
    expect(output[0].folders[0].requests).toHaveLength(2);
  });

  it("round-trips Hoppscotch's commented form rows, spaces, escaped quotes and colons", () => {
    const form = [pair("a", "active"), pair("note", "inactive", false), pair("start:date", " 2026 "), pair("#hash", '"hello"\nworld'), pair('a"b', "url:<<base>>")];
    const request: ApiRequest = { ...createRequest(), name: "form", url: rest.endpoint, method: "POST", bodyType: "form", form };
    const exported = exportCollections([request], "rest");
    const body = JSON.parse(exported)[0].requests[0].body;
    expect(body.contentType).toBe("application/x-www-form-urlencoded");
    expect(body.body).toContain('a: active\n# note: inactive\n"start:date": " 2026 "');
    expect(importCollections(exported).requests[0].form).toEqual(form);
  });

  it.each([
    ["application/json", "json"],
    ["application/xml", "xml"],
    ["text/plain", "text"],
  ])("preserves %s bodies", (contentType, bodyType) => {
    const { requests } = importCollections(collection([{ ...rest, method: "POST", body: { contentType, body: "data" } }]));
    expect(requests[0]).toMatchObject({ bodyType, body: "data" });
    expect(JSON.parse(exportCollections(requests, "rest"))[0].requests[0].body).toEqual({ contentType, body: "data" });
  });

  it("drops imported scripts and secret fields, warns on unsupported data and exports sanitized snapshots", () => {
    const { requests, warnings } = importCollections(
      collection([
        {
          ...rest,
          preRequestScript: "throw Error('not executed')",
          testScript: "not executed",
          headers: [pair("Authorization", "private-data"), pair("Cookie", "private-data")],
          params: [pair("token", "private-data")],
          auth: { authType: "basic", username: "<<user>>", password: "private-data" },
          body: { contentType: "multipart/form-data", body: [] },
          responses: { secret: "private-data" },
        },
      ]),
    );
    expect(JSON.stringify(requests)).not.toMatch(/private-data|not executed/);
    expect(requests[0]).toMatchObject({ username: "<<user>>", password: "", bodyType: "none" });
    expect(warnings.join()).toMatch(/脚本/);
    expect(warnings.join()).toMatch(/多段表单/);
    expect(requests[0].importWarnings?.join()).toMatch(/前置脚本/);
    expect(() => exportCollections(requests, "rest")).toThrow(/检查/);
    delete requests[0].importWarnings;
    requests[0].password = "private-data";
    requests[0].headers[0].value = "private-data";
    expect(exportCollections(requests, "rest")).not.toContain("private-data");
    expect(requests[0].password).toBe("private-data");
  });

  it("handles API key placement and inactive auth", () => {
    const auth = { authType: "api-key", key: "X-API-Key", value: "<<key>>", authActive: true };
    const { requests } = importCollections(
      collection([
        { ...rest, auth },
        { ...rest, auth: { ...auth, addTo: "QUERY_PARAMS" } },
        { ...rest, auth: { ...auth, authActive: false } },
      ]),
    );
    expect(requests[0]).toMatchObject({ authType: "api-key", authValue: "<<key>>" });
    expect(requests[1]).toMatchObject({ authType: "none", params: [pair("X-API-Key", "<<key>>")] });
    expect(requests[2].authType).toBe("none");
  });

  it("rejects invalid, oversized, deeply nested or overpopulated collections before any storage changes", () => {
    expect(() => importCollections("{")).toThrow(/JSON/);
    expect(() => importCollections("{}")).toThrow(/Hoppscotch/);
    expect(() => importCollections(collection([null, false, "", { ...rest, method: "OTHER" }]))).toThrow(/没有可导入/);
    expect(() => importCollections("图".repeat(2 * 1024 * 1024))).toThrow(/5 MiB/);
    expect(() => importCollections(collection(Array(501).fill(rest)))).toThrow(/请求数量/);
    expect(() => importCollections(collection([{ ...rest, params: Array(257).fill(pair("a", "b")) }]))).toThrow(/参数数量/);
    let nested = collection([rest]);
    for (let n = 0; n < 16; n++) nested = '{"folders":[' + nested + "]}";
    expect(() => importCollections(nested)).toThrow(/文件夹层级/);
  });
});
