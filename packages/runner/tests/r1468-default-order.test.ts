// R1468: the last window's order (`costliest-last-window`, R1447) and known hangs (R1463) are the default. Known hangs
// with no setting come from the session's own results store, read softly: no store, or one that does not fit, gives
// one line and no refusal. `off` reads none; an explicit path stays strict. The watch line gives the idle lane
// seconds at the end of each mutant phase.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { UNIT_ORDER_ENV, readUnitOrder } from "../src/al-runner-v3-backend";
import type { RunEvent } from "../src/events";
import {
  KNOWN_HANGS_ENV,
  KNOWN_HANGS_OFF,
  knownHangKey,
  readOwnStoreHangs,
} from "../src/known-hangs";
import { createTailIdleWatch } from "../src/orchestrator";
import { ResultsStore } from "../src/store";
import { cleanRigs, lanesRig } from "./helpers/v3-lanes-rig";
import { cleanSessionRigs, fail, pass, v3SessionRig } from "./helpers/v3-session-rig";

const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "lethal-r1468-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ID = { codeunitName: "Sandbox Logic", operatorName: "lethal.return-value", operatorMajor: 1 };
const FILE = "src/SandboxLogic.Codeunit.al";
const HUNG_KEY = knownHangKey({ ...ID, astHash: "h", procedureName: "P3", ordinal: 0 }, FILE);

/** A store with one run holding one hung mutant; `finished` and `scheme` as given. */
function storeAt(path: string, o: { finished?: boolean; scheme?: number } = {}): void {
  const store = new ResultsStore(path);
  const runId = store.createRun({
    testScope: [],
    projectPath: "/p",
    backend: "al-runner-v3",
    appVersion: "1.0.0.0",
    identityScheme: o.scheme ?? IDENTITY_SCHEME,
    buildSymbols: [],
    coverageMode: "procedure",
  });
  const row = store.recordMutant(runId, {
    mutantCode: "M0",
    astHash: "h",
    codeunitName: ID.codeunitName,
    procedureName: "P3",
    operatorName: ID.operatorName,
    operatorMajor: ID.operatorMajor,
    identityOrdinal: 0,
    file: FILE,
    line: 10,
    verdict: "timeout-killed",
    durationMs: 180_000,
    batchIndex: 0,
  });
  store.recordTestResult(
    runId,
    row,
    "M0",
    { codeunitId: 79100, codeunitName: "Par Tests", method: "T1" },
    "timeout",
    60_000,
  );
  if (o.finished !== false) store.finishRun(runId, { batchCount: 1, baselineGreen: true });
  store.close();
}

describe("R1468: the last window's order is the default", () => {
  test("unset or empty reads costliest-last-window; manifest stays the way to turn it off", () => {
    expect(readUnitOrder(undefined)).toBe("costliest-last-window");
    expect(readUnitOrder("")).toBe("costliest-last-window");
    expect(readUnitOrder("manifest")).toBe("manifest");
  });
});

describe("R1468: readOwnStoreHangs, the session's own store", () => {
  test("no store yet (a first run): no hangs, one line, and no file is made", () => {
    const path = join(scratch(), "lethal.sqlite");
    const r = readOwnStoreHangs(path);
    expect(r.hangs).toBeUndefined();
    expect(r.line).toContain(`own results store ${path}: it does not exist yet (a first run);`);
    expect(r.line).toContain("no verdict depends on it (R1468;");
    expect(existsSync(path)).toBe(false);
  });

  test("a store that does not fit: no hangs and one line naming why, never a refusal", () => {
    const d = scratch();
    const open = join(d, "open.sqlite");
    storeAt(open, { finished: false });
    expect(readOwnStoreHangs(open)).toEqual({
      hangs: undefined,
      line: expect.stringContaining(`${open}: it holds no finished run;`),
    });

    const old = join(d, "old.sqlite");
    storeAt(old, { scheme: 48 });
    expect(readOwnStoreHangs(old).hangs).toBeUndefined();
    expect(readOwnStoreHangs(old).line).toContain("keyed under identity scheme 48");

    const busy = join(d, "busy.sqlite");
    storeAt(busy);
    writeFileSync(`${busy}-wal`, "x"); // a run still writing to it, or one that stopped hard
    expect(readOwnStoreHangs(busy).hangs).toBeUndefined();
    expect(readOwnStoreHangs(busy).line).toContain("a non-empty write-ahead file lies beside it");

    const junk = join(d, "junk.sqlite");
    writeFileSync(junk, "not a database at all, but long enough to look like one".repeat(200));
    expect(readOwnStoreHangs(junk).hangs).toBeUndefined();
    expect(readOwnStoreHangs(junk).line).toMatch(/not a LethAL store|cannot open/);
  });

  test("a store that fits: its last finished run's hangs, and no line", () => {
    const path = join(scratch(), "lethal.sqlite");
    storeAt(path);
    const r = readOwnStoreHangs(path);
    expect(r.line).toBeUndefined();
    expect([...(r.hangs?.byKey ?? [])]).toEqual([[HUNG_KEY, 180_000]]);
    expect(r.hangs?.path).toBe(path);
  });
});

describe("R1468: the source at the backend's construction", () => {
  const envs = [UNIT_ORDER_ENV, KNOWN_HANGS_ENV] as const;
  async function build(
    vals: Partial<Record<(typeof envs)[number], string>>,
    own: string | undefined,
  ): Promise<{ rig: Awaited<ReturnType<typeof lanesRig>>; lines: string[] }> {
    const was = envs.map((k) => process.env[k]);
    for (const k of envs) {
      const v = vals[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rig = await lanesRig({
        lanes: 0,
        ...(own !== undefined ? { knownHangsOwnStore: own } : {}),
      });
      const lines = warn.mock.calls
        .map((c) => String(c[0]))
        .filter((t) => t.includes("known hangs") || t.includes(KNOWN_HANGS_ENV));
      return { rig, lines };
    } finally {
      warn.mockRestore();
      envs.forEach((k, i) => {
        const v = was[i];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      });
    }
  }
  afterEach(cleanRigs);

  test("nothing set: the order is costliest-last-window and the own store's hangs are read, without a line", async () => {
    const path = join(scratch(), "lethal.sqlite");
    storeAt(path);
    const { rig, lines } = await build({}, path);
    expect(rig.b.unitOrder()).toBe("costliest-last-window");
    expect([...(rig.b.knownHangs()?.byKey.keys() ?? [])]).toEqual([HUNG_KEY]);
    expect(lines).toEqual([]);
  });

  test("nothing set, no own store yet: no hangs, exactly one line, and the backend is built", async () => {
    const path = join(scratch(), "lethal.sqlite");
    const { rig, lines } = await build({}, path);
    expect(rig.b.knownHangs()).toBeUndefined();
    expect(lines).toEqual([expect.stringContaining("it does not exist yet (a first run)")]);
  });

  test("nothing set, an own store that does not fit: no hangs, exactly one line, no refusal", async () => {
    const path = join(scratch(), "lethal.sqlite");
    storeAt(path, { finished: false });
    const { rig, lines } = await build({}, path);
    expect(rig.b.knownHangs()).toBeUndefined();
    expect(lines).toEqual([expect.stringContaining("it holds no finished run")]);
  });

  test("off: no hangs and no line, though the own store fits", async () => {
    const path = join(scratch(), "lethal.sqlite");
    storeAt(path);
    const { rig, lines } = await build({ [KNOWN_HANGS_ENV]: KNOWN_HANGS_OFF }, path);
    expect(rig.b.knownHangs()).toBeUndefined();
    expect(lines).toEqual([]);
  });

  test("off with the manifest order: no line either (off is not a store to warn about)", async () => {
    const { rig, lines } = await build(
      { [UNIT_ORDER_ENV]: "manifest", [KNOWN_HANGS_ENV]: KNOWN_HANGS_OFF },
      undefined,
    );
    expect(rig.b.knownHangs()).toBeUndefined();
    expect(lines).toEqual([]);
  });

  test("the manifest order: the own store is not read, and nothing is said", async () => {
    const path = join(scratch(), "lethal.sqlite");
    storeAt(path);
    const { rig, lines } = await build({ [UNIT_ORDER_ENV]: "manifest" }, path);
    expect(rig.b.unitOrder()).toBe("manifest");
    expect(rig.b.knownHangs()).toBeUndefined();
    expect(lines).toEqual([]);
  });

  test("an explicit path stays strict, and wins over the own store", async () => {
    const d = scratch();
    const own = join(d, "lethal.sqlite");
    storeAt(own);
    await expect(build({ [KNOWN_HANGS_ENV]: join(d, "missing.sqlite") }, own)).rejects.toThrow(
      /lethal-v3-known-hangs-refused: .*no such file/,
    );
    const other = join(d, "other.sqlite");
    storeAt(other);
    const { rig } = await build({ [KNOWN_HANGS_ENV]: other }, own);
    expect(rig.b.knownHangs()?.path).toBe(other);
  });
});

describe("R1468: the watch line, idle lane seconds at the end of a mutant phase", () => {
  const ev = (e: Record<string, unknown>): RunEvent => e as unknown as RunEvent;
  const timed = (lane: number) => ev({ type: "serve-request-timed", kind: "live", lane });

  test("the phase's end minus each lane's last timed request, summed; requests before the phase do not count", () => {
    let t = 0;
    const lines: string[] = [];
    const see = createTailIdleWatch(
      () => t,
      (l) => lines.push(l),
    );
    see(timed(3)); // a baseline request, before the phase
    see(ev({ type: "phase-entered", phase: "mutants" }));
    t = 10_000;
    see(timed(0));
    t = 20_000;
    see(timed(1));
    t = 50_000;
    see(timed(0));
    t = 60_000;
    see(ev({ type: "phase-left", phase: "mutants", elapsedMs: 60_000 }));
    expect(lines).toEqual([
      "[lethal] al-runner-v3 idle at the end of the mutant phase of the main session: 50 lane second(s) after the lanes' last requests, over 2 lane(s) (R1468's watch line: two full runs over 600 bring the last window's order back for review)",
    ]);
  });

  test("a phase with no timed request says nothing; each phase is measured on its own", () => {
    let t = 0;
    const lines: string[] = [];
    const see = createTailIdleWatch(
      () => t,
      (l) => lines.push(l),
    );
    see(ev({ type: "phase-entered", phase: "mutants" }));
    see(ev({ type: "phase-left", phase: "mutants", elapsedMs: 0 }));
    expect(lines).toEqual([]);
    see(ev({ type: "phase-entered", phase: "mutants" }));
    t = 1_000;
    see(timed(0));
    t = 4_000;
    see(ev({ type: "phase-left", phase: "mutants", elapsedMs: 4_000 }));
    see(ev({ type: "phase-left", phase: "mutants", elapsedMs: 4_000 })); // a second end alone says nothing
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(": 3 lane second(s) after the lanes' last requests, over 1 lane(s)");
  });

  // lethal-bugs' read: a recheck's nested session prints its own line, so each line names its session.
  for (const [name, nested] of [
    ["the main session", false],
    ["a recheck's nested session", true],
  ] as const)
    test(`a whole session on the real v3 backend prints the line once per mutant phase, naming ${name}`, async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const rig = await v3SessionRig({
          procedures: 2,
          lanes: 2,
          packEntries: 128,
          mutant: (m, cu) => (m === "P1#1" && cu.name.startsWith("A") ? [fail("A1")] : undefined),
          none: (cu) => cu.tests.map(pass),
        });
        await rig.run(nested ? { nestedRecheck: true } : {});
        const timed = rig.events.filter((e) => e.type === "serve-request-timed");
        expect(timed.length).toBeGreaterThan(0); // the premise: the session saw timed requests
        const idle = warn.mock.calls
          .map((c) => String(c[0]))
          .filter((t) => t.includes("idle at the end of the mutant phase"));
        const phases = rig.events.filter((e) => e.type === "phase-left" && e.phase === "mutants");
        expect(idle).toHaveLength(phases.length);
        for (const line of idle)
          expect(line).toStartWith(
            `[lethal] al-runner-v3 idle at the end of the mutant phase of ${name}: `,
          );
        expect(idle[0]).toMatch(
          /: \d+ lane second\(s\) after the lanes' last requests, over [12] lane\(s\) \(R1468's watch line/,
        );
      } finally {
        warn.mockRestore();
        await cleanSessionRigs();
      }
    });
});
