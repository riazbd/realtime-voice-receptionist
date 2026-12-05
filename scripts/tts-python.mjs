import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

export function venvPython() {
  return process.platform === "win32"
    ? path.resolve(".venv/Scripts/python.exe")
    : path.resolve(".venv/bin/python");
}

export function systemPython() {
  if (process.env.PYTHON) return process.env.PYTHON;
  const candidates = process.platform === "win32" ? ["python"] : ["python3", "python"];
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (result.status === 0) return candidate;
  }
  throw new Error(
    "Python 3.9+ not found. Install Python and make sure `python --version` works, " +
      "or set PYTHON to the executable path.",
  );
}

export function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

export function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}
