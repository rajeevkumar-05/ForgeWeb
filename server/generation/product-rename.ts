import type { GeneratedFile } from "../domain.ts";
import { digest } from "../lib.ts";
import { CONTRACT } from "./repair-loop.ts";

const GENERATED_FROM_CONTRACT = ["frontend/src/lib/contracts.ts", "backend/app/schemas/generated_contracts.py"];
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A name typed in lower case is written like the present one: ClassTrack and "studenttrack" give StudentTrack. */
export function writtenLike(present: string, typed: string): string {
  if (typed !== typed.toLowerCase() || present === present.toLowerCase()) return typed;
  const old = present.toLowerCase();
  let end = 0, start = 0;
  while (end < Math.min(old.length, typed.length) - 1 && old.at(-1 - end) === typed.at(-1 - end)) end++;
  while (start < Math.min(old.length, typed.length) - 1 && old[start] === typed[start]) start++;
  const words = (text: string) => text.replace(/(^|\s)(\S)/g, (_match, space: string, letter: string) => space + letter.toUpperCase());
  if (end >= 3) return words(typed.slice(0, -end)) + present.slice(-end);
  if (start >= 3) return present.slice(0, start) + (/[A-Z]/.test(present[start] ?? "") ? capital(typed.slice(start)) : typed.slice(start));
  return words(typed);
}

/**
 * The new name when a request only renames the application ("replace ClassTrack with
 * StudentTrack", "rename the app to StudentTrack"). Such a change touches more places than an
 * editor may change at once, and needs no model. Anything beyond a plain name goes to the editor,
 * and so does a present name that is an ordinary word, which could also be meant as text or code.
 */
export function productRename(prompt: string, present: string): string | undefined {
  if (!/[a-z][A-Z]|\S\s\S|\d/.test(present)) return undefined;
  const quote = "[\"'\u2018\u2019\u201c\u201d]?", own = present.split(/[\s_-]+|(?<=[a-z])(?=[A-Z])/).map(escaped).join("[\\s_-]*");
  const thing = "(?:app|application|project|product|website|site|brand|logo)", name = "([\\p{L}\\p{N}][\\p{L}\\p{N} .-]{0,38}[\\p{L}\\p{N}])";
  const start = "^\\s*(?:please\\s+)?(?:replace|rename|change|update)\\s+(?:the\\s+)?", end = `${quote}\\s*$`;
  const patterns = [
    `${start}(?:${thing}(?:'s)?\\s+)?(?:(?:name|title)\\s+)?(?:from\\s+)?${quote}${own}${quote}(?:\\s+(?:name|title))?\\s+(?:with|to|by|as|into)\\s+${quote}${name}${end}`,
    `${start}(?:(?:name|title)\\s+of\\s+the\\s+${thing}|${thing}(?:'s)?\\s+(?:name|title))\\s+(?:with|to|as|into)\\s+${quote}${name}${end}`,
    `^\\s*(?:please\\s+)?rename\\s+(?:the\\s+|this\\s+)?${thing}\\s+(?:to|as|into)\\s+${quote}${name}${end}`,
  ];
  // Words after the name say how to do it; they are no part of the name.
  const request = prompt.replace(/[\s.!]+$/, "").replace(/(?:[\s,]+(?:only|just|please|now|instead|everywhere|in all places|in the whole (?:app|application|project|website)))+$/i, "");
  for (const pattern of patterns) {
    const typed = new RegExp(pattern, "iu").exec(request)?.[1].replace(/\s+/g, " ").trim();
    if (!typed) continue;
    if (typed.split(" ").length > 4 || /\b(?:and|then|also|in|on|but|with|the|a|an|every|all)\b/i.test(typed)) return undefined;
    const written = writtenLike(present, typed);
    return written === present ? undefined : written;
  }
  return undefined;
}

/** Writes the new name wherever the present one is shown. Identifiers, package names, paths and storage keys stay. */
export function renameProduct(files: GeneratedFile[], present: string, name: string): { files: GeneratedFile[]; modifiedFiles: string[]; places: number } {
  const shown = (text: string) => new RegExp(`(?<![\\p{L}\\p{N}_$/@.-])${escaped(text)}(?![\\p{L}\\p{N}_$])`, "gu");
  const variants = [[present, name], [present.toUpperCase(), name.toUpperCase()]].filter(([from], index, all) => all.findIndex(([other]) => other === from) === index);
  // A name inside the contract is a tested answer of the backend, so both stay as they are.
  const tested = files.some((file) => file.path === CONTRACT && variants.some(([from]) => shown(from).test(file.content)));
  const modifiedFiles: string[] = [];
  let places = 0;
  const renamed = files.map((file) => {
    if (file.path === CONTRACT || GENERATED_FROM_CONTRACT.includes(file.path) || tested && file.path.startsWith("backend/")) return file;
    let content = file.content;
    for (const [from, to] of variants) content = content.replace(shown(from), () => { places++; return to; });
    if (content === file.content) return file;
    modifiedFiles.push(file.path);
    return { ...file, content, digest: digest(content) };
  });
  return { files: renamed, modifiedFiles, places };
}
