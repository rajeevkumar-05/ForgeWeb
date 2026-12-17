import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess, ExecFileOptions } from "node:child_process";
import { execPython, isWslLauncher, pythonPath, resolvePythonLauncher, type ExecFileLike } from "../python-launcher.ts";
import { validatePythonSyntax } from "../python-validation.ts";

const noFile = () => false;
const WSL = "wsl.exe -d Ubuntu --exec python3";

test("empty configuration keeps the historical python default", () => {
  // Explicit values: an undefined argument would read the developer's own environment.
  for (const value of ["", "   "]) assert.deepEqual(resolvePythonLauncher(value, noFile), { command: "python", args: [] });
});

test("ordinary Windows Python configurations are used unchanged", () => {
  assert.deepEqual(resolvePythonLauncher("C:\\Python314\\python.exe", noFile), { command: "C:\\Python314\\python.exe", args: [] });
  assert.deepEqual(resolvePythonLauncher("python3", noFile), { command: "python3", args: [] });
  // An existing unquoted path with spaces was valid before and is not split.
  const spaced = "C:\\Program Files (x86)\\Python\\python.exe";
  assert.deepEqual(resolvePythonLauncher(spaced, (path) => path === spaced), { command: spaced, args: [] });
});

test("quoted executables and separate launcher arguments are split without a shell", () => {
  assert.deepEqual(resolvePythonLauncher('"C:\\Program Files\\Python314\\python.exe" -X utf8', noFile), { command: "C:\\Program Files\\Python314\\python.exe", args: ["-X", "utf8"] });
  const wsl = resolvePythonLauncher(WSL, noFile);
  assert.deepEqual(wsl, { command: "wsl.exe", args: ["-d", "Ubuntu", "--exec", "python3"] });
  assert.equal(isWslLauncher(wsl), true);
  assert.equal(isWslLauncher(resolvePythonLauncher("C:\\Windows\\System32\\wsl.exe --exec python3", noFile)), true);
  assert.equal(isWslLauncher(resolvePythonLauncher("python", noFile)), false);
});

test("shell syntax, unbalanced quotes and multi-line values are rejected", () => {
  for (const value of [`${WSL} && calc`, `${WSL}; rm -rf /`, "python3 $(whoami)", "python3 `id`", "python3 | more", "python3 > out.txt", 'python3 "unterminated', "python3\n-c", "python %COMSPEC%"]) {
    assert.throws(() => resolvePythonLauncher(value, noFile), /FORGEWEB_PYTHON_EXECUTABLE/, value);
  }
});

test("Windows paths are translated only for WSL launchers", () => {
  const wsl = resolvePythonLauncher(WSL, noFile);
  assert.equal(pythonPath("C:\\Users\\rajee\\AppData\\Local\\Temp\\db.sqlite3", wsl), "/mnt/c/Users/rajee/AppData/Local/Temp/db.sqlite3");
  assert.equal(pythonPath("D:/data/app.sqlite3", wsl), "/mnt/d/data/app.sqlite3");
  const windows = resolvePythonLauncher("python", noFile);
  assert.equal(pythonPath("C:\\Users\\rajee\\db.sqlite3", windows), "C:\\Users\\rajee\\db.sqlite3");
});

function recordingRunner() {
  const calls: Array<{ command: string; args: string[]; options: ExecFileOptions }> = [];
  const run: ExecFileLike = (command, args, options, callback) => {
    calls.push({ command, args, options });
    queueMicrotask(() => callback(null, "[]", ""));
    return { stdin: { on() {}, end() {} } } as unknown as ChildProcess;
  };
  return { calls, run };
}

test("mocked Windows Python execution passes interpreter arguments directly", () => {
  const { calls, run } = recordingRunner();
  execPython(["-I", "-S", "-c", "print(1)"], { timeout: 5 }, () => {}, resolvePythonLauncher("C:\\Python314\\python.exe", noFile), run);
  assert.deepEqual(calls, [{ command: "C:\\Python314\\python.exe", args: ["-I", "-S", "-c", "print(1)"], options: { timeout: 5, shell: false } }]);
});

test("mocked WSL execution places launcher arguments before interpreter arguments and never uses a shell", () => {
  const { calls, run } = recordingRunner();
  execPython(["-I", "-S", "-c", "print('a; b && c')"], { shell: true } as ExecFileOptions, () => {}, resolvePythonLauncher(WSL, noFile), run);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "wsl.exe");
  assert.deepEqual(calls[0].args, ["-d", "Ubuntu", "--exec", "python3", "-I", "-S", "-c", "print('a; b && c')"]);
  assert.equal(calls[0].options.shell, false);
});

test("invalid launcher configuration fails validation closed without starting a process", async () => {
  const check = await validatePythonSyntax([{ path: "backend/app/main.py", content: "x = 1", requirementIds: [], digest: "test" }], `${WSL} && calc`);
  assert.equal(check.status, "failed");
  assert.match(check.evidence, /shell syntax is not supported/);
});

test("a quoted launcher path with spaces and a separate argument starts a real process", async () => {
  // Node stands in for Python so this runs without any interpreter installed:
  // the fake checker ignores the interpreter flags and reports no syntax errors.
  const directory = await mkdtemp(join(tmpdir(), "forgeweb launcher "));
  try {
    const script = join(directory, "fake python.mjs");
    await writeFile(script, "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('[]'));");
    const check = await validatePythonSyntax([{ path: "backend/app/main.py", content: "x = 1", requirementIds: [], digest: "test" }], `"${process.execPath}" "${script}"`);
    assert.equal(check.status, "passed", check.evidence);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
