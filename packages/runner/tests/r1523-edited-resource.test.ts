import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { initParser } from "@lethal/engine";
import type { MutantManifest, MutantManifestEntry } from "@lethal/schemata";
import { AlcCompileError, type CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { type BuildInputs, type BuildTools, ownLethal } from "../src/build-inputs";
import type { RunEvent } from "../src/events";
import { runSession } from "../src/orchestrator";
import { ResultsStore, type ResumeInputs } from "../src/store";
import { ONE_SERVER, servesTestApp, testAppJson } from "./helpers/proven-test-app";
import { removeScratchDir } from "./helpers/scratch";

/**
 * R1523: the source hash a carry compares holds the `.al` files and app.json, not the other files the batch compiles
 * with (report layouts, translations, resources). So after an edit of only such a file, a resume carried a kill whose
 * test may pass now: a false kill.
 */

const CODEUNIT_AL = `codeunit 50100 "Reader"
{
    procedure P()
    var
        X: Integer;
        Y: Integer;
    begin
        X := X + 1;
        Y := 5;
    end;
}
`;
const S = 8; // `X := X + 1;`
const LATER = 9; // `Y := 5;`

const TEST_AL = `codeunit 50200 "Reader Tests"
{
    Subtype = Test;

    [Test]
    procedure Reads()
    begin
    end;
}
`;

const APP_JSON = JSON.stringify({
  id: "4a7d1c52-8b8e-4f0e-9f41-3c6b2d1e1523",
  name: "R1523 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 50000, to: 50299 }],
  resourceFolders: ["res"],
});
const FILE = "Reader.Codeunit.al";
const OP = "lethal.remove-assignment";
const selectorIds = { selectorId: 50290, controlId: 50291, tableId: 50292 };

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) removeScratchDir(r);
});

/**
 * The test reads the resource the batch was built with: the mutant on line S makes it fail only while the resource says
 * "strict". `stopAtLater` answers the other mutant without a verdict, so the run stays unfinished and can be resumed.
 */
class ResourceBackend implements ExecutionBackend {
  private active: MutantManifestEntry | null = null;
  private byId = new Map<string, MutantManifestEntry>();
  private resource = "";
  readonly activated: number[] = [];
  /** `data`: the text of a file of the TEST project that the test reads; "strict" there makes the test fail too. */
  constructor(
    private readonly stopAtLater: boolean,
    private readonly data: string,
    private readonly sidecar: string,
    private readonly tools: BuildTools,
    /** Called at every deploy (one a batch), after the batch folder was written. */
    private readonly onDeploy: (nth: number) => void | Promise<void>,
    /** Given: the mutant on line LATER does not compile, and this is called at every compile without a deploy. */
    private readonly breaks?: () => void,
    /** R1526: a DLL that the test calls; "strict" in it makes the test fail on the mutant too. */
    private readonly dll?: string,
  ) {}
  private compile(manifest: MutantManifest): void {
    if (
      this.breaks !== undefined &&
      manifest.mutants.some((m) => m.startLine === LATER && m.operatorName === OP)
    )
      throw new AlcCompileError(`${FILE}(1,1): error AL0118: the mutant does not compile`);
  }
  private deploys = 0;
  private description = "";
  async buildTools(): Promise<BuildTools> {
    return this.tools;
  }
  /** As the al-runner-v3 backend answers it (R886, R1435). */
  async resumeInputs(): Promise<ResumeInputs> {
    return {
      dotnetSidecar: this.sidecar,
      downloadDemoData: true,
      testFiles: { "data.txt": this.data },
      ownFiles: [],
    };
  }
  private readonly testApp = servesTestApp();
  fetchPublishedAppPackage = this.testApp.fetchPublishedAppPackage;
  microsoftMode = this.testApp.microsoftMode;
  installedVersions = this.testApp.installedVersions;
  controlVersion = this.testApp.controlVersion;
  capabilities(): BackendCapabilities {
    return {
      coverage: "procedure",
      deploy: "publish",
      isolation: "session",
      kind: "bcdev",
      authoritative: true,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(instrumentedDir: string): Promise<CompiledArtifact | null> {
    const manifest = JSON.parse(
      await readFile(join(instrumentedDir, "mutant-manifest.json"), "utf8"),
    ) as MutantManifest;
    this.compile(manifest);
    this.byId = new Map(manifest.mutants.map((m) => [m.mutantId, m]));
    this.resource = await readFile(join(instrumentedDir, "res", "rule.txt"), "utf8");
    const app = JSON.parse(await readFile(join(instrumentedDir, "app.json"), "utf8"));
    this.description = app.description ?? "";
    this.deploys += 1;
    await this.onDeploy(this.deploys);
    return null;
  }
  async compileCheck(dir: string): Promise<void> {
    this.breaks?.();
    this.compile(JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")));
  }
  async activate(id: string | null): Promise<void> {
    const m = id === null ? null : this.byId.get(id);
    if (m === undefined) throw new Error(`ResourceBackend: ${id} is not in the deployed manifest`);
    this.active = m;
    if (m !== null && basename(m.file) === FILE) this.activated.push(m.startLine);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    // Fails on any app whose app.json says "red", mutant or not; on one that says "green" it notices the later mutant.
    const readsAppJson = ref.method === "ReadsAppJson";
    const red = readsAppJson && this.description === "red";
    if (this.active === null) {
      return {
        ref,
        outcome: red ? "fail" : "pass",
        durationMs: 5,
        coverage: {
          granularity: "procedure",
          entries: [50100, 50101].map((objectId) => ({
            objectType: "Codeunit",
            objectId,
            procedure: "P",
          })),
        },
      };
    }
    if (this.active.startLine === LATER && this.stopAtLater) {
      return {
        ref,
        outcome: "error",
        durationMs: 5,
        operation: "in-flight-unknown",
        failureMessage: "RunMutant timed out: AbortError",
      };
    }
    const dll = this.dll === undefined ? "" : await readFile(this.dll, "utf8");
    const strict = [this.resource, this.data, this.sidecar, dll].includes("strict");
    const notices = readsAppJson && this.description === "green" && this.active.startLine === LATER;
    const fails = red || notices || (this.active.startLine === S && strict);
    return {
      ref,
      outcome: fails ? "fail" : "pass",
      durationMs: 5,
      ...(fails ? { failureMessage: "killed" } : {}),
      attestation: { observedAny: true, identityMismatch: false },
    };
  }
}

async function world(store = new ResultsStore(":memory:")) {
  const root = await mkdtemp(join(tmpdir(), "lethal-r1523-"));
  roots.push(root);
  const dirs = {
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
    ...ONE_SERVER,
  };
  await Bun.write(join(dirs.projectDir, "app.json"), APP_JSON);
  await Bun.write(join(dirs.projectDir, FILE), CODEUNIT_AL);
  await Bun.write(join(dirs.testDir, "Reader.Codeunit.al"), TEST_AL);
  await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
  const events: RunEvent[] = [];
  const run = async (
    resource: string,
    stopAtLater: boolean,
    extra: object = {},
    test: {
      data?: string;
      sidecar?: string;
      tools?: BuildTools;
      onDeploy?: (nth: number) => void | Promise<void>;
      breaks?: () => void;
      dll?: string;
    } = {},
  ) => {
    await Bun.write(join(dirs.projectDir, "res", "rule.txt"), resource);
    const backend = new ResourceBackend(
      stopAtLater,
      test.data ?? "lax",
      test.sidecar ?? "none",
      test.tools ?? {},
      test.onDeploy ?? (() => {}),
      test.breaks,
      test.dll,
    );
    events.length = 0;
    const emit = [(e: RunEvent) => events.push(e)];
    const report = await runSession({ backend, store, ...dirs, selectorIds, emit, ...extra });
    const verdictAt = (line: number) => {
      const at = report.mutants.filter(
        (m) => m.operatorName === OP && basename(m.file) === FILE && m.line === line,
      );
      expect(at).toHaveLength(1);
      return at[0]?.verdict;
    };
    later = verdictAt(LATER);
    return { verdict: verdictAt(S), ran: backend.activated.includes(S) };
  };
  let later: string | undefined;
  return Object.assign(run, {
    dirs,
    store,
    /** The last run's verdict on the other mutant. */
    later: () => later,
    /** The last run's warnings with this code. */
    warned: (code: string) =>
      events.flatMap((e) => (e.type === "warning" && e.code === code ? [e.message] : [])),
    /** Changes what run `id` recorded it was built with. */
    recorded: (id: number, over: Partial<BuildInputs>) => {
      const was = store.getRun(id)?.buildInputs;
      if (was == null) throw new Error(`run ${id} recorded no build inputs`);
      store.setBuildInputs(id, { ...was, ...over });
    },
  });
}

describe("R1523: an edited resource is an edit of what is compiled", () => {
  beforeAll(async () => {
    await initParser();
  });

  test("control: a fresh run on the edited resource says survived", async () => {
    const run = await world();
    expect(await run("lax", false)).toEqual({ verdict: "survived", ran: true });
  });

  test("resume: a kill measured with the old resource is measured again", async () => {
    const run = await world();
    expect(await run("strict", true)).toEqual({ verdict: "killed", ran: true });
    expect(await run("lax", false, { resume: "last" })).toEqual({ verdict: "survived", ran: true });
  });

  test("control: with the resource unchanged the kill is carried", async () => {
    const run = await world();
    expect(await run("strict", true)).toEqual({ verdict: "killed", ran: true });
    expect(await run("strict", false, { resume: "last" })).toEqual({
      verdict: "killed",
      ran: false,
    });
  });
});

describe("R1523: a resume after an edit", () => {
  const resume = { resume: "last" };

  test("a survivor is still carried over a changed resource, and the warning names the file", async () => {
    const run = await world();
    expect(await run("lax", true)).toEqual({ verdict: "survived", ran: true });
    expect(await run("strict", false, resume)).toEqual({ verdict: "survived", ran: false });
    const [said, ...more] = run.warned("resume-source-changed");
    expect(more).toEqual([]);
    expect(said).toContain("not known: res/rule.txt (changed).");
  });

  test("the end says what became of the kills that were measured again", async () => {
    const run = await world();
    await run("strict", true);
    await run("strict again", false, resume);
    expect(run.warned("resume-kills-measured-again")).toEqual([
      expect.stringContaining("3 kill(s) of run 1 were measured again"), // three operators on the line
    ]);
    expect(run.warned("resume-kills-measured-again")[0]).toContain("0 killed again, 3 survived");
  });

  // One rule, no list of exceptions: what a batch copies counts. A run's own outputs are not copied into its batches.
  test("this run's own output is no edit; any other new file is, an earlier run's output and a log too", async () => {
    for (const [name, own] of [
      ["report.json", true],
      ["report.json", false],
      ["build.log", false],
      ["README.md", false],
    ] as const) {
      const run = await world();
      const file = join(run.dirs.projectDir, name);
      const outputs = { excludeOutputs: [join(run.dirs.projectDir, "report.json")] };
      await run("strict", true, outputs);
      await Bun.write(file, "text");
      expect(await run("strict", false, { ...resume, ...(own ? outputs : {}) })).toEqual({
        verdict: "killed",
        ran: !own,
      });
    }
  });

  test("a resource that an earlier run named as its output by mistake: a later edit of it still counts", async () => {
    const run = await world();
    const other = join(run.dirs.projectDir, "res", "other.txt");
    await Bun.write(other, "first");
    await run("strict", true, { excludeOutputs: [other] });
    await run("strict", true);
    await Bun.write(other, "edited");
    expect(await run("strict", false, { resume: 2, retryStranded: true })).toEqual({
      verdict: "killed",
      ran: true,
    });
  });

  test("the stored baseline is reused only with the same resource", async () => {
    for (const [now, reused] of [
      ["lax", 1],
      ["lax again", 0],
    ] as const) {
      const run = await world();
      await run("lax", true);
      await run(now, false, { ...resume, retryStranded: true });
      expect(run.warned("resume-baseline-reused")).toHaveLength(reused);
    }
  });

  // Over three runs: run 2 copies run 1's survivor over the edit, so run 3 has run 2's files but not run 1's.
  test("a survivor copied over an edit is still named one run later", async () => {
    const run = await world();
    await run("lax", true);
    expect(await run("lax again", false, { ...resume, retryStranded: true })).toEqual({
      verdict: "survived",
      ran: false,
    });
    run.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 2"); // as if it died at its very end
    expect(await run("lax again", false, resume)).toEqual({ verdict: "survived", ran: false });
    expect(run.warned("resume-source-changed")).toHaveLength(1);
  });

  // The batch's hash holds its `.al` files only, so an edit of app.json alone matched the old baseline. A test that was
  // red there and is green now was then never tried: a false survivor. A test that is red now was still tried: no false
  // kill, because a kill is confirmed without the mutant, but the mutant ended as `error`.
  for (const [then, now, verdict] of [
    ["red", "green", "killed"],
    ["green", "red", "survived"],
  ] as const) {
    test(`an edit of app.json alone, a test ${then} then and ${now} now: the baseline is measured again`, async () => {
      const run = await world();
      const appJson = (description: string) =>
        Bun.write(
          join(run.dirs.projectDir, "app.json"),
          JSON.stringify({ ...JSON.parse(APP_JSON), description }),
        );
      await Bun.write(
        join(run.dirs.testDir, "Reader.Codeunit.al"),
        TEST_AL.replace(
          "    end;\n}",
          "    end;\n\n    [Test]\n    procedure ReadsAppJson()\n    begin\n    end;\n}",
        ),
      );
      await appJson(then);
      await run("lax", true);
      await appJson(now);
      await run("lax", false, { ...resume, retryStranded: true, acceptBaselineDrift: true });
      expect(run.later()).toBe(verdict);
    });
  }
});

describe("R1523: another LethAL, compiler or client driver", () => {
  const resume = { resume: "last" };
  const skip = { skipKnownSurvivors: true };
  const OTHER = "f".repeat(64);

  test("another LethAL: a resume stops and names the way on; nothing is run", async () => {
    const run = await world();
    await run("strict", true);
    run.recorded(1, { lethal: OTHER });
    for (const how of [resume, { resume: 1 }]) {
      const said = await run("strict", false, how).then(
        () => "",
        (e: Error) => e.message,
      );
      expect(said).toContain("another LethAL");
      expect(said).toContain("ffffffffffff");
      expect(said).toContain("--resume-run 1");
      expect(said).toContain("Drop the resume flag");
    }
  });

  test("a run that recorded nothing (from before R1523) is refused too", async () => {
    const run = await world();
    await run("strict", true);
    run.store.db.run("UPDATE runs SET build_inputs = NULL WHERE id = 1");
    for (const how of [resume, { resume: 1 }])
      await expect(run("strict", false, how)).rejects.toThrow("before R1523");
  });

  test("a finished run that recorded nothing: history skips nothing and says so", async () => {
    const run = await world();
    await run("lax", false);
    run.store.db.run("UPDATE runs SET build_inputs = NULL WHERE id = 1");
    expect(await run("lax", false, skip)).toEqual({ verdict: "survived", ran: true });
    expect(run.warned("history-backend-build-changed")).toEqual([
      expect.stringContaining("before R1523"),
    ]);
  });

  test("another client driver: a resume stops", async () => {
    const run = await world();
    await run("strict", true, {}, { tools: { clientDriver: "driver-1" } });
    await expect(
      run("strict", false, resume, { tools: { clientDriver: "driver-2" } }),
    ).rejects.toThrow("client driver");
  });

  test("R1546: another company: a resume stops and names both; the same one carries", async () => {
    const run = await world();
    const inA = { tools: { company: "A" } };
    await run("strict", true, {}, inA);
    for (const how of [resume, { resume: 1 }]) {
      const said = await run("strict", false, how, { tools: { company: "B" } }).then(
        () => "",
        (e: Error) => e.message,
      );
      expect(said).toContain('its company: "A", now "B"');
      expect(said).toContain("none of its verdicts is carried");
    }
    expect(await run("strict", false, resume, inA)).toEqual({ verdict: "killed", ran: false });
  });

  test("R1546: an unfinished run in B behind one in A: --resume in A stops at B's and names the way, which works", async () => {
    const run = await world();
    const [inA, inB] = [{ tools: { company: "A" } }, { tools: { company: "B" } }];
    await run("strict", true, {}, inA);
    await run("strict", true, {}, inB);
    await expect(run("strict", false, resume, inA)).rejects.toThrow(
      "An older unfinished run made in this session's company can be resumed by its number (--resume-run <id>).",
    );
    expect(await run("strict", false, { resume: 1 }, inA)).toEqual({
      verdict: "killed",
      ran: false,
    });
  });

  test("R1546: a run without a recorded company: a resume stops and says so", async () => {
    const run = await world();
    await run("strict", true);
    await expect(run("strict", false, resume, { tools: { company: "B" } })).rejects.toThrow(
      'its company: not recorded, now "B"',
    );
  });

  test("R1546: another company: history skips nothing and says so; the same one skips", async () => {
    const run = await world();
    const inA = { tools: { company: "A" } };
    await run("lax", false, {}, inA);
    expect(await run("lax", false, skip, inA)).toEqual({ verdict: "known-survivor", ran: false });
    expect(await run("lax", false, skip, { tools: { company: "B" } })).toEqual({
      verdict: "survived",
      ran: true,
    });
    expect(run.warned("history-backend-build-changed")).toEqual([
      expect.stringContaining('its company: "A", now "B"'),
    ]);
  });

  test("R1546: another company: a stored baseline is not reused; the same one is", async () => {
    for (const [company, notReused] of [
      ["A", 0],
      ["B", 1],
    ] as const) {
      const run = await world();
      await run("strict", true, {}, { tools: { company: "A" } });
      // A resume in B stops before any baseline, so the run's own refusal is made to pass: only the snapshot's is left.
      const lend = run.store.runMayLend.bind(run.store);
      run.store.runMayLend = (row, session, ctx) =>
        ctx.site === "snapshot" ? lend(row, session, ctx) : undefined;
      await run("strict", false, resume, { tools: { company } });
      const said = run.warned("snapshot-backend-build-changed");
      expect(said).toHaveLength(notReused);
      for (const s of said) expect(s).toContain('its company: "A", now "B"');
      expect(run.warned("resume-baseline-reused")).toHaveLength(1 - notReused);
    }
  });

  test("another LethAL: history skips nothing and says so", async () => {
    const run = await world();
    await run("lax", false);
    run.recorded(1, { lethal: OTHER });
    expect(await run("lax", false, skip)).toEqual({ verdict: "survived", ran: true });
    expect(run.warned("history-backend-build-changed")).toEqual([
      expect.stringContaining("another LethAL"),
    ]);
  });

  test("another compiler: a resume goes on, takes nothing over, and says so by name", async () => {
    for (const before of ["18.1.1", null]) {
      for (const [resource, verdict] of [
        ["strict", "killed"],
        ["lax", "survived"],
      ] as const) {
        const run = await world();
        await run(resource, true, {}, { tools: { alc: before } });
        const again = await run(resource, false, resume, { tools: { alc: "18.1.2" } });
        expect(again).toEqual({ verdict, ran: true });
        expect(run.later()).toBe("survived");
        const [said, ...more] = run.warned("resume-other-build");
        expect(more).toEqual([]);
        expect(said).toContain(before ?? "not known");
        expect(said).toContain("18.1.2");
        // Only a known compiler can be put back.
        for (const advice of ['"alcPath"', "--resume-run 1"])
          expect(said?.includes(advice)).toBe(before !== null);
        expect(run.warned("resume-baseline-reused")).toEqual([]);
        expect(run.store.db.query("SELECT resumed_from AS r FROM runs WHERE id = 2").get()).toEqual(
          { r: null },
        );
      }
    }
  });

  test("control: the same compiler carries", async () => {
    const run = await world();
    const tools = { alc: "18.1.1" };
    await run("strict", true, {}, { tools });
    expect(await run("strict", false, resume, { tools })).toEqual({
      verdict: "killed",
      ran: false,
    });
  });

  test("another compiler: history skips nothing", async () => {
    const run = await world();
    await run("lax", false, {}, { tools: { alc: "18.1.1" } });
    expect(await run("lax", false, skip, { tools: { alc: "18.1.2" } })).toEqual({
      verdict: "survived",
      ran: true,
    });
  });

  test("another least time for a mutant: an ordinary kill is carried", async () => {
    const run = await world();
    await run("strict", true);
    expect(await run("strict", false, { ...resume, mutantTimeoutMs: 1000 })).toEqual({
      verdict: "killed",
      ran: false,
    });
  });

  test("another least time for a mutant: one stopped for time is measured again", async () => {
    for (const [mutantTimeoutMs, ran] of [
      [1000, false],
      [2000, true],
    ] as const) {
      const run = await world();
      await run("strict", true, { mutantTimeoutMs: 1000 });
      run.store.db.run("UPDATE mutants SET verdict = 'timeout-killed' WHERE verdict = 'killed'");
      const again = { ...resume, stopHungSessions: true, mutantTimeoutMs };
      expect(await run("strict", false, again)).toEqual({
        verdict: ran ? "killed" : "timeout-killed",
        ran,
      });
    }
  });
});

describe("R1523: a store the LethAL before it wrote", () => {
  async function oldStore(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "lethal-r1523-old-"));
    roots.push(root);
    const path = join(root, "lethal.sqlite");
    const db = new Database(path);
    db.exec(await readFile(join(import.meta.dir, "fixtures/r1523/store-before.sql"), "utf8"));
    db.close();
    return path;
  }

  // The read-only queries over the same file: scripts/store-query.test.ts.
  test("LethAL opens it: every row is there, and what it was built with is not known", async () => {
    const store = new ResultsStore(await oldStore());
    expect(store.getRun(1)?.buildInputs).toBeNull();
    expect(store.db.query("SELECT COUNT(*) AS n FROM mutants").get()).toEqual({ n: 6 });
    store.close();
  });

  // The old run measured the very files `world` writes, so only the missing record can stop the reuse.
  test("it lends nothing: history runs every survivor again, a resume is refused with the way on", async () => {
    const store = new ResultsStore(await oldStore());
    const run = await world(store);
    await run("strict", true); // run 2, for this folder's config fingerprint and server; never finished, so history skips it
    const here = (finished: string) =>
      store.db.run(
        `UPDATE runs SET project_path = ?, finished_at = ${finished}, (config_fingerprint, resource_key) = (SELECT config_fingerprint, resource_key FROM runs WHERE id = 2) WHERE id = 1`,
        [run.dirs.projectDir],
      );
    here("NULL");
    const refused = run("strict", false, { resume: 1 });
    await expect(refused).rejects.toThrow("did not record which LethAL made it");
    await expect(refused).rejects.toThrow("Drop the resume flag to run from scratch");
    here("started_at");
    await run("strict", false, { skipKnownSurvivors: true });
    expect(run.later()).toBe("survived"); // not `known-survivor`
    expect(run.warned("history-backend-build-changed")).toEqual([
      expect.stringContaining("did not record which LethAL made it"),
    ]);
    store.close();
  });
});

describe("R1523: a file edited while the run is on", () => {
  // The second file makes a second batch. The run dies in it, right after its files were read: nothing it would do at
  // its end can help, so the mark must be in the store already.
  test("the run dies in the next batch: its kills are measured again, even with the first text back", async () => {
    const run = await world();
    await Bun.write(
      join(run.dirs.projectDir, "Second.Codeunit.al"),
      CODEUNIT_AL.replace('50100 "Reader"', '50101 "Second"'),
    );
    const rule = join(run.dirs.projectDir, "res", "rule.txt");
    const dies = run(
      "strict",
      false,
      { maxGuardsPerBatch: 1 },
      {
        onDeploy: async (nth) => {
          if (nth === 1) await Bun.write(rule, "lax");
          else throw new Error("the process dies here");
        },
      },
    );
    await expect(dies).rejects.toThrow("the process dies here");
    expect(run.store.getRun(1)?.buildInputs?.appFiles).toBeNull();
    const warned = run.warned("build-inputs-changed-during-run");
    expect(warned).toEqual([expect.stringContaining("res/rule.txt")]);
    expect(warned[0]).toContain("`lethal verify` refuses this run (R1542)");
    const again = await run("strict", false, { resume: "last", maxGuardsPerBatch: 1 });
    expect(again).toEqual({ verdict: "killed", ran: true });
  });

  async function twoBatches() {
    const run = await world();
    await Bun.write(
      join(run.dirs.projectDir, "Second.Codeunit.al"),
      CODEUNIT_AL.replace('50100 "Reader"', '50101 "Second"'),
    );
    return run;
  }

  test("LethAL's own files change during the run: it says so, and nothing can resume it", async () => {
    const run = await twoBatches();
    let changed = false;
    const lethalWatch = { sha256: "a".repeat(64), unchanged: () => !changed };
    const dies = run(
      "strict",
      false,
      { maxGuardsPerBatch: 1, lethalWatch },
      {
        onDeploy: (nth) => {
          if (nth === 2) throw new Error("the process dies here");
          changed = true;
        },
      },
    );
    await expect(dies).rejects.toThrow("the process dies here");
    expect(run.store.getRun(1)?.buildInputs?.lethal).toBeNull();
    const warned = run.warned("build-inputs-changed-during-run");
    expect(warned).toEqual([expect.stringContaining("LethAL's own files changed during this run")]);
    // The app's files are still known, so verify can use this run.
    expect(run.store.getRun(1)?.buildInputs?.appFiles).not.toBeNull();
    expect(warned[0]).not.toContain("lethal verify");
    const said = await run("strict", false, { resume: "last", maxGuardsPerBatch: 1 }).then(
      () => "",
      (e: Error) => e.message,
    );
    expect(said).toContain("LethAL's own files changed while run 1 was measured");
    expect(said).not.toContain("--resume-run");
  });

  test("the compiler is updated in place during the run: nothing is taken over from it", async () => {
    const run = await twoBatches();
    const tools: { alc: string } = { alc: "18.1.1" };
    const dies = run(
      "strict",
      false,
      { maxGuardsPerBatch: 1 },
      {
        tools,
        onDeploy: (nth) => {
          if (nth === 2) throw new Error("the process dies here");
          tools.alc = "18.1.2";
        },
      },
    );
    await expect(dies).rejects.toThrow("the process dies here");
    expect(run.warned("build-inputs-changed-during-run")).toEqual([
      expect.stringContaining("the AL compiler (18.1.1, now 18.1.2)"),
    ]);
    for (const alc of ["18.1.1", "18.1.2"]) {
      const again = { resume: 1, maxGuardsPerBatch: 1 };
      expect(await run("strict", false, again, { tools: { alc } })).toEqual({
        verdict: "killed",
        ran: true,
      });
      expect(run.warned("resume-other-build")).toHaveLength(1);
    }
  });

  test("the client driver is replaced between two batches: nothing can resume the run, with either driver", async () => {
    const run = await twoBatches();
    const tools = { clientDriver: "driver-1" };
    const dies = run(
      "strict",
      false,
      { maxGuardsPerBatch: 1 },
      {
        tools,
        onDeploy: (nth) => {
          if (nth === 2) throw new Error("the process dies here");
          tools.clientDriver = "driver-2";
        },
      },
    );
    await expect(dies).rejects.toThrow("the process dies here");
    expect(run.store.getRun(1)?.buildInputs?.clientDriver).toBeNull();
    const [warned, ...more] = run.warned("build-inputs-changed-during-run");
    expect(more).toEqual([]);
    expect(warned).toContain("the client driver changed during this run");
    expect(warned).toContain("it cannot be resumed");
    for (const clientDriver of ["driver-1", "driver-2"])
      await expect(
        run("strict", false, { resume: "last", maxGuardsPerBatch: 1 }, { tools: { clientDriver } }),
      ).rejects.toThrow("another client driver, or that is not known");
  });

  // The run that is itself a resume. The change comes while batch 1 is built: another compiler or LethAL may have built it,
  // so it carries nothing; of an edited file it has the old text, so only batch 2 carries nothing.
  for (const [what, carried] of [
    ["nothing", 2],
    ["the resource", 1],
    ["the compiler", 0],
    ["LethAL", 0],
    ["the client driver", 0],
  ] as const) {
    test(`${what} changes during a RESUMED run: ${carried} of 2 batches carry their survivors`, async () => {
      const run = await twoBatches();
      const tools = { alc: "18.1.1", clientDriver: "driver-1" };
      let lethalChanged = false;
      await run("lax", false, { maxGuardsPerBatch: 1 }, { tools });
      run.store.db.run("UPDATE runs SET finished_at = NULL"); // as if it died at its very end
      const objects = () =>
        run.store.db
          .query(
            "SELECT COUNT(DISTINCT file) AS n FROM mutants WHERE run_id = 2 AND verdict = 'survived' AND carried = 1",
          )
          .get();
      await run(
        "lax",
        false,
        {
          resume: 1,
          maxGuardsPerBatch: 1,
          lethalWatch: { sha256: ownLethal().sha256, unchanged: () => !lethalChanged },
        },
        {
          tools,
          onDeploy: async (nth) => {
            if (nth !== 1) return;
            if (what === "the compiler") tools.alc = "18.1.2";
            if (what === "LethAL") lethalChanged = true;
            if (what === "the client driver") tools.clientDriver = "driver-2";
            if (what === "the resource")
              await Bun.write(join(run.dirs.projectDir, "res", "rule.txt"), "lax again");
          },
        },
      );
      expect(objects()).toEqual({ n: carried });
      const said = run.warned("resume-recorded-not-carried");
      expect(said).toHaveLength(2 - carried);
      for (const s of said) expect(s).toContain("changed-during-run");
      expect(run.warned("build-inputs-changed-during-run")).toHaveLength(carried === 2 ? 0 : 1);
    });
  }

  // The survivors history may lend are read before the build. This batch is built twice, with the change in between.
  for (const changes of [false, true]) {
    test(`history, a batch built again without a breaking mutant, the compiler ${changes ? "replaced in between: the survivor is measured" : "the same: the survivor is skipped"}`, async () => {
      const run = await world();
      const tools: { alc: string } = { alc: "18.1.1" };
      await run("lax", false, {}, { tools });
      const again = await run(
        "lax",
        false,
        { skipKnownSurvivors: true },
        {
          tools,
          breaks: () => {
            if (changes) tools.alc = "18.1.2";
          },
        },
      );
      expect(run.later()).toBe("error"); // the mutant that does not compile
      expect(again).toEqual(
        changes ? { verdict: "survived", ran: true } : { verdict: "known-survivor", ran: false },
      );
    });
  }

  test("the compiler gives no version once: no change", async () => {
    const run = await twoBatches();
    let failNext = false;
    const tools = {
      get alc() {
        const failed = failNext;
        failNext = false;
        return failed ? null : "18.1.1";
      },
    };
    await run(
      "strict",
      false,
      { maxGuardsPerBatch: 1 },
      {
        tools,
        onDeploy: () => {
          failNext = true;
        },
      },
    );
    expect(run.warned("build-inputs-changed-during-run")).toEqual([]);
  });

  test("control: without the edit the same death leaves the kill to be carried", async () => {
    const run = await world();
    await Bun.write(
      join(run.dirs.projectDir, "Second.Codeunit.al"),
      CODEUNIT_AL.replace('50100 "Reader"', '50101 "Second"'),
    );
    const dies = run(
      "strict",
      false,
      { maxGuardsPerBatch: 1 },
      {
        onDeploy: (nth) => {
          if (nth === 2) throw new Error("the process dies here");
        },
      },
    );
    await expect(dies).rejects.toThrow("the process dies here");
    const again = await run("strict", false, { resume: "last", maxGuardsPerBatch: 1 });
    expect(again).toEqual({ verdict: "killed", ran: false });
  });
});

describe("R1526: a .NET DLL replaced in an assembly probing folder", () => {
  beforeAll(async () => {
    await initParser();
  });
  const skip = { skipKnownSurvivors: true };

  /** The project's DLL in its own folder, a second folder, and `go`: one run whose test calls that DLL. */
  async function dllWorld() {
    const run = await world();
    const net = join(run.dirs.projectDir, "..", "netpackages");
    const second = join(run.dirs.projectDir, "..", "second");
    const dll = join(net, "Calc.dll");
    await mkdir(second, { recursive: true });
    const go = (stopAtLater: boolean, extra: object = {}, more: object = {}) =>
      run("lax", stopAtLater, { assemblyProbingPaths: [net, second], ...extra }, { dll, ...more });
    return { run, net, second, dll, go };
  }

  // Red on master: both flags take the old verdict over.
  test("resume: a kill and a survivor measured with the old DLL are measured again, by --resume and --resume-run", async () => {
    for (const resume of ["last", 1])
      for (const [was, now, verdict] of [
        ["strict", "lax!!!", "survived"],
        ["lax!!!", "strict", "killed"],
      ] as const) {
        const { run, dll, go } = await dllWorld();
        await Bun.write(dll, was);
        await go(true);
        await Bun.write(dll, now);
        expect(await go(false, { resume })).toEqual({ verdict, ran: true });
        const [said, ...more] = run.warned("resume-other-build");
        expect(more).toEqual([]);
        expect(said).toContain("assembly probing folders");
        expect(said).toContain("--resume-run 1");
        expect(run.warned("resume-baseline-reused")).toEqual([]);
      }
  });

  test("history: a survivor measured with the old DLL is measured again", async () => {
    const { dll, go } = await dllWorld();
    await Bun.write(dll, "lax!!!");
    expect(await go(false)).toEqual({ verdict: "survived", ran: true });
    expect(await go(false, skip)).toEqual({ verdict: "known-survivor", ran: false }); // control
    await Bun.write(dll, "strict");
    expect(await go(false, skip)).toEqual({ verdict: "killed", ran: true });
  });

  test("the size and the date say nothing, and the same DLL copied again is no change", async () => {
    const at = new Date("2026-01-02T03:04:05Z");
    for (const [now, ran] of [
      ["strict", false],
      ["lax!!!", true],
    ] as const) {
      const { dll, go } = await dllWorld();
      await Bun.write(dll, "strict");
      await utimes(dll, at, at);
      await go(true);
      await rm(dll);
      await Bun.write(dll, now);
      if (ran) await utimes(dll, at, at);
      expect((await go(false, { resume: "last" })).ran).toBe(ran);
    }
  });

  test("a file in a subfolder, a new one, one that is gone or moved to the next folder counts; a log or a .pdb does not", async () => {
    type Dirs = { net: string; second: string };
    const cases: readonly [string, boolean, (d: Dirs) => Promise<unknown>][] = [
      ["in a subfolder", true, (d) => Bun.write(join(d.net, "sub", "Deep.dll"), "2")],
      ["a new native library", true, (d) => Bun.write(join(d.net, "libcalc.so"), "1")],
      ["a new .json", true, (d) => Bun.write(join(d.net, "Calc.deps.json"), "{}")],
      ["gone", true, (d) => rm(join(d.net, "sub", "Deep.dll"))],
      ["moved", true, (d) => rename(join(d.net, "sub", "Deep.dll"), join(d.second, "Deep.dll"))],
      ["a log", false, (d) => Bun.write(join(d.net, "build.LOG"), "1")],
      ["a .pdb", false, (d) => Bun.write(join(d.net, "Calc.pdb"), "2")],
      ["LethAL's own output", false, (d) => Bun.write(join(d.net, "report.json"), "2")],
    ];
    for (const [what, ran, change] of cases) {
      const w = await dllWorld();
      const outputs = { excludeOutputs: [join(w.net, "report.json")] };
      await Bun.write(w.dll, "strict");
      await Bun.write(join(w.net, "sub", "Deep.dll"), "1");
      await Bun.write(join(w.net, "Calc.pdb"), "1");
      await go2(w, true, outputs);
      await change(w);
      expect([what, (await go2(w, false, { ...outputs, resume: "last" })).ran]).toEqual([
        what,
        ran,
      ]);
    }
  });
  const go2 = (w: Awaited<ReturnType<typeof dllWorld>>, stopAtLater: boolean, extra: object) =>
    w.go(stopAtLater, extra);

  test("not known, or known on one side only: nothing is taken over", async () => {
    // A link to a folder is not followed, so the content is not known: the run says so, and lends and takes nothing.
    const linked = await dllWorld();
    await Bun.write(linked.dll, "strict");
    await symlink(linked.second, join(linked.net, "linked"), "junction");
    await linked.go(true);
    expect(linked.run.warned("assembly-folders-not-known")).toHaveLength(1);
    expect(linked.run.store.getRun(1)?.buildInputs?.assemblies).toBeNull();
    expect((await linked.go(false, { resume: "last" })).ran).toBe(true);

    // Run 1 as a LethAL from before R1526 left it, then as one whose folders were not known.
    for (const assemblies of [undefined, null]) {
      const { run, dll, go } = await dllWorld();
      await Bun.write(dll, "strict");
      await go(true);
      run.store.db.run(
        assemblies === null
          ? "UPDATE runs SET build_inputs = json_set(build_inputs, '$.assemblies', null) WHERE id = 1"
          : "UPDATE runs SET build_inputs = json_remove(build_inputs, '$.assemblies') WHERE id = 1",
      );
      expect(run.store.getRun(1)?.buildInputs?.assemblies).toBe(assemblies);
      expect((await go(false, { resume: "last" })).ran).toBe(true);
      expect(run.warned("resume-other-build")[0]).toContain("not known");
      expect(run.warned("resume-other-build")[0]).not.toContain("--resume-run 1");
    }
  });

  test("control: a project without such a folder records nothing and carries as before", async () => {
    const run = await world();
    await run("strict", true);
    expect(run.store.getRun(1)?.buildInputs).not.toHaveProperty("assemblies");
    expect((await run("strict", false, { resume: "last" })).ran).toBe(false);
  });

  // bcdev: the folders are the session's own check, and the run goes on.
  test("replaced during a run: said by file, nothing taken over from then on, and a later resume starts from scratch", async () => {
    const { run, dll, go } = await dllWorld();
    await Bun.write(
      join(run.dirs.projectDir, "Second.Codeunit.al"),
      CODEUNIT_AL.replace('50100 "Reader"', '50101 "Second"'),
    );
    await Bun.write(dll, "strict");
    const dies = go(
      false,
      { maxGuardsPerBatch: 1 },
      {
        onDeploy: async (nth: number) => {
          if (nth === 2) throw new Error("the process dies here");
          await Bun.write(dll, "lax!!!");
        },
      },
    );
    await expect(dies).rejects.toThrow("the process dies here");
    expect(run.store.getRun(1)?.buildInputs?.assemblies).toBeNull();
    expect(run.warned("build-inputs-changed-during-run")).toEqual([
      expect.stringContaining("Calc.dll (changed)"),
    ]);
    for (const text of ["strict", "lax!!!"]) {
      await Bun.write(dll, text);
      const again = await go(false, { resume: 1, maxGuardsPerBatch: 1 });
      expect(again).toEqual({ verdict: text === "strict" ? "killed" : "survived", ran: true });
      expect(run.warned("resume-other-build")).toHaveLength(1);
    }
  });
});

describe("R1523: history lends nothing across a change of the test project's other files or the .NET helper", () => {
  const skip = { skipKnownSurvivors: true };

  test("control: with nothing changed the survivor is skipped", async () => {
    const run = await world();
    expect(await run("lax", false)).toEqual({ verdict: "survived", ran: true });
    expect(await run("lax", false, skip)).toEqual({ verdict: "known-survivor", ran: false });
  });

  test("another data file of the test project: the survivor is measured again", async () => {
    const run = await world();
    expect(await run("lax", false)).toEqual({ verdict: "survived", ran: true });
    expect(await run("lax", false, skip, { data: "strict" })).toEqual({
      verdict: "killed",
      ran: true,
    });
  });

  test("another .NET helper: the survivor is measured again", async () => {
    const run = await world();
    expect(await run("lax", false)).toEqual({ verdict: "survived", ran: true });
    expect(await run("lax", false, skip, { sidecar: "strict" })).toEqual({
      verdict: "killed",
      ran: true,
    });
  });

  test("R1547: the warning names what changed; a run that did not record the files or the settings lends nothing", async () => {
    const was = "json_set(resume_inputs,";
    for (const [stored, named] of [
      [`${was} '$.testFiles', json('{"data.txt":"old"}'))`, "data.txt (changed)"],
      [
        `${was} '$.downloadDemoData', json('false'))`,
        "downloadDemoData changed from false to true",
      ],
      ["json_remove(resume_inputs, '$.testFiles')", "did not record the files of the test project"],
      ["NULL", "did not record its al-runner-v3 settings"],
    ] as const) {
      const run = await world();
      await run("lax", false);
      run.store.db.run(`UPDATE runs SET resume_inputs = ${stored} WHERE id = 1`);
      expect(await run("lax", false, skip)).toEqual({ verdict: "survived", ran: true });
      expect(run.warned("history-backend-build-changed")).toEqual([expect.stringContaining(named)]);
    }
  });
});
