// PR-281 (docs/superpowers/specs/2026-11-21-pr281-costliest-first.md): the split queue hands out the costliest
// procedure scope first (LETHAL_V3_UNIT_ORDER=manifest keeps the manifest order), the daemon-churn guard counts
// from a lane's last FINISHED mutant, and the session-first warm-up's mode comes from the batch's manifest-first
// mutant. Call counters on stateful fakes only; never a clock.
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import { ownTimeout } from "@lethal/engine/own-timeout";
import {
  EARLY_LAST_BLOCKS_ENV,
  REACH_PRUNE_ENV,
  UNIT_ORDER_ENV,
  type V3DaemonClose,
  readEarlyLastBlocks,
  readUnitOrder,
} from "../src/al-runner-v3-backend";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import type { RunEvent } from "../src/events";
import { type KnownHangs, knownHangKey } from "../src/known-hangs";
import { type SessionConfig, runSession } from "../src/orchestrator";
import { type V3UnitOrder, orderUnitsCostliestFirst } from "../src/parallel-queue";
import type { SessionReport } from "../src/report";
import { ResultsStore } from "../src/store";
import { removeScratchDirs } from "./helpers/scratch";
import { A, B, CU, TIMEOUT_1S, cleanRigs, laneBaseline, lanesRig } from "./helpers/v3-lanes-rig";

const ticks = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

describe("PR-281: orderUnitsCostliestFirst (pure)", () => {
  type U = { id: string; w: number; c: number; mutants: string[] };
  const u = (id: string, w: number, c: number): U => ({
    id,
    w,
    c,
    mutants: [`${id}-1`, `${id}-2`],
  });
  const order = (units: readonly U[]) =>
    orderUnitsCostliestFirst(
      units,
      (x) => x.w,
      (x) => x.c,
    ).map((x) => x.id);

  test("within a window the costliest unit comes first", () => {
    expect(order([u("a", 0, 1), u("b", 0, 9), u("c", 0, 5)])).toEqual(["b", "c", "a"]);
  });

  test("windows never decrease, whatever the costs", () => {
    const out = orderUnitsCostliestFirst(
      [u("a", 0, 1), u("b", 1, 99), u("c", 0, 2), u("d", 2, 500), u("e", 1, 3)],
      (x) => x.w,
      (x) => x.c,
    );
    expect(out.map((x) => x.id)).toEqual(["c", "a", "b", "e", "d"]);
    const ws = out.map((x) => x.w);
    expect(ws).toEqual([...ws].sort((x, y) => x - y));
  });

  test("equal cost keeps the original order", () => {
    expect(order([u("a", 0, 4), u("b", 0, 4), u("c", 0, 4), u("d", 0, 7)])).toEqual([
      "d",
      "a",
      "b",
      "c",
    ]);
  });

  test("R1447: the second value orders only units of equal cost; a higher cost goes first however small the unit", () => {
    const ties = new Map([
      ["a", 1],
      ["b", 9],
      ["c", 12],
      ["d", 9],
    ]);
    const out = orderUnitsCostliestFirst(
      [u("b", 0, 1), u("d", 0, 1), u("c", 0, 1), u("a", 0, 9)],
      (x) => x.w,
      (x) => x.c,
      (x) => ties.get(x.id) ?? 0,
    );
    expect(out.map((x) => x.id)).toEqual(["a", "c", "b", "d"]);
  });

  test("a unit's mutants keep their order, the input is not changed, and the result is a new array", () => {
    const input = [u("a", 0, 1), u("b", 0, 9)];
    const out = orderUnitsCostliestFirst(
      input,
      (x) => x.w,
      (x) => x.c,
    );
    expect(out).not.toBe(input);
    expect(input.map((x) => x.id)).toEqual(["a", "b"]);
    expect(out.map((x) => x.mutants)).toEqual([
      ["b-1", "b-2"],
      ["a-1", "a-2"],
    ]);
    expect(out[1]).toBe(input[0]); // the same unit object: its mutants were never rebuilt
  });
});

describe("PR-281: the knob", () => {
  test("unset or empty is costliest-last-window (R1468); costliest is costliest; manifest is manifest; anything else is refused by name", () => {
    expect(readUnitOrder(undefined)).toBe("costliest-last-window");
    expect(readUnitOrder("")).toBe("costliest-last-window");
    expect(readUnitOrder("costliest")).toBe("costliest");
    expect(readUnitOrder("manifest")).toBe("manifest");
    expect(readUnitOrder("costliest-last-window")).toBe("costliest-last-window"); // R1447
    for (const bad of ["Costliest", "Manifest", " manifest", "1", "banana", "costliest-last"])
      expect(() => readUnitOrder(bad)).toThrow(
        /^lethal-v3-unit-order-refused: .*costliest-last-window/,
      );
  });

  test("R1447: LETHAL_V3_EARLY_LAST_BLOCKS is off when unset or empty, on with 1; anything else is refused by name", () => {
    expect([undefined, "", "1"].map((v) => readEarlyLastBlocks(v))).toEqual([false, false, true]);
    for (const bad of ["0", "on", "true", " 1"])
      expect(() => readEarlyLastBlocks(bad)).toThrow(/^lethal-v3-early-last-blocks-refused: /);
  });

  // Red: return false from the backend's `earlyLastBlocks`; leave the notice out.
  test("R1447: the variable reaches the backend, and a line says when another order makes it do nothing", async () => {
    const was = [EARLY_LAST_BLOCKS_ENV, UNIT_ORDER_ENV].map((k) => [k, process.env[k]] as const);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const says = () =>
      warn.mock.calls.filter((c) => String(c[0]).includes("no block goes out earlier (R1447)"))
        .length;
    try {
      Reflect.deleteProperty(process.env, UNIT_ORDER_ENV);
      Reflect.deleteProperty(process.env, EARLY_LAST_BLOCKS_ENV);
      expect((await lanesRig({ lanes: 0 })).b.earlyLastBlocks()).toBe(false);
      process.env[EARLY_LAST_BLOCKS_ENV] = "1";
      expect((await lanesRig({ lanes: 0 })).b.earlyLastBlocks()).toBe(true);
      expect(says()).toBe(0);
      process.env[UNIT_ORDER_ENV] = "manifest";
      await lanesRig({ lanes: 0 });
      expect(says()).toBe(1);
    } finally {
      for (const [k, v] of was)
        if (v === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = v;
      warn.mockRestore();
      await cleanRigs();
    }
  });

  test.each([
    [UNIT_ORDER_ENV, /lethal-v3-unit-order-refused/],
    [EARLY_LAST_BLOCKS_ENV, /lethal-v3-early-last-blocks-refused/],
  ] as const)("a bad %s refuses at construction, before any run", async (env, refusal) => {
    const was = process.env[env];
    process.env[env] = "banana";
    try {
      await expect(lanesRig({ lanes: 0 })).rejects.toThrow(refusal);
    } finally {
      if (was === undefined) delete process.env[env];
      else process.env[env] = was;
      await cleanRigs();
    }
  });
});

// ---- a session on a split owner (a trimmed copy of r766-parallel-v3's stub) --------------------------------------
// P1 has one comparison, P2 two, P3 four: P3 is the costliest scope and the LAST in manifest order.
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure P1(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;

    procedure P2(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit((Amount < Budget) or (Budget < 0));
    end;

    procedure P3(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit((Amount >= Budget) and (Budget >= 1) and (Amount <= 99) and (Budget <= 77));
    end;
}
`;
const TESTS_AL = `codeunit 79100 "Par Tests"
{
    Subtype = Test;

    [Test]
    procedure T1()
    begin
    end;

    [Test]
    procedure T2()
    begin
    end;
}
`;
const procOfLine = (line: number): "P1" | "P2" | "P3" =>
  line <= 6 ? "P1" : line <= 11 ? "P2" : "P3";

interface Script {
  procOf?: ReadonlyMap<string, string>;
  delay?: (code: string) => number;
  /** Daemon closes reported on lane `k`'s first run under each mutant. */
  closesPerMutant?: number;
  /** Split the coverage: T1 covers only P2 and takes 500 ms; T2 covers P1 and P3 and takes 5 ms. */
  slowT1OnP2?: boolean;
  /** R1447: the procedures that both tests cover (default P1 to P3). */
  procs?: readonly string[];
  /** R1620: T1 covers these procedures only (T2 covers all of `procs`). */
  t1Procs?: readonly string[];
  /** R1447: what each baseline test measures (default 5 ms). */
  testMs?: number;
}

class ParStub implements ExecutionBackend {
  readonly killsMustReproduce = true;
  readonly inRunStopIsBudget = false;
  readonly activations: { lane: number; mutant: string }[] = [];
  closeSink: ((c: V3DaemonClose) => void) | undefined;
  unitOrderValue: V3UnitOrder | undefined;
  /** R1447: the owner's `earlyLastBlocks`. */
  earlyBlocks = false;
  /** R1463: the owner's `knownHangs` (unset: the stub has none). */
  knownHangsValue: KnownHangs | undefined;
  /** R1447: a window's test methods a lane (the backend's `testWindowMethods`); unset: production. */
  windowMethods: number | undefined;
  private inBaseline = false;
  private views: ParView[] = [];
  constructor(readonly script: Script = {}) {}
  setDaemonCloseSink(sink?: (c: V3DaemonClose) => void): void {
    this.closeSink = sink;
  }
  capabilities(): BackendCapabilities {
    return {
      coverage: "procedure",
      deploy: "publish",
      isolation: "session",
      kind: "al-runner-v3",
      authoritative: false,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "al-runner 3.0.0-test", binarySha256: "c".repeat(64) };
  }
  async deploy(): Promise<null> {
    return null;
  }
  async compileCheck(): Promise<void> {}
  baselinePhase(on: boolean): void {
    this.inBaseline = on;
  }
  parallelRefusal(): string | undefined {
    return undefined;
  }
  laneMayStart(_k: number): boolean {
    return true;
  }
  lanes(n: number): ExecutionBackend[] {
    this.views = Array.from({ length: n }, (_, k) => new ParView(this, k));
    return this.views;
  }
  latched(): undefined {
    return undefined;
  }
  async mayStartGroup(): Promise<boolean> {
    return true;
  }
  private readonly root = new ParView(this, 0);
  activate = (id: string | null) => this.root.activate(id);
  run = (r: TestMethodRef) => this.root.run(r);
  async verdictUnder(code: string, r: TestMethodRef): Promise<TestVerdict> {
    await ticks(this.script.delay?.(code) ?? 1);
    // The first mutant of a procedure survives T1 and dies on T2; the others die on T1.
    const procOf = this.script.procOf;
    const proc = procOf?.get(code);
    const mine = [...(procOf?.keys() ?? [])].filter((c) => procOf?.get(c) === proc).sort();
    const first = mine[0] === code;
    const fails = first ? r.method === "T2" : true;
    return fails
      ? { ref: r, outcome: "fail", durationMs: 5, failureMessage: `Assert failed under ${code}` }
      : { ref: r, outcome: "pass", durationMs: 5 };
  }
  baselineVerdict(r: TestMethodRef): TestVerdict {
    const split = this.script.slowT1OnP2 === true;
    const t1 = r.method === "T1";
    const ms = split && t1 ? 500 : (this.script.testMs ?? 5);
    const all = this.script.procs ?? ["P1", "P2", "P3"];
    const whole = t1 ? (this.script.t1Procs ?? all) : all;
    const procs = !split ? whole : t1 ? ["P2"] : ["P1", "P3"];
    return {
      ref: r,
      outcome: "pass",
      durationMs: ms,
      measuredDurationMs: ms,
      coverage: {
        granularity: "procedure" as const,
        entries: [79000, 79001].flatMap((objectId) =>
          procs.map((procedure) => ({ objectType: "Codeunit", objectId, procedure })),
        ),
      },
    };
  }
  get baseline(): boolean {
    return this.inBaseline;
  }
}

class ParView implements ExecutionBackend {
  readonly killsMustReproduce = true;
  readonly inRunStopIsBudget = false;
  /** The unit prefetches this lane was asked for, each as the mutant ids of the unit. */
  prefetchHook: ((ids: string[]) => Promise<void>) | undefined;
  private active: string | null = null;
  private readonly closedFor = new Set<string>();
  constructor(
    private readonly b: ParStub,
    readonly laneIndex: number,
  ) {}
  async prefetchMutants(plans: readonly { readonly mutantId: string }[]): Promise<void> {
    await this.prefetchHook?.(plans.map((p) => p.mutantId));
  }
  capabilities(): BackendCapabilities {
    return this.b.capabilities();
  }
  status(): Promise<BackendStatus> {
    return this.b.status();
  }
  deploy(): Promise<null> {
    throw new Error("owner-only: deploy");
  }
  compileCheck(): Promise<void> {
    throw new Error("owner-only: compileCheck");
  }
  latched() {
    return this.b.latched();
  }
  mayStartGroup(): Promise<boolean> {
    return this.b.mayStartGroup();
  }
  async activate(id: string | null): Promise<void> {
    this.active = id;
    if (id !== null) this.b.activations.push({ lane: this.laneIndex, mutant: id });
  }
  async run(r: TestMethodRef): Promise<TestVerdict> {
    if (this.active === null) return this.b.baselineVerdict(r);
    const n = this.b.script.closesPerMutant ?? 0;
    if (n > 0 && !this.closedFor.has(this.active)) {
      this.closedFor.add(this.active);
      for (let i = 0; i < n; i++)
        this.b.closeSink?.({ lane: this.laneIndex, reason: "refusal", family: "x", phase: "live" });
    }
    return this.b.verdictUnder(this.active, r);
  }
}

/** Makes the stub a SPLIT owner: batch setup, barrier (opens after lane 0's first unit prefetch), lane gate. */
function splitOwner(stub: ParStub) {
  const calls: { lane: number; ids: string[] }[] = [];
  const watchers = new Set<() => void>();
  let passed = false;
  Object.assign(stub, {
    prepareBatch: () => {},
    barrierPassed: () => passed,
    laneGateMeasured: () => true,
    watchLaneGate: (cb: () => void) => {
      watchers.add(cb);
      return () => void watchers.delete(cb);
    },
    launchLane: () => {},
    releaseLane: () => {},
    ...(stub.unitOrderValue !== undefined ? { unitOrder: () => stub.unitOrderValue } : {}),
    earlyLastBlocks: () => stub.earlyBlocks,
    ...(stub.knownHangsValue !== undefined ? { knownHangs: () => stub.knownHangsValue } : {}),
    ...(stub.windowMethods !== undefined ? { testWindowMethods: () => stub.windowMethods } : {}),
  });
  const base = stub.lanes.bind(stub);
  stub.lanes = (n: number) => {
    const views = base(n) as ParView[];
    for (const v of views) {
      v.prefetchHook = async (ids) => {
        calls.push({ lane: v.laneIndex, ids });
        if (v.laneIndex === 0 && !passed) {
          await ticks(1);
          passed = true;
          for (const cb of [...watchers]) cb();
        }
      };
    }
    return views;
  };
  return { calls };
}

const roots: string[] = [];
afterEach(() => {
  removeScratchDirs(roots.splice(0));
});
beforeAll(async () => {
  await initParser();
});

async function project(target: string = TARGET_AL): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "lethal-pr281-"));
  roots.push(root);
  await Bun.write(join(root, "app", "SandboxLogic.Codeunit.al"), target);
  await Bun.write(
    join(root, "app", "app.json"),
    JSON.stringify({
      id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a94",
      name: "Sandbox PR281 Fixture",
      publisher: "LethAL",
      version: "1.0.0.0",
      idRanges: [{ from: 79000, to: 79199 }],
    }),
  );
  await Bun.write(join(root, "tests", "ParTests.Codeunit.al"), TESTS_AL);
  await Bun.write(
    join(root, "tests", "app.json"),
    JSON.stringify({
      id: "11111111-2222-3333-4444-555555555558",
      name: "t",
      publisher: "x",
      version: "1.0.0.0",
    }),
  );
  return root;
}

let n = 0;
const session = (
  root: string,
  backend: ParStub,
  extra: Partial<SessionConfig> = {},
  events: RunEvent[] = [],
): Promise<SessionReport> =>
  runSession({
    backend,
    store: new ResultsStore(":memory:"),
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, `instr-${++n}`),
    selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
    emit: [(e) => events.push(e)],
    ...extra,
  });

const scoredOrder = (events: readonly RunEvent[]): string[] =>
  events.flatMap((e) => (e.type === "mutant-scored" ? [e.mutant.mutantId] : []));

/** An N = 1 run: the mutants, the procedure of each, and the manifest order of the records. */
async function learn(root: string) {
  const events: RunEvent[] = [];
  const first = await session(root, new ParStub(), {}, events);
  const procOf = new Map<string, string>();
  for (const m of first.mutants) procOf.set(m.mutantCode, procOfLine(m.line));
  const codes = (p: string) => [...procOf].filter(([, v]) => v === p).map(([k]) => k);
  // the premise of every test below: P3 is the costliest scope and the last one in manifest order
  expect(codes("P3").length).toBeGreaterThan(codes("P2").length);
  expect(codes("P2").length).toBeGreaterThan(codes("P1").length);
  return { procOf, manifest: scoredOrder(events), total: first.mutants.length, first };
}

describe("PR-281: the split queue hands out the costliest scope first, through a session on 2 lanes", () => {
  test("the first runUnit is the costliest scope (last in manifest order); the records still commit in manifest order", async () => {
    const root = await project();
    const { procOf, manifest, total } = await learn(root);
    const stub = new ParStub({ procOf });
    stub.unitOrderValue = "costliest";
    const split = splitOwner(stub);
    const events: RunEvent[] = [];
    const par = await session(root, stub, { workers: 2 }, events);
    const first = split.calls[0];
    expect(first?.lane).toBe(0);
    expect(new Set(first?.ids.map((id) => procOf.get(id)))).toEqual(new Set(["P3"]));
    // red without the order: the first call is P1's (manifest-first)
    expect(par.mutants).toHaveLength(total);
    expect(scoredOrder(events)).toEqual(manifest);
  });

  test(
    "R1520: with every mutant's tests left out, two lanes still end the run with every row",
    async () => {
      const root = await project();
      const { total } = await learn(root);
      const stub = new ParStub();
      const asBefore = stub.baselineVerdict.bind(stub);
      stub.baselineVerdict = (r) => {
        const v = asBefore(r);
        // Line 1 is the object's header: both tests run every procedure and miss every statement.
        const entries = (v.coverage?.entries ?? []).map((e) => ({ ...e, line: 1 }));
        return { ...v, coverage: { granularity: "line" as const, entries } } as TestVerdict;
      };
      splitOwner(stub);
      const was = process.env[REACH_PRUNE_ENV];
      process.env[REACH_PRUNE_ENV] = "on";
      try {
        const par = await session(root, stub, { workers: 2 });
        expect(par.mutants).toHaveLength(total);
        expect(par.mutants.map((m) => [m.verdict, m.ranNothing])).toEqual(
          par.mutants.map(() => ["survived", true]),
        );
        expect(stub.activations).toEqual([]);
      } finally {
        if (was === undefined) Reflect.deleteProperty(process.env, REACH_PRUNE_ENV);
        else process.env[REACH_PRUNE_ENV] = was;
      }
    },
    ownTimeout(20_000),
  );

  test("cost is TIME, not mutant count: the middle scope with slow tests goes before the scope with the most mutants and the manifest-first one", async () => {
    const root = await project();
    const { procOf, manifest } = await learn(root);
    const stub = new ParStub({ procOf, slowT1OnP2: true });
    stub.unitOrderValue = "costliest";
    const split = splitOwner(stub);
    const events: RunEvent[] = [];
    await session(root, stub, { workers: 2 }, events);
    // P2: fewer mutants than P3, not manifest-first, but 500 ms tests against 5 ms. Count would pick P3, manifest P1.
    expect(new Set(split.calls[0]?.ids.map((id) => procOf.get(id)))).toEqual(new Set(["P2"]));
    expect(scoredOrder(events)).toEqual(manifest);
  });

  test("the default (the owner says nothing, as unset does): the first runUnit is the manifest-first scope, the records are the same", async () => {
    const root = await project();
    const { procOf, manifest } = await learn(root);
    const stub = new ParStub({ procOf }); // unitOrderValue unset: the stub has no `unitOrder`
    const split = splitOwner(stub);
    const events: RunEvent[] = [];
    await session(root, stub, { workers: 2 }, events);
    expect(new Set(split.calls[0]?.ids.map((id) => procOf.get(id)))).toEqual(new Set(["P1"]));
    expect(scoredOrder(events)).toEqual(manifest);
  });

  test("LETHAL_V3_UNIT_ORDER=manifest: the first runUnit is the manifest-first scope, the records are the same", async () => {
    const root = await project();
    const { procOf, manifest } = await learn(root);
    const stub = new ParStub({ procOf });
    stub.unitOrderValue = "manifest";
    const split = splitOwner(stub);
    const events: RunEvent[] = [];
    await session(root, stub, { workers: 2 }, events);
    expect(new Set(split.calls[0]?.ids.map((id) => procOf.get(id)))).toEqual(new Set(["P1"]));
    expect(scoredOrder(events)).toEqual(manifest);
  });
});

describe("R1447: costliest first in a batch's last window only, through a session on 2 lanes", () => {
  /** One procedure an entry, P1 first, with that many comparisons; every mutant has the same two 5 ms tests. */
  const targetOf = (sizes: readonly number[]): string =>
    `codeunit 79000 "Sandbox Logic"\n{\n${sizes
      .map(
        (n, i) =>
          `    procedure P${i + 1}(Amount: Decimal): Boolean\n    begin\n        exit(${Array.from({ length: n }, (_, k) => `(Amount > ${k + 1})`).join(" or ")});\n    end;\n`,
      )
      .join("\n")}}\n`;
  const procAt = (target: string, line: number): string => {
    const starts = target.split("\n").flatMap((l, i) => {
      const p = /procedure (P\d+)/.exec(l)?.[1];
      return p === undefined ? [] : [{ p, line: i + 1 }];
    });
    return starts.filter((s) => s.line <= line).at(-1)?.p ?? "none";
  };

  /**
   * A run with the new order. `firstWindow`: the procedures whose mutants fill the first window exactly (2 lanes, so half
   * of their test methods a lane); `undefined`: the production size, one window. `extra`: more mutants that still fit.
   */
  async function run(
    sizes: readonly number[],
    firstWindow: readonly string[] | undefined,
    config: Partial<SessionConfig> = {},
    o: {
      order?: V3UnitOrder;
      /** R1447: `LETHAL_V3_EARLY_LAST_BLOCKS`. */
      early?: boolean;
      moreMutants?: number;
      failAt?: string;
      /** Runs as the prefetch of `failAt` breaks, before the error. */
      atFailure?: (x: { root: string; store: ResultsStore; stub: ParStub }) => Promise<void>;
      /** A second file with one procedure, in a batch of its own. */
      secondFile?: boolean;
      testMs?: number;
      /** The pack cap and how many entries a mutant sends, from the mutant count of P1 (the smallest block). */
      pack?: (p1: number) => { cap: number; entries: number };
      /** R1463: one mutant of this procedure hung in an earlier run (600 s); `changed`: its code changed since (another hash). */
      hang?: { proc: string; changed?: boolean };
      /** R1620: the switch is on, and once a block of these procedures is prefetched its first mutant hangs in T1. */
      hangsNow?: readonly string[];
      /** R1620: T1 covers these procedures only. */
      t1Procs?: readonly string[];
      /** R1620: the time-outs that close the daemon in a procedure's prefetch. */
      closes?: Readonly<Record<string, number>>;
      store?: ResultsStore;
    } = {},
  ) {
    const target = targetOf(sizes);
    const procs = sizes.map((_, i) => `P${i + 1}`);
    const root = await project(target);
    const one: RunEvent[] = [];
    if (o.secondFile === true) {
      const small = targetOf([1]).replace('79000 "Sandbox Logic"', '79001 "Sandbox More"');
      await Bun.write(join(root, "app", "SandboxMore.Codeunit.al"), small);
    }
    // A file is never split, so with one guard a batch each file is a batch.
    const cfg = { ...config, ...(o.secondFile === true ? { maxGuardsPerBatch: 1 } : {}) };
    const script: Script = {
      procs,
      ...(o.t1Procs !== undefined ? { t1Procs: o.t1Procs } : {}),
    };
    const first = await session(root, new ParStub(script), cfg, one);
    const procOf = new Map(
      first.mutants
        .filter((m) => m.file.includes("SandboxLogic")) // ids start again in each batch
        .map((m) => [m.mutantCode, procAt(target, m.line)]),
    );
    const count = (p: string): number => [...procOf.values()].filter((v) => v === p).length;
    const stub = new ParStub({
      procOf,
      ...script,
      ...(o.testMs !== undefined ? { testMs: o.testMs } : {}),
    });
    stub.unitOrderValue = o.order ?? "costliest-last-window";
    stub.earlyBlocks = o.early === true;
    if (o.hang !== undefined) {
      const hung = first.mutants.find((m) => procOf.get(m.mutantCode) === o.hang?.proc);
      if (hung === undefined) throw new Error(`no mutant in ${o.hang.proc}`);
      const key = knownHangKey(
        {
          astHash: o.hang.changed === true ? `${hung.astHash}0` : hung.astHash,
          codeunitName: hung.codeunitName,
          procedureName: hung.procedureName ?? "",
          operatorName: hung.operatorName,
          operatorMajor: hung.operatorMajor,
          ordinal: hung.identityOrdinal ?? 0,
        },
        hung.file,
      );
      stub.knownHangsValue = {
        path: "/earlier/lethal.sqlite",
        runId: 7,
        finishedAt: "2026-12-16 10:00:00",
        byKey: new Map([[key, 600_000]]),
      };
    }
    if (firstWindow !== undefined)
      stub.windowMethods = firstWindow.reduce((n, p) => n + count(p), 0) + (o.moreMutants ?? 0);
    const { calls } = splitOwner(stub);
    const { hangsNow, closes } = o;
    if (hangsNow !== undefined)
      Object.assign(stub, {
        // as the backend: a lane knows the hangs of its last prefetch only
        hangingNow: () =>
          [0, 1].flatMap((lane) => {
            const ids = calls.filter((c) => c.lane === lane).at(-1)?.ids ?? [];
            const id = ids.find((x) => hangsNow.includes(procOf.get(x) ?? ""));
            return id === undefined ? [] : [[id, new Set(["codeunit79100.t1"])] as const];
          }),
      });
    const pack = o.pack?.(count("P1"));
    if (pack !== undefined)
      Object.assign(stub, {
        packEntryCap: () => pack.cap,
        prefetchEntryCount: (plans: readonly unknown[]) => plans.length * pack.entries,
      });
    const earlyLines: string[] = [];
    const lines: { text: string; callsBefore: number }[] = [];
    const neighbourLines: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((m: unknown) => {
      const text = String(m);
      if (text.includes("unit order costliest-last-window"))
        lines.push({ text, callsBefore: calls.length });
      if (text.includes("early last blocks")) earlyLines.push(text);
      if (text.includes("hang neighbours first")) neighbourLines.push(text);
    });
    const store = o.store ?? new ResultsStore(":memory:");
    if (closes !== undefined) {
      const lanes = stub.lanes.bind(stub);
      stub.lanes = (k: number) => {
        const views = lanes(k) as ParView[];
        for (const v of views) {
          const was = v.prefetchHook;
          v.prefetchHook = async (ids) => {
            await was?.(ids);
            const times = closes[procOf.get(ids[0] ?? "") ?? ""] ?? 0;
            for (let i = 0; i < times; i++)
              stub.closeSink?.({ lane: v.laneIndex, reason: "timeout", phase: "prefetch" });
          };
        }
        return views;
      };
    }
    if (o.failAt !== undefined) {
      const lanes = stub.lanes.bind(stub);
      stub.lanes = (k: number) => {
        const views = lanes(k) as ParView[];
        for (const v of views) {
          const was = v.prefetchHook;
          v.prefetchHook = async (ids) => {
            await was?.(ids);
            if (!ids.some((id) => procOf.get(id) === o.failAt)) return;
            await o.atFailure?.({ root, store, stub });
            throw new Error("the lane broke");
          };
        }
        return views;
      };
    }
    const events: RunEvent[] = [];
    let error: unknown;
    let report: SessionReport | undefined;
    try {
      report = await session(root, stub, { workers: 2, store, ...cfg }, events);
    } catch (err) {
      error = err;
    } finally {
      warn.mockRestore();
    }
    return {
      order: calls.map((c) => procOf.get(c.ids[0] ?? "") ?? "none"),
      /** The blocks of each prefetch, joined: a pack is one prefetch. */
      packs: calls.map((c) => [...new Set(c.ids.map((id) => procOf.get(id)))].join("+")),
      lines,
      earlyLines,
      neighbourLines,
      report,
      error,
      count,
      procOf,
      churn: events.filter((e) => e.type === "warning" && e.code === "al-runner-v3-daemon-churn")
        .length,
      /** R1620: the same project again on `o.store`, resumed from this run, with no hang and no close. */
      resume: async () => {
        if (o.store === undefined) throw new Error("resume needs a store");
        return session(root, new ParStub({ procOf, ...script }), {
          ...cfg,
          store: o.store,
          resume: "last",
        });
      },
      scored: scoredOrder(events),
      manifest: scoredOrder(one),
    };
  }
  const verdicts = (r: SessionReport | undefined) =>
    (r?.mutants ?? []).map((m) => [m.mutantCode, m.verdict, m.killingTest]);

  test("the first window keeps manifest order, the last goes costliest first; the records' order and the verdicts are the manifest order's", async () => {
    const r = await run([1, 3, 1, 3], ["P1", "P2"]);
    // the premise: in BOTH windows the cost order is not manifest order
    expect(r.count("P2")).toBeGreaterThan(r.count("P1"));
    expect(r.count("P4")).toBeGreaterThan(r.count("P3"));
    expect(r.order).toEqual(["P1", "P2", "P4", "P3"]);
    expect(r.scored).toEqual(r.manifest);
    const manifest = await run([1, 3, 1, 3], ["P1", "P2"], {}, { order: "manifest" });
    expect(manifest.order).toEqual(["P1", "P2", "P3", "P4"]);
    expect(verdicts(r.report).length).toBe(r.manifest.length);
    expect(verdicts(r.report)).toEqual(verdicts(manifest.report));
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]?.callsBefore).toBe(0); // said before the queue's first request
    expect(r.lines[0]?.text).toContain(
      `in force, the 2 blocks of the last of 2 windows (${2 * (r.count("P3") + r.count("P4"))} test methods) go out costliest first`,
    );
  });

  // Three windows: P1 and P2, as large P3 and P4, and the rest, which must fit in one window.
  const THREE = [1, 14, 1, 14, 1, 9, 2];

  // Red: move the block but leave its cost at 0 (it then goes out last in the window before: P3, P4, P6), or move every block.
  test("early last blocks: a block costlier than a lane's share goes out first in the window before; the records' order and the verdicts stay", async () => {
    const off = await run(THREE, ["P1", "P2"]);
    expect(off.lines[0]?.text).toContain("in force, the 3 blocks of the last of 3 windows");
    expect(off.order).toEqual(["P1", "P2", "P3", "P4", "P6", "P7", "P5"]);
    expect(off.earlyLines).toEqual([]);
    const on = await run(THREE, ["P1", "P2"], {}, { early: true });
    expect(on.order).toEqual(["P1", "P2", "P6", "P3", "P4", "P7", "P5"]);
    expect(on.earlyLines).toEqual([
      expect.stringContaining("batch 1: 1 of the 3 blocks of the last window cost more"),
    ]);
    expect(on.scored).toEqual(on.manifest);
    expect(verdicts(on.report)).toEqual(verdicts(off.report));
  });

  test("early last blocks: a known hang makes its block costlier than a lane's share", async () => {
    const o = { early: true, hang: { proc: "P5" } } as const;
    const r = await run([1, 14, 1, 14, 3, 3, 3], ["P1", "P2"], {}, o);
    expect(r.order).toEqual(["P1", "P2", "P5", "P3", "P4", "P6", "P7"]);
  });

  // The known limit: fewer blocks than lanes, so each costs more than a share.
  test("early last blocks: several at once, also all of them: each goes out once, before the window's own", async () => {
    // 3 lanes: P1 and P2 a lane are three equal blocks a window
    const eight = [3, 3, 3, 3, 3, 3, 3, 3];
    const on = await run(eight, ["P1", "P2"], { workers: 3 }, { early: true });
    expect(on.earlyLines[0]).toContain(": 2 of the 2 blocks of the last window");
    expect(on.order).toEqual(["P1", "P2", "P3", "P7", "P8", "P4", "P5", "P6"]);
    expect(on.scored).toEqual(on.manifest);
  });

  test("early last blocks: no block costlier than a share, or another order: nothing moves", async () => {
    const even = await run([1, 14, 1, 14, 3, 3, 3], ["P1", "P2"], {}, { early: true });
    expect(even.order).toEqual(["P1", "P2", "P3", "P4", "P5", "P6", "P7"]);
    expect(even.earlyLines[0]).toContain(": 0 of the 3 blocks");
    for (const order of ["manifest", "costliest"] as const) {
      const on = await run(THREE, ["P1", "P2"], {}, { early: true, order });
      const off = await run(THREE, ["P1", "P2"], {}, { order });
      expect(on.order).toEqual(off.order);
      expect(on.earlyLines).toEqual([]);
    }
  });

  // Red: move blocks with two windows too (P4 is then the batch's first request).
  test("early last blocks: with one or two windows nothing moves, and with two the line says so", async () => {
    const one = await run([1, 3, 1, 9], undefined, {}, { early: true });
    expect(one.order).toEqual(["P1", "P2", "P3", "P4"]);
    expect(one.earlyLines).toEqual([]); // the order's own line says "off, this batch has one window"
    const two = await run([1, 14, 1, 9, 2], ["P1", "P2"], {}, { early: true });
    expect(two.lines[0]?.text).toContain("in force, the 3 blocks of the last of 2 windows");
    expect(two.order).toEqual(["P1", "P2", "P4", "P5", "P3"]);
    expect(two.earlyLines).toEqual([expect.stringContaining("off, this batch has two windows")]);
  });

  // Red: let an early block into a pack.
  test("early last blocks: an early block is packed neither with the blocks before it nor with those after it", async () => {
    const pack = (p1: number) => ({ cap: 100 * p1, entries: 1 });
    const on = await run(THREE, ["P1", "P2"], {}, { early: true, pack });
    expect(on.packs.slice(0, 3)).toEqual(["P1+P2", "P6", "P3+P4"]);
  });

  // The cost of the early start: its results wait for the window before, so a crash loses them (a stop signal keeps them:
  // R1426's test in r766-parallel-v3). The store is copied while the run still goes on, as a killed process leaves it.
  // Red: write a record before its turn in manifest order.
  test("early last blocks: a crash while an early block waits stores nothing of it, and a resume gives every mutant one row, as a whole run does", async () => {
    const sizes = THREE;
    let crash: { root: string; bytes: Uint8Array; ran: string[] } | undefined;
    const broken = await run(
      sizes,
      ["P1", "P2"],
      {},
      {
        early: true,
        failAt: "P2",
        atFailure: async ({ root, store, stub }) => {
          // The other lane does P1 and then P6: wait until it has nothing left to start, then a little for its last mutant
          for (let i = 0, was = -1; i < 50 && was !== stub.activations.length; i++) {
            was = stub.activations.length;
            await ticks(20);
          }
          const ran = stub.activations.map((a) => a.mutant);
          crash = { root, bytes: store.db.serialize(), ran };
        },
      },
    );
    if (crash === undefined) throw new Error("the run never reached P2");
    const of = (p: string) => [...broken.procOf].filter(([, v]) => v === p).map(([k]) => k);
    expect(broken.order.slice(0, 3)).toEqual(["P1", "P2", "P6"]);
    expect(crash.ran).toEqual(expect.arrayContaining(of("P6"))); // the premise: every mutant of P6 had run
    const path = join(crash.root, "crashed.sqlite");
    await Bun.write(path, crash.bytes);
    const store = new ResultsStore(path);
    try {
      const rows = store.db.query("SELECT mutant_code AS c FROM mutants").all() as { c: string }[];
      expect(rows.map((r) => r.c).sort()).toEqual(of("P1").sort());
      const stub = new ParStub({
        procOf: broken.procOf,
        procs: sizes.map((_, i) => `P${i + 1}`),
      });
      const resumed = await session(crash.root, stub, { store, resume: "last" });
      expect(resumed.resumedFrom?.carriedMutants).toBe(rows.length);
      const whole = await run(sizes, ["P1", "P2"], {}, { early: true });
      expect(whole.report?.mutants.length).toBe(broken.procOf.size);
      expect(verdicts(resumed)).toEqual(verdicts(whole.report));
      expect(new Set(resumed.mutants.map((m) => m.mutantCode)).size).toBe(resumed.mutants.length);
    } finally {
      store.close();
    }
  });

  test("R1463: a block with a known hang goes first in the last window; the records' order and the verdicts stay", async () => {
    const plain = await run([1, 3, 1, 3], ["P1", "P2"]);
    expect(plain.order).toEqual(["P1", "P2", "P4", "P3"]); // the premise: P3 is the cheaper block, last
    const r = await run([1, 3, 1, 3], ["P1", "P2"], {}, { hang: { proc: "P3" } });
    expect(r.order).toEqual(["P1", "P2", "P3", "P4"]);
    expect(r.scored).toEqual(r.manifest);
    expect(verdicts(r.report)).toEqual(verdicts(plain.report));
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]?.text).toContain(
      "; known hangs: 1 read from run 7 (ended 2026-12-16 10:00:00) of /earlier/lethal.sqlite, 1 in this last window (R1463) (R1447; the default since R1468, LETHAL_V3_UNIT_ORDER=manifest turns it off)",
    );
  });

  describe("R1620: LETHAL_V3_HANG_NEIGHBOURS_FIRST", () => {
    // By cost the last window's order is P3, P4, P5, P6, P7. T1 covers its dearest and its cheapest block.
    const sizes = [1, 20, 9, 7, 6, 5, 1];
    const t1Procs = ["P1", "P2", "P3", "P7"];
    const byCost = ["P1", "P2", "P3", "P4", "P5", "P6", "P7"];

    // Red: leave `pickNext` out of the queue's call; drop the file or the test from the question.
    test("once a mutant hangs, the cheap block of its file that the same test covers goes next; records and verdicts stay", async () => {
      const off = await run(sizes, ["P1", "P2"], {}, { t1Procs });
      expect(off.lines[0]?.text).toContain("in force, the 5 blocks of the last of 2 windows");
      expect(off.order).toEqual(byCost); // the premise: P7 is last
      expect(off.neighbourLines).toEqual([]);
      const on = await run(sizes, ["P1", "P2"], {}, { t1Procs, hangsNow: ["P3"] });
      expect(on.order).toEqual(["P1", "P2", "P3", "P7", "P4", "P5", "P6"]);
      expect(on.scored).toEqual(on.manifest);
      expect(verdicts(on.report)).toEqual(verdicts(off.report));
      expect(on.neighbourLines).toHaveLength(1);
      expect(on.neighbourLines[0]).toContain("batch 1: 1 blocks of the last window went out");
      const none = await run(sizes, ["P1", "P2"], {}, { t1Procs, hangsNow: [] });
      expect(none.order).toEqual(byCost);
      expect(none.neighbourLines[0]).toContain("batch 1: 0 blocks");
    });

    // Red: ask only what hangs now: the lane that took P6 has forgotten P3's hang, and P7 stays last.
    test("one hang moves all its neighbours, also after the lane has gone on to a block that does not hang", async () => {
      const two = [...t1Procs, "P6"];
      const six = [1, 20, 8, 7, 6, 2, 1];
      const off = await run(six, ["P1", "P2"], {}, { t1Procs: two });
      expect(off.lines[0]?.text).toContain("in force, the 5 blocks of the last of 2 windows");
      expect(off.order).toEqual(byCost);
      const on = await run(six, ["P1", "P2"], {}, { t1Procs: two, hangsNow: ["P3"] });
      expect(on.order).toEqual(["P1", "P2", "P3", "P6", "P7", "P4", "P5"]);
    });

    // Red: drop the last-window condition.
    test("a hang moves nothing in the window before, nor where the last window's order is off", async () => {
      // P1 hangs at once, and T1 covers P4 of the same first window, but not P3
      const first = ["P1", "P2", "P3", "P4"];
      const all = { t1Procs: ["P1", "P2", "P4"], hangsNow: ["P1"] };
      const r = await run([1, 8, 8, 2, 9, 2, 1], first, {}, all);
      expect(r.lines[0]?.text).toContain("in force, the 2 blocks of the last of 2 windows");
      expect(r.order).toEqual(byCost);
      const o = { t1Procs, hangsNow: ["P3"], order: "manifest" as const };
      const manifest = await run(sizes, ["P1", "P2"], {}, o);
      expect(manifest.order).toEqual(byCost); // here also the manifest order
      expect(manifest.neighbourLines).toEqual([]);
    });

    // Red: drop `alone` from the pack's question.
    test("each block that a hang points at goes alone in its request", async () => {
      const pack = (p1: number) => ({ cap: 100 * p1, entries: 1 });
      const two = [1, 20, 1, 1, 1, 1];
      const t1 = ["P1", "P2", "P3", "P6"];
      const off = await run(two, ["P1", "P2"], {}, { t1Procs: t1, pack });
      // the premise: they fit in one request (P6 costs more than P4 and P5: two tests cover it)
      expect(off.packs).toEqual(["P1+P2", "P3+P6+P4+P5"]);
      const on = await run(two, ["P1", "P2"], {}, { t1Procs: t1, pack, hangsNow: ["P2"] });
      expect(on.packs).toEqual(["P1+P2", "P3", "P6", "P4+P5"]);
      expect(on.scored).toEqual(on.manifest);
      // Red: do not mark the known hang: P6, which may hang too, joins it in one request.
      const known = { t1Procs: ["P1", "P2", "P6"], pack, hangsNow: ["P2"], hang: { proc: "P4" } };
      const both = await run(two, ["P1", "P2"], {}, known);
      expect(both.packs).toEqual(["P1+P2", "P4", "P6", "P3+P5"]);
    });

    // Red: drop the known hang from `pickNext`.
    test("a block with a known hang keeps its turn; the block that a new hang points at comes after it", async () => {
      const t1 = ["P1", "P2", "P7"];
      const now = await run(sizes, ["P1", "P2"], {}, { t1Procs: t1, hangsNow: ["P1"] });
      expect(now.order).toEqual(["P1", "P2", "P7", "P3", "P4", "P5", "P6"]);
      const both = { t1Procs: t1, hangsNow: ["P1"], hang: { proc: "P5" } };
      const r = await run(sizes, ["P1", "P2"], {}, both);
      expect(r.order).toEqual(["P1", "P2", "P5", "P7", "P3", "P4", "P6"]);
    });

    // Red: ask for a neighbour in the window before too and follow it there, or leave the early block in the last window.
    test("with the early last blocks: the early block goes first in the window before, and a hang moves only what is left of the last", async () => {
      const seven = [1, 14, 1, 14, 1, 9, 3]; // three windows: P1 and P2, P3 and P4, and the rest
      const o = { early: true, t1Procs: ["P1", "P2", "P3", "P4", "P5", "P6"] };
      const early = await run(seven, ["P1", "P2"], {}, o);
      expect(early.earlyLines[0]).toContain("batch 1: 1 of the 3 blocks of the last window");
      expect(early.order).toEqual(["P1", "P2", "P6", "P3", "P4", "P7", "P5"]);
      // a hang before the early block goes out, and a hang in the early block itself: P5 is near both
      for (const proc of ["P1", "P6"]) {
        const both = await run(seven, ["P1", "P2"], {}, { ...o, hangsNow: [proc] });
        expect(both.order).toEqual(["P1", "P2", "P6", "P3", "P4", "P5", "P7"]);
        expect(both.scored).toEqual(both.manifest);
        expect(verdicts(both.report)).toEqual(verdicts(early.report));
      }
    });

    // Red: make the switch hide the closes from the guard, or let the resume skip what was left out.
    test("with the switch the stop for repeated closes still comes at the tenth close in a neighbour, not before, and the run can be resumed", async () => {
      const o = { t1Procs, hangsNow: ["P3"] };
      const nine = await run(sizes, ["P1", "P2"], {}, { ...o, closes: { P3: 9, P7: 9 } });
      expect(nine.churn).toBe(0);
      expect(nine.scored).toEqual(nine.manifest);
      const store = new ResultsStore(":memory:");
      const ten = await run(sizes, ["P1", "P2"], {}, { ...o, closes: { P3: 9, P7: 10 }, store });
      expect(ten.churn).toBe(1);
      expect(ten.error).toBeUndefined();
      expect(ten.scored.length).toBeGreaterThan(0);
      expect(ten.scored.length).toBeLessThan(ten.manifest.length);
      const resumed = await ten.resume();
      expect(verdicts(resumed)).toEqual(verdicts(nine.report));
    });

    // Red: return `undefined`, or read it with the switch off.
    test("the backend names the mutant that hangs and the test, from its prefetch until the lane's next one", async () => {
      const name = "LETHAL_V3_HANG_NEIGHBOURS_FIRST";
      const was = process.env[name];
      const order = "LETHAL_V3_UNIT_ORDER";
      const orderWas = process.env[order];
      Reflect.deleteProperty(process.env, order);
      const hanging = async () => {
        const r = await lanesRig({
          lanes: 2,
          rows: (m) => [
            { method: "A", status: "pass" },
            m === "M0002"
              ? { method: "B", status: "error", notRun: true, message: TIMEOUT_1S }
              : { method: "B", status: "pass" },
          ],
        });
        await laneBaseline(r);
        const plans = ["M0001", "M0002"].map((mutantId) => ({ mutantId, refs: [A, B] }));
        const now = () => r.b.hangingNow()?.map(([id, tests]) => [id, ...tests]);
        const before = now();
        await r.b.prefetchMutants(plans, { batchPlans: plans });
        const hung = now();
        await r.b.prefetchMutants(plans.slice(0, 1), { batchPlans: plans });
        return { before, hung, after: now() };
      };
      try {
        process.env[name] = "1";
        const hung = [["M0002", `codeunit${CU}.b`]];
        expect(await hanging()).toEqual({ before: [], hung, after: [] });
        // Red: leave out the line, or print it also where the order is in force.
        const said: string[] = [];
        const warn = spyOn(console, "warn").mockImplementation((m: unknown) => {
          if (String(m).includes("no block goes out earlier (R1620)")) said.push(String(m));
        });
        try {
          await lanesRig({ lanes: 2 });
          expect(said).toEqual([]);
          process.env[order] = "manifest";
          await lanesRig({ lanes: 2 });
          expect(said).toHaveLength(1);
        } finally {
          warn.mockRestore();
          Reflect.deleteProperty(process.env, order);
        }
        Reflect.deleteProperty(process.env, name);
        const off = { before: undefined, hung: undefined, after: undefined };
        expect(await hanging()).toEqual(off);
      } finally {
        if (orderWas !== undefined) process.env[order] = orderWas;
        if (was === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = was;
        await cleanRigs();
      }
    });
  });

  test("R1463: a known hang whose code changed since (another hash) matches nothing and moves nothing", async () => {
    const r = await run([1, 3, 1, 3], ["P1", "P2"], {}, { hang: { proc: "P3", changed: true } });
    expect(r.order).toEqual(["P1", "P2", "P4", "P3"]);
    expect(r.lines[0]?.text).toContain(
      "1 read from run 7 (ended 2026-12-16 10:00:00) of /earlier/lethal.sqlite, 0 in this last window (R1463)",
    );
  });

  test("R1463: a known hang in the FIRST window moves nothing there, and the last window says 0", async () => {
    const r = await run([1, 3, 1, 3], ["P1", "P2"], {}, { hang: { proc: "P1" } });
    expect(r.order).toEqual(["P1", "P2", "P4", "P3"]);
    expect(r.lines[0]?.text).toContain(", 0 in this last window (R1463)");
  });

  test("costliest still sorts every window, and manifest none", async () => {
    const all = await run([1, 3, 1, 3], ["P1", "P2"], {}, { order: "costliest" });
    expect(all.order).toEqual(["P2", "P1", "P4", "P3"]);
    const none = await run([1, 3, 1, 3], ["P1", "P2"], {}, { order: "manifest" });
    expect(none.order).toEqual(["P1", "P2", "P3", "P4"]);
    expect([...all.lines, ...none.lines]).toEqual([]);
  });

  test("with every test at 0 ms the last window goes by test methods, the first one stays", async () => {
    const r = await run([1, 8, 1, 3, 2], ["P1", "P2"], {}, { testMs: 0 });
    expect(r.order).toEqual(["P1", "P2", "P4", "P5", "P3"]);
  });

  for (const order of ["costliest", "manifest"] as const)
    test(`with every test at 0 ms ${order} keeps manifest order everywhere, as before`, async () => {
      const r = await run([1, 8, 1, 3, 2], ["P1", "P2"], {}, { testMs: 0, order });
      expect(r.order).toEqual(["P1", "P2", "P3", "P4", "P5"]);
    });

  test("equal costs and equal test methods in the last window keep manifest order", async () => {
    const r = await run([1, 8, 2, 2, 3], ["P1", "P2"]);
    expect(r.lines[0]?.text).toContain("in force, the 3 blocks of the last of 2 windows");
    expect(r.order).toEqual(["P1", "P2", "P5", "P3", "P4"]);
  });

  test("a procedure that starts in the first window belongs to it, also when its other mutants lie in the last", async () => {
    const r = await run([1, 8, 4, 1, 3], ["P1", "P2"], {}, { moreMutants: 1 });
    expect(r.lines[0]?.text).toContain("in force, the 2 blocks of the last of 2 windows");
    expect(r.order).toEqual(["P1", "P2", "P3", "P5", "P4"]); // sorted, P3 would be the last window's first
  });

  test("a last window with one block, or with none of its own, has no effect and says so", async () => {
    const one = await run([1, 3, 3], ["P1", "P2"]);
    expect(one.lines[0]?.text).toContain("no effect, the last of 2 windows has 1 block(s)");
    const none = await run([1, 4], ["P1"], {}, { moreMutants: 2 });
    expect(none.lines[0]?.text).toContain("has 0 block(s)");
    expect(none.order).toEqual(["P1", "P2"]);
  });

  const manifest = ["P1", "P2", "P3", "P4"];
  test("off with one window, and the line says so", async () => {
    const small = await run([1, 3, 1, 3], undefined);
    expect(small.order).toEqual(manifest);
    expect(small.lines[0]?.text).toContain("batch 1: off, this batch has one window");
  });

  test("off under a user's budget, and the line says so", async () => {
    const budget = await run([1, 3, 1, 3], ["P1", "P2"], { timeBudgetSeconds: 3600 });
    expect(budget.order).toEqual(manifest);
    expect(budget.lines[0]?.text).toContain("off under --time-budget");
  });

  test("off under the recheck's own budget, which the line does not call the user's", async () => {
    const nested = await run([1, 3, 1, 3], ["P1", "P2"], {
      timeBudgetSeconds: 3600,
      rescaleTimeBudget: () => 3600,
    });
    expect(nested.order).toEqual(manifest);
    expect(nested.lines[0]?.text).toContain("off under the recheck's own time budget");
    expect(nested.lines[0]?.text).not.toContain("--time-budget");
  });

  test("the last window packs at most 32 entries, the window before it up to the cap", async () => {
    // two of the small blocks fit into 32 entries, three do not; P2 is far over 32 alone
    const pack = (p1: number) => ({ cap: 256, entries: Math.floor(16 / p1) });
    const r = await run([1, 8, 1, 1, 1], ["P1", "P2"], {}, { pack });
    expect(r.packs).toEqual(["P1+P2", "P3+P4", "P5"]);
    expect(r.lines[0]?.text).toContain("costliest first, in packs of at most 32 entries");
    expect(r.scored).toEqual(r.manifest);
    const today = await run([1, 8, 1, 1, 1], ["P1", "P2"], {}, { pack, order: "manifest" });
    expect(today.packs).toEqual(["P1+P2+P3+P4+P5"]);
  });

  test("a pack never reaches from the window before into the last one, and a smaller cap stays", async () => {
    // all four blocks together are under 32 entries
    const four = (p1: number) => ({ cap: 256, entries: Math.floor(32 / (4 * p1)) });
    const r = await run([1, 1, 1, 1], ["P1", "P2"], {}, { pack: four });
    expect(r.packs).toEqual(["P1+P2", "P3+P4"]);
    const one = (p1: number) => ({ cap: 2 * p1, entries: 2 });
    const small = await run([1, 1, 1, 1], ["P1", "P2"], {}, { pack: one });
    expect(small.packs).toEqual(["P1", "P2", "P3", "P4"]);
    expect(small.lines[0]?.text).toMatch(/in packs of at most \d entries/);
  });

  test("each batch decides and says it on its own", async () => {
    const r = await run([1, 3, 1, 3], ["P1", "P2"], {}, { secondFile: true });
    expect(r.lines.map((l) => /batch \d+: [a-z ]+/.exec(l.text)?.[0])).toEqual([
      "batch 1: in force",
      "batch 2: off",
    ]);
    expect(r.order.slice(0, 4)).toEqual(["P1", "P2", "P4", "P3"]);
  });

  test("the line is there when the queue fails", async () => {
    const r = await run([1, 3, 1, 3], ["P1", "P2"], {}, { failAt: "P1" });
    expect(r.error !== undefined || (r.report?.mutants.length ?? 0) < r.manifest.length).toBe(true);
    expect(r.lines.map((l) => l.callsBefore)).toEqual([0]);
  });
});

describe("PR-281: the churn guard counts from a lane's last FINISHED mutant", () => {
  test("records held back behind the unfinished manifest-first scope, a lane finishing mutants between daemon closes: no churn stop", async () => {
    const root = await project();
    const { procOf, total } = await learn(root);
    // P1 (manifest-first) is taken last under the new order and is slow, so P2's and P3's records wait for
    // it while their lanes finish mutant after mutant, 4 closes each (the guard stops at 10 in a row).
    const stub = new ParStub({
      procOf,
      closesPerMutant: 4,
      delay: (code) => (procOf.get(code) === "P1" ? 60 : 2),
    });
    stub.unitOrderValue = "costliest";
    splitOwner(stub);
    const events: RunEvent[] = [];
    const report = await session(root, stub, { workers: 2 }, events);
    const churn = events.filter(
      (e) => e.type === "warning" && e.code === "al-runner-v3-daemon-churn",
    );
    // red without the reset at finish: lane 0 closed 4 x 3 times with nothing COMMITTED, and the session stopped
    expect(churn).toEqual([]);
    expect(report.mutants).toHaveLength(total);
  });

  test("the other direction: closes with no mutant finished anywhere still stop the session", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    // 10 closes on the very first mutant's run, before any lane finishes one
    const stub = new ParStub({ procOf, closesPerMutant: 10 });
    splitOwner(stub);
    const events: RunEvent[] = [];
    await session(root, stub, { workers: 2 }, events);
    expect(
      events.filter((e) => e.type === "warning" && e.code === "al-runner-v3-daemon-churn"),
    ).toHaveLength(1);
  });
});

describe("PR-281: the session-first warm-up's mode is the manifest-first mutant's", () => {
  afterEach(cleanRigs);
  const refIn = (cu: number): TestMethodRef => ({ ...A, codeunitId: cu });
  const MODE_B_CU = CU + 1;

  /** Runs `warmSessionFirst` for lane 0's first unit and returns the mode (tag) of the daemon it asked for. */
  async function warmModeFor(
    batch: readonly { mutantId: string; cu: number }[],
    laneZeroUnit: readonly { mutantId: string; cu: number }[],
  ): Promise<string[]> {
    const r = await lanesRig({ lanes: 2 });
    const asPlans = (xs: readonly { mutantId: string; cu: number }[]) =>
      xs.map((x) => ({ mutantId: x.mutantId, refs: [refIn(x.cu)] }));
    const asked: string[] = [];
    const priv = r.b as unknown as {
      lane: unknown;
      modeOfCall: (id: number) => unknown;
      ensureDaemon: (lane: unknown, mode: { tag: string }) => Promise<void>;
      warmSessionFirst: (lane: unknown, plans: unknown) => Promise<void>;
    };
    priv.modeOfCall = (id: number) => ({ tag: id === MODE_B_CU ? "B" : "A" });
    priv.ensureDaemon = async (_lane, mode) => void asked.push(mode.tag);
    r.b.prepareBatch(asPlans(batch));
    await priv.warmSessionFirst(priv.lane, asPlans(laneZeroUnit));
    return asked;
  }

  const first = { mutantId: "M0001", cu: CU };
  const costly = { mutantId: "M0002", cu: MODE_B_CU };

  test("the costliest unit, in mode B, is taken first: the warm-up still runs in the manifest-first mutant's mode A", async () => {
    expect(await warmModeFor([first, costly], [costly])).toEqual(["A"]);
  });

  test("the other direction: a manifest-first mutant in mode B gives a mode B warm-up, whatever lane 0 took", async () => {
    expect(
      await warmModeFor(
        [
          { mutantId: "M0001", cu: MODE_B_CU },
          { mutantId: "M0002", cu: CU },
        ],
        [{ mutantId: "M0002", cu: CU }],
      ),
    ).toEqual(["B"]);
  });
});
