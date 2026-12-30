import type { ITheme } from "@xterm/xterm";
import { createSharedComposable } from "@vueuse/core";
import { shallowRef } from "vue";

export const terminalColorLabels = {
  background: "背景", foreground: "文字", cursor: "光标", selectionBackground: "选区",
  black: "黑", red: "红", green: "绿", yellow: "黄", blue: "蓝", magenta: "品红", cyan: "青", white: "白",
  brightBlack: "亮黑", brightRed: "亮红", brightGreen: "亮绿", brightYellow: "亮黄", brightBlue: "亮蓝",
  brightMagenta: "亮品红", brightCyan: "亮青", brightWhite: "亮白",
} satisfies Partial<Record<keyof ITheme, string>>;

export type TerminalTheme = Record<keyof typeof terminalColorLabels, string>;

const defaultTheme: TerminalTheme = {
  background: "#101318", foreground: "#e0e4ec", cursor: "#a6e3c3", selectionBackground: "#42516c",
  black: "#2e3436", red: "#cc0000", green: "#4e9a06", yellow: "#c4a000", blue: "#3465a4", magenta: "#75507b", cyan: "#06989a", white: "#d3d7cf",
  brightBlack: "#555753", brightRed: "#ef2929", brightGreen: "#8ae234", brightYellow: "#fce94f", brightBlue: "#729fcf",
  brightMagenta: "#ad7fa8", brightCyan: "#34e2e2", brightWhite: "#eeeeec",
};

export const terminalPresets = {
  milierx: { label: "MilierX 深色", theme: defaultTheme },
  nord: { label: "Nord", theme: {
    background: "#2e3440", foreground: "#eceff4", cursor: "#88c0d0", selectionBackground: "#4c566a",
    black: "#3b4252", red: "#bf616a", green: "#a3be8c", yellow: "#ebcb8b", blue: "#81a1c1", magenta: "#b48ead", cyan: "#88c0d0", white: "#e5e9f0",
    brightBlack: "#616e88", brightRed: "#bf616a", brightGreen: "#a3be8c", brightYellow: "#ebcb8b", brightBlue: "#81a1c1",
    brightMagenta: "#b48ead", brightCyan: "#8fbcbb", brightWhite: "#eceff4",
  } },
  light: { label: "浅色", theme: {
    background: "#faf8f4", foreground: "#263247", cursor: "#344bc4", selectionBackground: "#c9dafa",
    black: "#313b4e", red: "#a82b39", green: "#35642d", yellow: "#805812", blue: "#245699", magenta: "#7b368b", cyan: "#00636b", white: "#4d5870",
    brightBlack: "#5e687b", brightRed: "#b84050", brightGreen: "#3e7533", brightYellow: "#87681d", brightBlue: "#385fc4",
    brightMagenta: "#944ba2", brightCyan: "#00717d", brightWhite: "#38475b",
  } },
} satisfies Record<string, { label: string; theme: TerminalTheme }>;

type PresetName = keyof typeof terminalPresets;
export const terminalFonts = {
  "Cascadia Code": '"Cascadia Code", "Consolas", monospace',
  Consolas: '"Consolas", monospace',
  "JetBrains Mono": '"JetBrains Mono", "Consolas", monospace',
  "Fira Code": '"Fira Code", "Consolas", monospace',
  "Courier New": '"Courier New", monospace',
  "系统等宽字体": "monospace",
};
export interface TerminalDisplay {
  fontFamily: string;
  fontSize: number;
  cursorBlink: boolean;
  scrollback: number;
}
export const defaultTerminalDisplay: TerminalDisplay = {
  fontFamily: terminalFonts["Cascadia Code"], fontSize: 14, cursorBlink: true, scrollback: 10000,
};
export const displayLimits = {
  fontSize: { min: 8, max: 40 },
  scrollback: { min: 0, max: 100000 },
};
export function validDisplayNumber(key: keyof typeof displayLimits, value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= displayLimits[key].min && value <= displayLimits[key].max;
}

export type TerminalAppearance = { preset: PresetName | "custom"; theme: TerminalTheme; customTheme?: TerminalTheme; display: TerminalDisplay };
export const terminalColorKeys = Object.keys(terminalColorLabels) as (keyof TerminalTheme)[];
const storageKey = "milierx.terminal-appearance.v1";

function normalizeTheme(value: unknown): TerminalTheme | undefined {
  if (!value || typeof value !== "object") return undefined;
  const theme = { ...defaultTheme };
  for (const key of terminalColorKeys) {
    const color = (value as Record<string, unknown>)[key];
    if (typeof color === "string" && /^#[\da-f]{6}$/i.test(color)) theme[key] = color;
  }
  return theme;
}

function normalizeDisplay(value: unknown): TerminalDisplay {
  const display = { ...defaultTerminalDisplay };
  if (!value || typeof value !== "object") return display;
  if ("fontFamily" in value && typeof value.fontFamily === "string" && Object.values(terminalFonts).includes(value.fontFamily)) display.fontFamily = value.fontFamily;
  if ("fontSize" in value && validDisplayNumber("fontSize", value.fontSize)) display.fontSize = value.fontSize;
  if ("cursorBlink" in value && typeof value.cursorBlink === "boolean") display.cursorBlink = value.cursorBlink;
  if ("scrollback" in value && validDisplayNumber("scrollback", value.scrollback)) display.scrollback = value.scrollback;
  return display;
}

function normalizeAppearance(value: unknown): TerminalAppearance {
  const display = normalizeDisplay(value && typeof value === "object" && "display" in value ? value.display : undefined);
  if (value && typeof value === "object" && "preset" in value) {
    const preset = Object.keys(terminalPresets).find((name) => name === value.preset) as PresetName | undefined;
    if (preset) {
      const customTheme = "customTheme" in value ? normalizeTheme(value.customTheme) : undefined;
      return { preset, theme: { ...terminalPresets[preset].theme }, customTheme, display };
    }
    if (value.preset === "custom" && "theme" in value) {
      return { preset: "custom", theme: normalizeTheme(value.theme) ?? { ...defaultTheme }, display };
    }
  }
  return { preset: "milierx", theme: { ...defaultTheme }, display };
}

export function readTerminalAppearance(): TerminalAppearance {
  try { return normalizeAppearance(JSON.parse(localStorage.getItem(storageKey) ?? "null")); }
  catch { return normalizeAppearance(null); }
}

export const useTerminalAppearance = createSharedComposable(() => shallowRef(readTerminalAppearance()));

export function saveTerminalAppearance(value: Omit<TerminalAppearance, "display"> & { display?: TerminalDisplay }): TerminalAppearance {
  const normalized = normalizeAppearance({ ...value, display: value.display ?? readTerminalAppearance().display });
  localStorage.setItem(storageKey, JSON.stringify(normalized));
  return normalized;
}
