import { expect, it } from "vitest";
import { indentJson, jsonTokens } from "../json";

it("keeps precise number tokens and duplicate keys in response and body formatting", () => {
  const input = '{"id":991234567890123456,"id":-1.23e+08,"value":null,"x":"<script>","list":[false,true]}';
  const text = indentJson(input);
  expect(text.replace(/\s/g, "")).toBe(input);
  const tokens = jsonTokens(text)!;
  expect(tokens.map((t) => t.text).join("")).toEqual(text);
  expect(tokens).toContainEqual({ tone: "string", text: '"<script>"' });
  expect(tokens).toContainEqual({ tone: "key", text: '"list"' });
  expect(tokens).toContainEqual({ tone: "number", text: "991234567890123456" });
});
it("falls back to plain text for deeply nested and large data", () => {
  const deep = "[".repeat(256) + "]".repeat(256);
  expect(indentJson(deep)).toBe(deep);
  expect(jsonTokens(" ".repeat(80001))).toBeNull();
  expect(jsonTokens(JSON.stringify(Array(4000).fill(true)))).toBeNull();
});
