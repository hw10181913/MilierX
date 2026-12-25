import dayjs from "dayjs";

// A terminal write is a single base64 IPC message capped at 90,000 characters.
// Reserve room for Enter and reject oversize expansions before joining the parts.
const maxBytes = 65535;
const control = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u;
const datePattern = /^(?:YY|MM|DD|HH|mm|ss|SSS|[-.:/ _T年月日时分秒])+$/u;

type Part = string | { name: string } | { format: string } | { timestamp: true };
export function parseCommandTemplate(text: string) {
  const source = text.replace(/\r\n/g, "\n");
  if (!source.trim()) throw new Error("请填写命令。");
  if (control.test(source.replace(/\n/g, ""))) throw new Error("命令中不能包含换行以外的控制字符。");
  const variables = new Set<string>();
  const parts: Part[] = [];
  let offset = 0;
  while (offset < source.length) {
    const start = source.indexOf("${{", offset);
    if (start === -1) {
      parts.push(source.slice(offset));
      break;
    }
    if (start > offset) parts.push(source.slice(offset, start));
    const end = source.indexOf("}}", start + 3);
    if (end === -1) throw new Error("命令变量缺少结尾的 }}。");
    const token = source.slice(start + 3, end).trim();
    const match = /^(date|time)(?::(.*))?$/.exec(token);
    if (match) {
      const format = match[2] ?? (match[1] === "date" ? "YYYY-MM-DD" : "HH:mm:ss");
      if (format.length > 64 || !datePattern.test(format) || !/[YMDHmsS]/.test(format)) {
        throw new Error("日期或时间格式无效，请使用 YYYYMMDD 或 HH:mm:ss 等格式。");
      }
      parts.push({ format });
    } else if (token === "timestamp") {
      parts.push({ timestamp: true });
    } else {
      if (!/^[\p{L}\p{N}_-]{1,64}$/u.test(token) || ["__proto__", "prototype", "constructor"].includes(token)) {
        throw new Error("变量名可使用中文、字母、数字、下划线和连字符，长度为 1 到 64 个字符。");
      }
      variables.add(token);
      if (variables.size > 64) throw new Error("每条命令最多支持 64 个不同的变量。");
      parts.push({ name: token });
    }
    offset = end + 2;
  }

  function render(values: Record<string, string>, now: Date = new Date()) {
    const time = dayjs(now);
    if (!time.isValid()) throw new Error("当前时间无效。");
    let result = "";
    for (const part of parts) {
      if (typeof part === "string") result += part;
      else if ("format" in part) result += time.format(part.format);
      else if ("timestamp" in part) result += time.unix();
      else {
        const value = Object.prototype.hasOwnProperty.call(values, part.name) ? values[part.name] : undefined;
        if (typeof value !== "string" || !value.trim()) throw new Error("请填写变量「" + part.name + "」。");
        if (control.test(value)) throw new Error("变量「" + part.name + "」不能包含换行或控制字符。");
        result += value;
      }
      if (result.length > maxBytes) throw new Error("命令展开后过长，请拆分为多条命令。");
    }
    if (new TextEncoder().encode(result).length > maxBytes) throw new Error("命令展开后过长，请拆分为多条命令。");
    return result;
  }

  return { variables: [...variables], render };
}
