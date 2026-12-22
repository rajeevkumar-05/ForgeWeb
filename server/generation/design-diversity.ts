import type { GeneratedFile } from "../domain.ts";

// Compare composition, not customer copy, brand names, colors, or CSS class names.
// This is a conservative repeated-template guard, not a visual similarity score.
export function layoutStructure(html: string): string {
  const body = (html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  return (body.match(/<\/?[a-z][a-z0-9-]*\b[^>]*>/gi) ?? [])
    .map((tag) => tag.match(/^<\/?([a-z][a-z0-9-]*)/i)?.[0].toLowerCase() ?? "")
    .join(" ");
}

export function repeatedLayout(files: GeneratedFile[], previous: GeneratedFile[][]): boolean {
  const preview = files.find((file) => file.path === "frontend/preview.html")?.content;
  if (!preview) return false;
  const structure = layoutStructure(preview);
  // Tiny shells do not carry enough information to identify a shared template.
  if (structure.split(" ").length < 24) return false;
  return previous.some((snapshot) => {
    const older = snapshot.find((file) => file.path === "frontend/preview.html")?.content;
    return Boolean(older && layoutStructure(older) === structure);
  });
}

/**
 * ForgeWeb's own old dashboard template, recognised by its wording. One match can be a
 * coincidence (any app may show "84.6%"), so at least two of its three phrases are needed.
 */
export function reusesLegacyWorkspace(preview: string): boolean {
  return [/Keep every[\s\S]{0,100}moving\./i, /Live workspace\s*·\s*Preview data/i, /84\.6%/].filter((phrase) => phrase.test(preview)).length >= 2;
}

export function requestsLightCream(prompt: string): boolean {
  return /light\s*-?\s*cream|lightcream|cream(?:y)?\s+(?:background|palette|aesthetic)|ivory|warm beige/i.test(prompt);
}

export function hasLightCreamSurface(preview: string): boolean {
  const styles=[...preview.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(match=>match[1]).join('\n').replace(/\/\*[\s\S]*?\*\//g,'');
  const variables=new Map([...styles.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)].map(match=>[match[1],match[2]]));
  function warmLight(value:string,seen=new Set<string>()):boolean {
    const reference=value.match(/^\s*var\(\s*(--[\w-]+)\s*\)\s*$/);
    if(reference){if(seen.has(reference[1]))return false;seen.add(reference[1]);return warmLight(variables.get(reference[1])??'',seen);}
    if(/^\s*(ivory|beige|oldlace|floralwhite)\s*$/i.test(value))return true;
    const hex=value.trim().match(/^#([\da-f]{3}|[\da-f]{6})$/i);
    const rgb=value.trim().match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i);
    const channels=hex?(hex[1].length===3?hex[1].split('').map(c=>parseInt(c+c,16)):hex[1].match(/../g)!.map(c=>parseInt(c,16))):rgb?rgb.slice(1).map(Number):undefined;
    if(!channels)return false;
    const [r,g,b]=channels;
    return r<=255&&r>=235&&g>=225&&b>=200&&r>=g&&g>=b&&r-b<=55;
  }
  const rootSurface=/(?:html|body|\.[\w-]*(?:shell|site|page|app))[^{]*\{([^}]*)\}/gi;
  return !/color-scheme\s*:\s*dark/i.test(styles)&&[...styles.matchAll(rootSurface)].some(rule=>[...rule[1].matchAll(/(?:^|;)\s*background(?:-color)?\s*:\s*([^;}]+)/gi)].some(match=>warmLight(match[1])));
}
