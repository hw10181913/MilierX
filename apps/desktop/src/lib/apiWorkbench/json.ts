import * as jsonc from "jsonc-parser";

// jsonc-parser 3 exposes a runtime object but declares an ambient const enum.
// Use its public member names without requiring TypeScript to inline them.
const { applyEdits, createScanner, format } = jsonc;
const { SyntaxKind }: { SyntaxKind: Readonly<Record<keyof typeof jsonc.SyntaxKind, number>> } = jsonc;

// Retain the original number tokens (precision, negative zero, exponents).
export function indentJson(raw: string) {
  if (raw.length > 512000) return raw;
  const scanner = createScanner(raw, true);
  let depth = 0,
    count = 0;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EOF; kind = scanner.scan()) {
    if (kind === SyntaxKind.OpenBracketToken || kind === SyntaxKind.OpenBraceToken) depth++;
    if (kind === SyntaxKind.CloseBracketToken || kind === SyntaxKind.CloseBraceToken) depth--;
    if (depth > 64 || ++count > 12000) return raw;
  }
  return applyEdits(raw, format(raw, undefined, { tabSize: 2, insertSpaces: true, eol: "\n" }));
}

export function jsonTokens(text: string) {
  if (text.length > 80000) return null;
  const scanner = createScanner(text, true);
  const tokens: { text: string; tone: string }[] = [];
  let end = 0;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EOF; kind = scanner.scan()) {
    if (kind < SyntaxKind.NullKeyword || kind > SyntaxKind.NumericLiteral) continue;
    const start = scanner.getTokenOffset();
    if (start > end) tokens.push({ text: text.slice(end, start), tone: "" });
    end = scanner.getPosition();
    const tone = kind === SyntaxKind.StringLiteral ? (text[end] === ":" ? "key" : "string") : kind === SyntaxKind.NumericLiteral ? "number" : "literal";
    tokens.push({ text: text.slice(start, end), tone });
    if (tokens.length > 2500) return null;
  }
  if (end < text.length) tokens.push({ text: text.slice(end), tone: "" });
  return tokens;
}
