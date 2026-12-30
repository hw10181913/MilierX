// Hoppscotch environment v0–2, adapted from environment/v and clientLocalVariables.
import { uuid } from "@/lib/common/utils";
import { sensitive } from "./library";
import type { ApiEnvironment } from "./model";
import { parseJson } from "./request";

export function importEnvironments(text: string, existing: ApiEnvironment[]): ApiEnvironment[] {
  const data: unknown = parseJson(text.replace(/^\uFEFF/, ""), "环境文件");
  const list = Array.isArray(data) ? data : [data];
  const names = new Set(existing.map((e) => e.name));
  if (!list.length || list.length + existing.length > 100) throw new Error("环境文件为空或总数超过 100 个。");
  const malformed = "请选择 Hoppscotch 环境 JSON 文件。";
  return list.map((env) => {
    if (typeof env?.name !== "string" || !Array.isArray(env.variables) || env.variables.length > 1000 || ![undefined, 0, 1, 2].includes(env.v)) throw new Error(malformed);
    const base = env.name.trim() || "导入环境";
    let name = base,
      i = 2;
    while (names.has(name)) name = base + " (" + i++ + ")";
    names.add(name);
    const values = env.variables.map((variable: Record<string, unknown>) => {
      if (typeof variable?.key !== "string") throw new Error(malformed);
      const key = variable.key.trim();
      const secret = !!variable.secret || sensitive(key);
      const value = variable.initialValue ?? variable.value ?? "";
      if (typeof value !== "string") throw new Error(malformed);
      return { key, value: secret ? "" : value, active: true, secret };
    });
    return { id: uuid(), name, values };
  });
}
export function exportEnvironment(env: ApiEnvironment) {
  return JSON.stringify(
    {
      v: 2,
      id: env.id,
      name: env.name,
      variables: env.values
        .filter((p) => p.active && p.key.trim())
        .map((p) => {
          const secret = !!p.secret || sensitive(p.key);
          return { key: p.key.trim(), secret, initialValue: secret ? "" : p.value, currentValue: "" };
        }),
    },
    null,
    2,
  );
}
