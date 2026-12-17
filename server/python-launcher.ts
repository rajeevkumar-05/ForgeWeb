import { execFile, type ChildProcess, type ExecFileOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";

/**
 * FORGEWEB_PYTHON_EXECUTABLE may name a single executable (the historical form,
 * including an unquoted path that contains spaces) or an executable followed by
 * fixed launcher arguments, for example: wsl.exe -d Ubuntu --exec python3
 *
 * The value is split into argv entries and passed to execFile without a shell,
 * so no part of it is ever interpreted as shell syntax. Shell metacharacters are
 * rejected anyway so a misconfiguration fails loudly instead of being guessed at.
 */
export type PythonLauncher = { command: string; args: string[] };

const DEFAULT_PYTHON = "python";
const MAX_LENGTH = 1_024;
const MAX_TOKENS = 16;
// Characters that only make sense to a shell. Parentheses stay allowed for
// paths such as "C:\Program Files (x86)\Python\python.exe".
const SHELL_SYNTAX = /[;&|<>`$%^!\r\n\0*?\[\]{}]/;

export function resolvePythonLauncher(value: string | undefined = process.env.FORGEWEB_PYTHON_EXECUTABLE, fileExists: (path: string) => boolean = existsSync): PythonLauncher {
  const raw = value?.trim();
  if (!raw) return { command: DEFAULT_PYTHON, args: [] };
  if (raw.length > MAX_LENGTH) throw new Error("FORGEWEB_PYTHON_EXECUTABLE is too long.");
  if (/[\r\n\0]/.test(raw)) throw new Error("FORGEWEB_PYTHON_EXECUTABLE must be a single line.");
  // Backward compatibility: the historical single-executable form, including an
  // existing path with spaces configured unquoted, is used exactly as before.
  if (!raw.includes('"') && (!/\s/.test(raw) || fileExists(raw))) return { command: raw, args: [] };
  if (SHELL_SYNTAX.test(raw)) throw new Error("FORGEWEB_PYTHON_EXECUTABLE must be an executable and plain arguments; shell syntax is not supported.");
  const tokens = splitArguments(raw);
  if (!tokens.length || !tokens[0]) throw new Error("FORGEWEB_PYTHON_EXECUTABLE must start with an executable.");
  if (tokens.length > MAX_TOKENS) throw new Error("FORGEWEB_PYTHON_EXECUTABLE has too many arguments.");
  return { command: tokens[0], args: tokens.slice(1) };
}

/** Whitespace-separated tokens; double quotes group a token that contains spaces. */
function splitArguments(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const character of value) {
    if (character === '"') { quoted = !quoted; started = true; continue; }
    if (!quoted && /\s/.test(character)) {
      if (started) tokens.push(current);
      current = ""; started = false;
      continue;
    }
    current += character; started = true;
  }
  if (quoted) throw new Error("FORGEWEB_PYTHON_EXECUTABLE has an unbalanced double quote.");
  if (started) tokens.push(current);
  return tokens;
}

export function isWslLauncher(launcher: PythonLauncher): boolean {
  return /^wsl(?:\.exe)?$/i.test(basename(launcher.command.replaceAll("\\", "/")));
}

/**
 * Converts a Windows drive path for a Python process started through WSL, using
 * WSL's default automount root (/mnt/<drive>). Other launchers get the path unchanged.
 */
export function pythonPath(path: string, launcher: PythonLauncher = resolvePythonLauncher()): string {
  if (!isWslLauncher(launcher)) return path;
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(path);
  if (!drive) return path.replaceAll("\\", "/");
  return `/mnt/${drive[1].toLowerCase()}/${drive[2].replaceAll("\\", "/")}`;
}

/**
 * Checker timeout. Starting Python through wsl.exe can take several seconds when
 * many checks start at once (or the WSL VM is cold), so WSL launchers get a longer
 * default. FORGEWEB_PYTHON_TIMEOUT_MS overrides both.
 */
export function pythonTimeoutMs(launcher: PythonLauncher, nativeDefault: number, environment: Record<string, string | undefined> = process.env): number {
  const configured = Number(environment.FORGEWEB_PYTHON_TIMEOUT_MS);
  if (Number.isFinite(configured) && configured >= 1_000) return Math.min(configured, 300_000);
  return isWslLauncher(launcher) ? Math.max(nativeDefault, 45_000) : nativeDefault;
}

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;
export type ExecFileLike = (command: string, args: string[], options: ExecFileOptions, callback: ExecFileCallback) => ChildProcess;

/** execFile for Python: launcher arguments first, then the caller's interpreter arguments. No shell. */
export function execPython(pythonArgs: string[], options: ExecFileOptions, callback: ExecFileCallback, launcher: PythonLauncher = resolvePythonLauncher(), run: ExecFileLike = execFile as unknown as ExecFileLike): ChildProcess {
  return run(launcher.command, [...launcher.args, ...pythonArgs], { ...options, shell: false }, callback);
}
