import { describe, expect, it } from "vitest";
import { emptyLibrary, encodeLibrary, forStorage, loadLibrary } from "../library";
import { bodyLimit, createRequest, type ApiRequest, type Pair } from "../model";
import { expandVariables, parseJson, prepareRequest, resolveUrl } from "../request";

const url = "https://api.example.test/books";
const pair = (key: string, value: string, active = true): Pair => ({ key, value, active });
const request = (patch: Partial<ApiRequest> = {}): ApiRequest => ({ ...createRequest(), name: "图书列表", url, ...patch });
const prepare = (patch: Partial<ApiRequest>, variables: Pair[] = []) => prepareRequest(request(patch), variables, 3000);

describe("Hoppscotch templates and request URLs", () => {
  it("expands nested values, preserves literal replacement characters and resolves predefined variables", () => {
    const vars = [pair(" host ", "example.test"), pair("base", "https://<<host>>"), pair("literal", "$&$1")];
    expect(expandVariables("<<base>>/<<literal>>", vars)).toBe("https://example.test/$&$1");
    expect(expandVariables("<<$guid>>", [])).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  });

  it("stops on missing, disabled, cyclic or oversized values", () => {
    expect(() => expandVariables("<<missing>>", [])).toThrow(/missing/);
    expect(() => expandVariables("<<id>>", [pair("id", "42", false)])).toThrow(/环境变量/);
    expect(() => expandVariables("<<a>>", [pair("a", "<<b>>"), pair("b", "<<a>>")])).toThrow(/循环引用/);
    expect(() => expandVariables("prefix<<large>>", [pair("large", "x".repeat(bodyLimit))])).toThrow(/4 MiB/);
  });

  it("preserves existing query encoding and appends repeated keys in order while dropping the fragment", () => {
    const params = [pair(" tag ", "<<first>>"), pair("tag", "a&b"), pair("", "<<undefined>>"), pair("skip", "<<undefined>>", false)];
    const draft = request({ url: "<<base>>?a=%20&b=1#section", params });
    expect(resolveUrl(draft, [pair("base", url), pair("first", "一 二")])).toBe(url + "?a=%20&b=1&tag=%E4%B8%80+%E4%BA%8C&tag=a%26b");
    expect(draft.url).toBe("<<base>>?a=%20&b=1#section");
  });

  it("selects the correct protocol family and rejects embedded accounts or invalid URLs", () => {
    expect(resolveUrl(request({ kind: "websocket", url: "wss://api.example.test/ws" }), [])).toBe("wss://api.example.test/ws");
    expect(() => resolveUrl(request({ kind: "websocket" }), [])).toThrow(/wss/);
    for (const input of ["file:///tmp/data", "https://", "https://test:sample@example.test/", "https://example.test/\nbooks"]) {
      expect(() => resolveUrl(request({ url: input }), [])).toThrow();
    }
    expect(() => resolveUrl(request({ url: url + "a".repeat(16384) }), [])).toThrow(/16 KiB/);
  });
});

describe("REST and GraphQL request preparation", () => {
  it("resolves JSON and bearer auth on a new invocation without mutating the saved template", () => {
    const draft = request({
      method: "POST",
      bodyType: "json",
      body: '{"id":<<id>>}',
      authType: "bearer",
      authValue: "<<access>>",
      headers: [pair("X-<<name>>", "<<id>>"), pair("X-Skip", "<<ignored>>", false)],
    });
    const vars = [pair("id", "12"), pair("access", "test-value"), pair("name", "Trace")];
    const result = prepareRequest(draft, vars, 120000);
    expect(result).toMatchObject({
      url,
      method: "POST",
      body: '{"id":12}',
      timeoutMs: 120000,
      headers: [
        { key: "X-Trace", value: "12" },
        { key: "Authorization", value: "Bearer test-value" },
        { key: "Content-Type", value: "application/json" },
      ],
    });
    expect(result.id).not.toBe(prepareRequest(draft, vars, 1).id);
    expect(draft.authValue).toBe("<<access>>");
    expect(draft.body).toBe('{"id":<<id>>}');
  });

  it("encodes Basic auth as UTF-8, handles custom API key headers and respects explicit headers case-insensitively", () => {
    const basic = prepare({ authType: "basic", username: "测试", password: "<<value>>" }, [pair("value", "示例")]);
    const encoded = basic.headers[0].value.replace(/^Basic /, "");
    expect(new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)))).toBe("测试:示例");
    const apiKey = prepare({ authType: "api-key", authKey: "X-<<key>>", authValue: "example" }, [pair("key", "Local")]);
    expect(apiKey.headers).toEqual([{ key: "X-Local", value: "example" }]);
    const override = prepare({
      method: "PUT",
      bodyType: "text",
      body: "message",
      authType: "bearer",
      headers: [pair("authorization", "explicit"), pair("CONTENT-TYPE", "application/custom")],
    });
    expect(override.headers).toEqual([
      { key: "authorization", value: "explicit" },
      { key: "CONTENT-TYPE", value: "application/custom" },
    ]);
  });

  it("validates auth fields and rejects managed headers or invalid line breaks before dispatch", () => {
    expect(() => prepare({ authType: "basic" })).toThrow(/用户名/);
    expect(() => prepare({ authType: "basic", username: "a:b" })).toThrow(/冒号/);
    expect(() => prepare({ authType: "bearer" })).toThrow(/令牌/);
    expect(() => prepare({ authType: "api-key", authValue: "first\r\nsecond" })).toThrow(/请求头/);
    expect(() => prepare({ headers: [pair("not a header", "x")] })).toThrow(/请求头/);
    for (const key of ["Host", "content-length", "Transfer-Encoding", "Connection"]) {
      expect(() => prepare({ headers: [pair(key, "x")] })).toThrow(/客户端管理/);
    }
  });

  it("formats URL-encoded rows, omits inactive fields, and never sends a GET or HEAD body", () => {
    const result = prepare(
      {
        method: "PATCH",
        bodyType: "form",
        form: [pair("name", "a+b"), pair("name", "<<value>>"), pair("off", "skip", false)],
      },
      [pair("value", "x y")],
    );
    expect(result.body).toBe("name=a%2Bb&name=x+y");
    expect(result.headers).toContainEqual({ key: "Content-Type", value: "application/x-www-form-urlencoded" });
    for (const method of ["GET", "HEAD"]) {
      expect(prepare({ method, bodyType: "json", body: "not-json" })).toMatchObject({ body: null, headers: [] });
    }
    expect(prepare({ method: "PUT", bodyType: "xml", body: "<x/>" }).headers).toContainEqual({ key: "Content-Type", value: "application/xml" });
  });

  it("always posts a GraphQL query with object variables and a JSON media type", () => {
    const query = "query($id: ID!) { book(id: $id) { name } }";
    const result = prepare({ kind: "graphql", body: query, variables: '{"id":"<<id>>"}' }, [pair("id", "99")]);
    expect(result.method).toBe("POST");
    expect(JSON.parse(result.body!)).toEqual({ query, variables: { id: "99" } });
    expect(result.headers).toContainEqual({ key: "Content-Type", value: "application/json" });
    expect(JSON.parse(prepare({ kind: "graphql", body: query, variables: "" }).body!)).toEqual({ query, variables: {} });
    expect(() => prepare({ kind: "graphql", body: " " })).toThrow(/GraphQL 查询/);
    for (const variables of ["null", "[]", "false", "{"]) {
      expect(() => prepare({ kind: "graphql", body: query, variables })).toThrow(/GraphQL 变量/);
    }
  });

  it("keeps malformed payloads out of parse errors and enforces byte, row and timeout bounds", () => {
    expect(() => parseJson("bad-private-payload", "测试")).toThrow(/^测试不是有效的 JSON(?!.*private)/);
    expect(() => prepare({ method: "POST", bodyType: "json", body: "{" })).toThrow(/请求体/);
    expect(() => prepare({ method: "unknown" })).toThrow(/请求方法/);
    expect(() => prepare({ method: "PUT", bodyType: "text", body: "字".repeat(Math.floor(bodyLimit / 3) + 1) })).toThrow(/4 MiB/);
    expect(() => prepare({ headers: Array.from({ length: 129 }, () => pair("X-Flag", "1")) })).toThrow(/128/);
    expect(() => prepare({ headers: [pair("X-Data", "字".repeat(22000))] })).toThrow(/64 KiB/);
    for (const timeout of [0, -1, 1.5, 120001, NaN]) {
      expect(() => prepareRequest(request(), [], timeout)).toThrow(/超时/);
    }
  });
});

describe("API library persistence", () => {
  it("honors private rows even when their keys do not match a known sensitive field", () => {
    const row = { ...pair("X-Local", "private-demo"), secret: true };
    const draft = request({ headers: [row], params: [row], form: [row] });
    const saved = forStorage(draft);
    for (const rows of [saved.headers, saved.params, saved.form]) {
      expect(rows[0]).toEqual({ ...row, value: "" });
    }
    expect(row.value).toBe("private-demo");
  });

  it("strips direct credentials, private environment values, and sensitive query, header or form data without changing the draft", () => {
    const draft = request({
      url: url + "?a=1&api%5Fkey=private-demo#private-demo",
      authType: "api-key",
      authKey: "X-Custom",
      authValue: "private-demo",
      password: "private-demo",
      headers: [pair("X-CUSTOM", "private-demo"), pair("Cookie", "private-demo"), pair("Authorization", "Bearer <<token>>")],
      params: [pair("session_id", "private-demo"), pair("name", "book")],
      form: [pair("password", "private-demo"), pair("token", "<<token>>")],
    });
    const environments = [{ id: "demo", name: "测试", values: [pair("apiKey", "private-demo"), { ...pair("private", "private-demo"), secret: true }, pair("base", url)] }];
    const raw = encodeLibrary({ requests: [draft], environments });
    expect(raw).not.toContain("private-demo");
    expect(raw).toContain("Bearer <<token>>");
    const saved = loadLibrary(raw);
    expect(saved.requests[0]).toMatchObject({ url: url + "?a=1&api%5Fkey=", password: "", authValue: "", params: [pair("session_id", ""), pair("name", "book")] });
    expect(saved.environments[0].values.map((item) => item.value)).toEqual(["", "", url]);
    expect(draft.authValue).toBe("private-demo");
    expect(environments[0].values[0].value).toBe("private-demo");
    expect(forStorage(request({ password: "<<pw>>", authValue: "<<access>>" }))).toMatchObject({ password: "<<pw>>", authValue: "<<access>>" });
  });

  it("treats missing state as empty, and rejects malformed records, duplicate IDs and invalid variable names", () => {
    expect(loadLibrary(null)).toEqual(emptyLibrary());
    for (const raw of ["{", "null", '{"requests":[]}', '{"requests":[{}],"environments":[]}']) {
      expect(() => loadLibrary(raw)).toThrow();
    }
    const item = request();
    expect(() => encodeLibrary({ requests: [item, item], environments: [] })).toThrow(/重复/);
    expect(() => encodeLibrary({ requests: [request({ method: "INVALID" })], environments: [] })).toThrow(/请求数据/);
    for (const values of [[pair("  ", "")], [pair("a", ""), pair(" a ", "")], [pair("<<a>>", "")]]) {
      expect(() => encodeLibrary({ requests: [], environments: [{ name: "测试", id: "env", values }] })).toThrow(/变量/);
    }
  });

  it("rejects embedded accounts, broken parameter encoding and oversized libraries", () => {
    expect(() => forStorage(request({ url: "https://demo:sample@example.test" }))).toThrow(/账号/);
    expect(() => forStorage(request({ url: url + "?%ZZ=bad" }))).toThrow(/编码/);
    expect(() => encodeLibrary({ requests: Array(501).fill(request()), environments: [] })).toThrow(/500/);
    expect(() => encodeLibrary({ requests: [request({ body: "文".repeat(1800000) })], environments: [] })).toThrow(/5 MiB/);
  });
});
