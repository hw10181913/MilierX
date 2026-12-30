import { describe, expect, it } from "vitest";
import { addressText, editAddress, parameterRows, updateParameters } from "../address";
import { createRequest } from "../model";
import { resolveUrl } from "../request";

describe("address and parameter grid", () => {
  it("keeps the exact inline query and displays additional rows without duplicating them", () => {
    const r = {
      ...createRequest(),
      url: "https://example.invalid/search?k=a%20b&k=c#part",
      params: [
        { key: "page", value: "<<page>>", active: true, description: "page number" },
        { key: "debug", value: "1", active: false },
      ],
    };
    expect(parameterRows(r).map((p) => p.value)).toEqual(["a b", "c", "<<page>>", "1"]);
    expect(addressText(r)).toBe("https://example.invalid/search?k=a%20b&k=c&page=<<page>>#part");
    editAddress(r, addressText(r).replace("search", "list"));
    expect(r.params[0].description).toBe("page number");
    expect(resolveUrl(r, [{ key: "page", value: "2", active: true }])).toBe("https://example.invalid/list?k=a%20b&k=c&page=2");
    updateParameters(
      r,
      parameterRows(r).map((p, i) => (i === 0 ? { ...p, active: false } : p)),
    );
    expect(addressText(r)).toBe("https://example.invalid/list?k=c&page=<<page>>#part");
    expect(parameterRows(r)).toHaveLength(4);
    editAddress(r, "https://example.invalid/list?k=other");
    expect(r.params.every((row) => !row.active)).toBe(true);
    expect(parameterRows(r)).toHaveLength(3);
    expect(resolveUrl(r, [])).toBe("https://example.invalid/list?k=other");
  });

  it("edits an inline value, encodes reserved characters, and removes it without an extra separator", () => {
    const r = createRequest();
    editAddress(r, "https://example.invalid/?q=first");
    const [first] = parameterRows(r);
    updateParameters(r, [{ ...first, value: "A+B & C" }]);
    expect(addressText(r)).toBe("https://example.invalid/?q=A%2BB+%26+C");
    expect(resolveUrl(r, [])).toBe(addressText(r));
    updateParameters(r, []);
    expect(addressText(r)).toBe("https://example.invalid/");
    expect(parameterRows(r)).toEqual([]);
  });

  it("keeps a prepared row when the first API address is entered", () => {
    const r = createRequest();
    updateParameters(r, [{ key: "q", value: "<<query>>", active: true }]);
    editAddress(r, "<<baseUrl>>/search");
    expect(addressText(r)).toBe("<<baseUrl>>/search?q=<<query>>");
    const env = [
      { key: "baseUrl", value: "https://example.invalid", active: true },
      { key: "query", value: "a&b", active: true },
    ];
    expect(resolveUrl(r, env)).toBe("https://example.invalid/search?q=a%26b");
  });
});
