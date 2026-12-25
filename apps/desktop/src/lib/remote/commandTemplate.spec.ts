import { describe, expect, it } from "vitest";
import { parseCommandTemplate } from "./commandTemplate";

describe("terminal command templates", () => {
  it("deduplicates user variables in encounter order and performs one literal substitution pass", () => {
    const command = parseCommandTemplate('echo "$HOME" "${HOME}" "${{名称}}" ${{env_id}} ${{名称}} ${{var-name}}');
    expect(command.variables).toEqual(["名称", "env_id", "var-name"]);
    expect(command.render({ 名称: "${{date}}", env_id: "$&", "var-name": " a b " }))
      .toBe('echo "$HOME" "${HOME}" "${{date}}" $& ${{date}}  a b ');
  });

  it("uses one local time for all formats, without requesting user input", () => {
    const now = new Date(2026, 0, 3, 4, 5, 6, 7);
    const command = parseCommandTemplate("${{date}} ${{time}} ${{date:YYYYMMDD}}_${{time:HHmmss}} ${{date:YY/MM/DD HH:mm:ss.SSS}} ${{timestamp}}");
    expect(command.variables).toEqual([]);
    expect(command.render({}, now)).toBe("2026-01-03 04:05:06 20260103_040506 26/01/03 04:05:06.007 " + Math.floor(now.getTime() / 1000));
  });

  it("accepts Windows line breaks but rejects solitary carriage returns and other controls", () => {
    expect(parseCommandTemplate("pwd\r\ndate").render({})).toBe("pwd\ndate");
    for (const content of ["\t", "\r", "\x1b", "\0", "\x7f", "\u009b", "\u202e", "\u2028"]) {
      expect(() => parseCommandTemplate("echo " + content)).toThrow("控制字符");
    }
  });

  it("rejects malformed and unsupported template expressions", () => {
    for (const content of ["  ", "${{}}", "${{a", "${{a + 1}}", "${{foo:bar}}", "${{date:}}", "${{time:bad}}", "${{__proto__}}", "${{foo${{bar}}}}"]) {
      expect(() => parseCommandTemplate(content)).toThrow();
    }
  });

  it("never resolves inherited, missing or terminal control values", () => {
    const template = parseCommandTemplate("echo ${{msg}}");
    expect(() => template.render(Object.create({ msg: "inherited" }))).toThrow("请填写变量");
    for (const msg of [" ", "", "\n", "ok\npwd", "ok\r", "\u001b[0m", "tab\tkey", "\u2029"]) {
      expect(() => template.render({ msg })).toThrow("变量");
    }
    expect(() => template.render({})).toThrow("请填写变量");
  });

  it("keeps expanded UTF-8 input within one terminal write", () => {
    const template = parseCommandTemplate("echo ${{msg}} ${{msg}}");
    expect(() => template.render({ msg: "a".repeat(33000) })).toThrow("过长");
    expect(() => template.render({ msg: "中".repeat(12000) })).toThrow("过长");
  });
});
