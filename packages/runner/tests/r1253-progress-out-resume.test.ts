import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlRunnerV3ServeFallbackWarmupError } from "../src/al-runner-v3-backend";
import type { ExecutionBackend } from "../src/backend";
import {
  ProgressOutResumeError,
  type RunCliConfig,
  progressOutResumeProblem,
  runFromCli,
} from "../src/cli";
import { createEmitter } from "../src/events";
import type { SessionConfig } from "../src/orchestrator";
import { removeRunScratchAfterAll, removeScratchDir } from "./helpers/scratch";

// The cases that run on reach `runSession`, so runFromCli has made its scratch folder (R358).
removeRunScratchAfterAll();

/**
 * R1253 (PR-517): `--resume` / `--resume-run` with a `--progress-out` file that already holds events truncated it (the
 * file is opened "w"), losing the earlier segment's whole event history without a word. Now refused by name before
 * anything is built; an absent or empty file, and a fresh run, go on as before.
 */
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) removeScratchDir(r);
});

const APP = (name: string) =>
  JSON.stringify({
    id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1253",
    name,
    publisher: "LethAL",
    version: "1.0.0.0",
    idRanges: [{ from: 79000, to: 79199 }],
  });

const SEGMENT_1 = '{"ndjsonHeader":true}\n{"type":"stream-started","seq":1}\n';

/** A target and a sibling test project; `events` is the --progress-out file's content (undefined: no file). */
async function layout(
  resume: RunCliConfig["resume"],
  events: string | undefined,
): Promise<{ parsed: RunCliConfig; eventsPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "lethal-r1253-"));
  roots.push(root);
  const app = join(root, "app");
  await mkdir(join(app, "src"), { recursive: true });
  await writeFile(join(app, "app.json"), APP("Target"));
  await writeFile(
    join(app, "src", "A.Codeunit.al"),
    "codeunit 79000 A\n{\n    procedure P(): Integer\n    begin\n        exit(1 + 1);\n    end;\n}\n",
  );
  const testDir = join(root, "tests");
  await mkdir(testDir, { recursive: true });
  await writeFile(join(testDir, "app.json"), APP("Tests"));
  await writeFile(
    join(testDir, "T.Codeunit.al"),
    "codeunit 79100 T\n{\n    Subtype = Test;\n\n    [Test]\n    procedure TestP()\n    begin\n    end;\n}\n",
  );
  const configPath = join(root, "lethal.config.json");
  await writeFile(configPath, "{}");
  const eventsPath = join(root, "events.ndjson");
  if (events !== undefined) await writeFile(eventsPath, events);
  return {
    eventsPath,
    parsed: {
      mode: "run",
      projectDir: app,
      testDir,
      backendKind: "al-runner-v3",
      dbPath: ":memory:",
      configPath,
      skipKnownSurvivors: false,
      workers: 1,
      keepEnv: false,
      allowExpiringEnv: false,
      progressOutPath: eventsPath,
      ...(resume !== undefined ? { resume } : {}),
    },
  };
}

/** Deps that record whether anything was built or run, and stop at `runSession`. */
function spies() {
  const calls = { buildBackend: 0, runSession: 0 };
  const stop = new Error("reached runSession");
  return {
    calls,
    stop,
    deps: {
      validateSelectorIdsForProject: async () => {},
      buildBackend: async () => {
        calls.buildBackend++;
        return {} as ExecutionBackend;
      },
      runSession: async () => {
        calls.runSession++;
        throw stop;
      },
    },
  };
}

describe("R1253: a resume never truncates an existing --progress-out file", () => {
  // Red: drop the check in runFromCliWithAccept: the run goes on and the "w" open truncates segment 1.
  test("--resume with a progress-out file that holds events is refused by name; nothing is built, the file is kept", async () => {
    const { parsed, eventsPath } = await layout("last", SEGMENT_1);
    const s = spies();
    const run = runFromCli(parsed, s.deps);
    await expect(run).rejects.toBeInstanceOf(ProgressOutResumeError);
    await expect(run).rejects.toThrow(
      new RegExp(
        `progress-out-would-truncate: --resume with --progress-out ${eventsPath.replace(/[.\\]/g, "\\$&")}, which already holds ${SEGMENT_1.length} bytes .*Pass a new --progress-out path`,
      ),
    );
    expect(s.calls).toEqual({ buildBackend: 0, runSession: 0 });
    expect(await readFile(eventsPath, "utf8")).toBe(SEGMENT_1);
  });

  test("--resume-run <id> is refused the same way", async () => {
    const { parsed, eventsPath } = await layout(7, SEGMENT_1);
    const s = spies();
    await expect(runFromCli(parsed, s.deps)).rejects.toBeInstanceOf(ProgressOutResumeError);
    expect(s.calls).toEqual({ buildBackend: 0, runSession: 0 });
    expect(await readFile(eventsPath, "utf8")).toBe(SEGMENT_1);
  });

  // Red: refuse whenever the path is given on a resume: a resume to a new (absent) or empty file would be refused.
  test("--resume to a progress-out file that does not exist yet runs", async () => {
    const { parsed } = await layout("last", undefined);
    const s = spies();
    await expect(runFromCli(parsed, s.deps)).rejects.toBe(s.stop);
    expect(s.calls.runSession).toBe(1);
  });

  test("--resume to an empty progress-out file runs", async () => {
    const { parsed } = await layout("last", "");
    const s = spies();
    await expect(runFromCli(parsed, s.deps)).rejects.toBe(s.stop);
    expect(s.calls.runSession).toBe(1);
  });

  describe("R1435: the progress file of a resume that ends before its run row", () => {
    /** One run whose session writes an early event, and `stream-started` if it has a row, then throws. */
    const end = async (l: Awaited<ReturnType<typeof layout>>, hasRow = false) => {
      const s = spies();
      const runSession = async (cfg: SessionConfig): Promise<never> => {
        const emit = createEmitter(cfg.emit ?? []);
        emit({ type: "warning", code: "early", message: "before the row" });
        if (hasRow) emit({ type: "stream-started", streamSchemaVersion: 1, runId: 1 });
        throw s.stop;
      };
      let err = "";
      const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
        err += String(chunk);
        return true;
      }) as typeof process.stderr.write);
      try {
        await expect(runFromCli(l.parsed, { ...s.deps, runSession })).rejects.toBe(s.stop);
      } finally {
        spy.mockRestore();
      }
      const text = existsSync(l.eventsPath) ? await readFile(l.eventsPath, "utf8") : undefined;
      return { text, said: err.split("\n").find((x) => x.includes("--progress-out file was")) };
    };

    // Red: keep the file.
    test("absent before: removed, said with its path, and a second resume at the same path runs", async () => {
      const l = await layout("last", undefined);
      const first = await end(l);
      expect(first.text).toBeUndefined();
      expect(first.said).toEndWith(`--progress-out file was removed: ${l.eventsPath}`);
      expect((await end(l, true)).text).toContain("stream-started");
    });

    // Red: remove it although it was there.
    test("an empty file of the user's stays, empty", async () => {
      const l = await layout("last", "");
      const r = await end(l);
      expect(r.text).toBe("");
      expect(r.said).toEndWith(`--progress-out file was emptied: ${l.eventsPath}`);
    });

    // Red: follow the link: the log it points to is emptied.
    test("a path that is a link is left alone, with the file it points to", async () => {
      const l = await layout("last", undefined);
      const log = `${l.eventsPath}.log`;
      await writeFile(log, "");
      await symlink(log, l.eventsPath);
      expect(await end(l)).toEqual({ text: expect.stringContaining('"early"'), said: undefined });
    });

    // Red: ask whether the file was there at each attempt: the second one takes the first one's file for the user's.
    test("the second attempt after the serve fallback removes the file that the first one made", async () => {
      const l = await layout("last", undefined);
      const s = spies();
      let attempts = 0;
      const runSession = async (cfg: SessionConfig): Promise<never> => {
        attempts += 1;
        if (attempts > 1) throw s.stop;
        createEmitter(cfg.emit ?? [])({
          type: "stream-started",
          streamSchemaVersion: 1,
          runId: 1,
        });
        throw new AlRunnerV3ServeFallbackWarmupError("T.TestP", "why");
      };
      await expect(runFromCli(l.parsed, { ...s.deps, runSession })).rejects.toBe(s.stop);
      expect([attempts, existsSync(l.eventsPath)]).toEqual([2, false]);
    });

    // Red, one each: forget the run row; forget that it must be a resume; drop the limit to al-runner v3.
    test("with a run row, on a fresh run and on bcdev the file and its events stay, and nothing is said", async () => {
      const kept = { text: expect.stringContaining('"early"'), said: undefined };
      expect(await end(await layout("last", undefined), true)).toEqual(kept);
      expect(await end(await layout(undefined, undefined))).toEqual(kept);
      const l = await layout("last", undefined);
      await writeFile(
        l.parsed.configPath,
        JSON.stringify({
          bcdev: {
            mcpCommand: ["bun", "mcp"],
            server: "https://host",
            serverInstance: "BC",
            company: "CRONUS",
            username: "u",
            password: "p",
            packageCachePath: "/pkg",
            controlSymbolPath: "/lethal-control.app",
          },
        }),
      );
      expect(await end({ ...l, parsed: { ...l.parsed, backendKind: "bcdev" } })).toEqual(kept);
    });
  });

  // Red: refuse on any non-empty file: a fresh run (no resume) over an old file would be refused.
  test("a fresh run over an existing progress-out file still runs (its overwrite is the user's fresh start)", async () => {
    const { parsed } = await layout(undefined, SEGMENT_1);
    const s = spies();
    await expect(runFromCli(parsed, s.deps)).rejects.toBe(s.stop);
    expect(s.calls.runSession).toBe(1);
  });

  test("the check alone: no resume, no path, or no file gives no refusal", () => {
    const size = (n: number | undefined) => () => n;
    expect(
      progressOutResumeProblem({ resume: "last", progressOutPath: "/e" }, size(10)),
    ).toBeInstanceOf(ProgressOutResumeError);
    expect(
      progressOutResumeProblem({ resume: "last", progressOutPath: "/e" }, size(0)),
    ).toBeUndefined();
    expect(
      progressOutResumeProblem({ resume: "last", progressOutPath: "/e" }, size(undefined)),
    ).toBeUndefined();
    expect(progressOutResumeProblem({ progressOutPath: "/e" }, size(10))).toBeUndefined();
    expect(progressOutResumeProblem({ resume: 3 }, size(10))).toBeUndefined();
  });
});
