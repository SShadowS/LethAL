// R1593: a command that writes a file for the user makes a missing folder, as `lethal run --out` does. `confirm-merge` and
// `--progress-out` are held by a path in a new folder in confirm.test.ts and pr85-doctor-deps-and-env-credentials.test.ts.
// `hybrid-merge` has no test here: it writes with the same `writeInPlace`, and today it refuses every run before it writes.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dryRunFromCli, exportFromCli, initFromCli } from "../src/cli";

const REPO = join(import.meta.dir, "..", "..", "..");

let dir = "";
let log: ReturnType<typeof spyOn>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lethal-r1593-"));
  log = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});
const inNewFolder = (name: string) => join(dir, "new", "folder", name);

describe("R1593: a missing folder is made", () => {
  test("run --dry-run --out", async () => {
    const app = join(dir, "app");
    mkdirSync(app);
    writeFileSync(
      join(app, "A.Codeunit.al"),
      'codeunit 79000 "A"\n{\n    procedure F(X: Integer): Integer\n    begin\n        if X > 1 then X := 2;\n        exit(X);\n    end;\n}\n',
    );
    const outPath = inNewFolder("list.json");
    const code = await dryRunFromCli({
      mode: "dry-run",
      projectDir: app,
      dbPath: join(dir, "lethal.sqlite"),
      configPath: join(dir, "lethal.config.json"),
      outPath,
    });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(outPath, "utf8")).sites).toBeGreaterThan(0);
  });

  test.each(["bcdev", "al-runner-v3"] as const)("init --out, %s", async (backendKind) => {
    const app = join(dir, "app");
    mkdirSync(app);
    writeFileSync(
      join(app, "app.json"),
      JSON.stringify({
        id: "0e0f1a2b-3c4d-5e6f-7a8b-9c0d1e2f3a4b",
        name: "Test App",
        publisher: "Tester",
        version: "1.0.0.0",
        idRanges: [{ from: 60000, to: 60099 }],
      }),
    );
    const outPath = inNewFolder("lethal.config.json");
    expect(await initFromCli({ mode: "init", projectDir: app, backendKind, outPath })).toBe(0);
    expect(JSON.parse(readFileSync(outPath, "utf8")).selectorIds.selectorId).toBe(60099);
  });

  test.each(["mutation-elements", "mutation-elements-html"] as const)(
    "export --out, %s",
    async (format) => {
      const outPath = inNewFolder("report.out");
      const code = await exportFromCli({
        mode: "export",
        reportPath: join(REPO, "docs/campaign/2026-08-16-gift-card/rehearsal.report.json"),
        format,
        projectDir: join(REPO, "examples/gift-card"),
        outPath,
        thresholds: { high: 80, low: 60 },
      });
      expect(code).toBe(0);
      expect(readFileSync(outPath, "utf8")).toContain("GiftCardMgt.Codeunit.al");
    },
  );
});
