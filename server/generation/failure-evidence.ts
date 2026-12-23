/** One readable sentence for the page. The complete evidence stays with the failed check. */
export function failureSummary(name: string, evidence: string): string {
  const lines = evidence.split("\n"), last = lines.findLastIndex((line) => /^\s+File "/.test(line));
  // An answer that differs from the contract is a sentence of its own, not an error in a file.
  if (last < 0) return evidence.replace(/^Docker run failed or timed out\.\s*/, "").replace(/Traceback \(most recent call last\):\s*/, "").replace(/^AssertionError:\s*/, "").slice(0, 700) || evidence;
  // After the last call and its source line comes the error itself.
  const cause = lines.slice(last + 1).filter((line, index) => index > 0 || !/^\s/.test(line)).join(" ").replace(/\s+/g, " ").trim().slice(0, 240);
  const file = [...evidence.matchAll(/File "(?:\/app\/)?((?:backend|app)\/[^"]+)", line (\d+)/g)].at(-1);
  return `${name} failed${file ? ` in ${file[1]}, line ${file[2]}` : ""}: ${cause || "the generated backend raised an error"}`;
}

/** Longest evidence kept of one failed check. */
export const EVIDENCE_LIMIT = 5_000;

/**
 * The part of a failed check that explains it. Python and pytest print the calls through
 * library code first and the cause last, so cutting the text at its start would drop the
 * cause, and with it every hint at the generated file that has to be repaired.
 */
export function failureEvidence(text: string, limit = EVIDENCE_LIMIT): string {
  const traceback = text.includes("Traceback (most recent call last)"), pytest = /^E {2,}\S/m.test(text);
  if (!traceback && !pytest) return text.slice(0, limit);
  const lines = text.split(/\r?\n/), kept: string[] = [];
  let library = false;
  for (const line of lines) {
    if (pytest && !traceback) {
      // Failing statements, their errors, locations in the application, and the summary.
      if (/^(?:E\s|>\s|FAILED |ERROR |_{3,} )|^(?:\.{2}\/|\/app\/)*(?:backend|app|tests)\/\S+:\d+:/.test(line)) kept.push(line);
      continue;
    }
    if (/^\s+File "/.test(line)) library = !/File "(?:\/app\/|app\/|backend\/)/.test(line);
    else if (!/^\s/.test(line)) library = false;
    if (!library && !/^\s*[\^~]+\s*$/.test(line) && line.trim()) kept.push(line);
  }
  const short = kept.join("\n");
  if (short.length <= limit) return short;
  const head = Math.floor(limit / 4);
  return `${short.slice(0, head)}\n…\n${short.slice(-(limit - head - 3))}`;
}
