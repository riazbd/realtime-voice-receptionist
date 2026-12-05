import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** `npm run setup:tts` once shipped TypeScript annotations in a .mjs file and crashed on step one. */
describe("helper scripts", () => {
  const dir = path.resolve("scripts");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".mjs"))) {
    it(`${file} is valid JavaScript`, () => {
      const result = spawnSync(process.execPath, ["--check", path.join(dir, file)], { encoding: "utf8" });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
    });
  }
});
