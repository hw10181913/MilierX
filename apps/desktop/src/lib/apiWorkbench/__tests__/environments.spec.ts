import { describe, expect, it } from "vitest";
import { importEnvironments, exportEnvironment } from "../environments";
import { encodeLibrary, loadLibrary } from "../library";
import { expandVariables } from "../request";

describe("Hoppscotch environment files", () => {
  it("imports legacy and v2 environments, assigning unique IDs and names, never importing private or per-user values", () => {
    const legacy = { name: "test", variables: [{ key: "url", value: "https://example.invalid" }] };
    const v2 = {
      v: 2,
      name: "test",
      variables: [
        { key: "url", initialValue: "https://example.invalid", currentValue: "private", secret: false },
        { key: "custom", initialValue: "private", secret: true },
        { key: "token", initialValue: "private", secret: false },
      ],
    };
    const env = importEnvironments("\uFEFF" + JSON.stringify([legacy, v2]), []);
    expect(env[0].id).not.toEqual(env[1].id);
    expect(env.map((e) => e.name)).toEqual(["test", "test (2)"]);
    expect(JSON.stringify(env)).not.toContain("private");
    expect(expandVariables("<<url>>/test", env[1].values)).toEqual("https://example.invalid/test");
    expect(loadLibrary(encodeLibrary({ environments: env, requests: [] })).environments).toEqual(env);
  });

  it("only exports active variables and omits both explicit secrets and well-known secret keys", () => {
    const text = exportEnvironment({
      id: "test",
      name: "test",
      values: [
        { key: "x", value: "keep", active: true },
        { key: "auth_token", value: "private", active: true },
        { key: "myVar", value: "private", secret: true, active: true },
        { key: "localOnly", value: "private", active: false },
      ],
    });
    expect(text).not.toContain("private");
    expect(JSON.parse(text)).toMatchObject({
      v: 2,
      variables: [
        { key: "x", initialValue: "keep", currentValue: "", secret: false },
        { key: "auth_token", initialValue: "", currentValue: "", secret: true },
        { key: "myVar", initialValue: "", currentValue: "", secret: true },
      ],
    });
    expect(importEnvironments(text, [])[0].values).toHaveLength(3);
  });

  it.each(["[]", "null", '{"name":"test","variables":[false]}', '{"v":4,"name":"test","variables":[]}', "not-json"])("rejects an invalid input %s", (input) => {
    expect(() => importEnvironments(input, [])).toThrow();
  });
});
