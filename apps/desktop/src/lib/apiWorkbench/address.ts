import type { ApiRequest, Pair } from "./model";

type Target = Pick<ApiRequest, "url" | "params">;
const enabled = (p: Pair) => p.active && !!p.key.trim();

function parts(url: string) {
  const hash = url.indexOf("#");
  const fragment = hash < 0 ? "" : url.slice(hash);
  const address = hash < 0 ? url : url.slice(0, hash);
  const mark = address.indexOf("?");
  return { base: mark < 0 ? address : address.slice(0, mark), query: mark < 0 ? "" : address.slice(mark + 1), fragment };
}

// Preserve raw input (including %20 vs + and flag parameters) until the user
// actually edits a row. Merely opening the parameters panel must not rewrite a URL.
export function parameterRows(target: Target): Pair[] {
  const { query } = parts(target.url);
  if (!query) return target.params;
  const inline = Array.from(new URLSearchParams(query), ([key, value]) => ({ key, value, active: true }));
  return [...inline, ...target.params];
}
export function updateParameters(target: Target, rows: Pair[]) {
  const { base, fragment } = parts(target.url);
  target.url = base + fragment;
  target.params = rows;
}

export function addressText(target: Target): string {
  const { base, query, fragment } = parts(target.url);
  if (!base) return target.url;
  const search = new URLSearchParams();
  for (const pair of target.params.filter(enabled)) search.append(pair.key.trim(), pair.value);
  if (!search.size) return target.url;
  const added = search.toString().replace(/%3C%3C([^&=]*?)%3E%3E/g, (_, key) => "<<" + decodeURIComponent(key.replace(/\+/g, " ")) + ">>");
  const templates = added.replace(/%7B%7B([^&=]*?)%7D%7D/g, (_, key) => "{{" + decodeURIComponent(key.replace(/\+/g, " ")) + "}}");
  return base + "?" + (query ? query + "&" : "") + templates + fragment;
}

export function editAddress(target: Target, next: string) {
  const now = parts(addressText(target));
  const after = parts(next);
  if (now.query && now.query === after.query) {
    const { query } = parts(target.url);
    target.url = after.base + (query ? "?" + query : "") + after.fragment;
    return;
  }
  // Replacing a displayed query replaces its enabled rows, never appends them twice.
  if (now.base || after.query) target.params = target.params.filter((p) => !enabled(p));
  target.url = next;
}
