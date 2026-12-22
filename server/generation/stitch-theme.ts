export type StitchTheme = { colors?: Record<string, string>; fonts?: Record<string, string>; radius?: Record<string, string> };

const COLOR = /^(?:#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([\d\s.,%/]{3,40}\))$/i, RADIUS = /^\d*\.?\d+(?:px|rem|em|%)?$/, FONT = /^[A-Za-z0-9][\w -]{0,39}$/;
/** Fixed, inverse and tint variants of a Stitch palette repeat its main colours. */
const VARIANT = /fixed|inverse|tint|surface-(?:dim|bright)/;
const MAX_COLORS = 28;
/** The colours a stylesheet cannot do without; they stay when a palette is cut. */
const MAIN = ["background", "surface", "on-surface", "on-surface-variant", "primary", "on-primary", "secondary", "on-secondary", "outline-variant", "outline", "error"];
const rank = (name: string) => { const index = MAIN.indexOf(name); return index < 0 ? MAIN.length : index; };

/** The entries of one section, read as text: the script is never run. Nested names are joined with a dash. */
function section(config: string, name: string): Array<[string, string]> {
  const start = new RegExp(`["']?\\b${name}\\b["']?\\s*:\\s*\\{`).exec(config);
  if (!start) return [];
  const entries: Array<[string, string]> = [], parents: string[] = [];
  const token = /\}|["']?([\w-]+)["']?\s*:\s*(?:(\{)|\[?\s*(?:"([^"\n]*)"|'([^'\n]*)'))/g;
  token.lastIndex = start.index + start[0].length;
  for (let match = token.exec(config); match; match = token.exec(config)) {
    if (match[0] === "}") { if (!parents.length) break; parents.pop(); }
    else if (match[2]) parents.push(match[1]);
    else entries.push([[...parents, match[1]].join("-").replace(/(.)-DEFAULT$/, "$1").slice(0, 40), match[3] ?? match[4] ?? ""]);
  }
  return entries;
}

/**
 * Stitch writes its palette, fonts and corner sizes in the Tailwind configuration script, not in
 * CSS. Only values that look like a colour, a font name or a size are kept.
 */
export function stitchTheme(html: string): StitchTheme | undefined {
  const saved = /<template id="stitch-theme">([\s\S]*?)<\/template>/.exec(html)?.[1];
  const config = saved ?? [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]).find((script) => /tailwind\s*\.\s*config\s*=/.test(script));
  if (!config) return undefined;
  const pick = (names: string[], accepted: RegExp) => {
    for (const name of names) {
      const entries = section(config, name).filter(([, value]) => accepted.test(value));
      if (entries.length) return Object.fromEntries(entries);
    }
    return undefined;
  };
  const colors = pick(["colors"], COLOR), fonts = pick(["fontFamily", "fonts"], FONT), radius = pick(["borderRadius", "radius"], RADIUS);
  const main = colors && Object.entries(colors).filter(([name]) => !VARIANT.test(name)).sort(([a], [b]) => rank(a) - rank(b)).slice(0, MAX_COLORS);
  const theme: StitchTheme = {
    ...(main?.length ? { colors: Object.fromEntries(main) } : {}),
    ...(fonts ? { fonts: Object.fromEntries([...new Map(Object.entries(fonts).map(([name, font]) => [font, name]))].slice(0, 4).map(([font, name]) => [name, font])) } : {}),
    ...(radius ? { radius: Object.fromEntries(Object.entries(radius).slice(0, 6)) } : {}),
  };
  return Object.keys(theme).length ? theme : undefined;
}

/** Keeps the theme of an imported page whose scripts are removed. */
export function savedStitchTheme(html: string): string {
  const theme = stitchTheme(html);
  return theme ? `<template id="stitch-theme">${JSON.stringify(theme)}</template>\n` : "";
}
