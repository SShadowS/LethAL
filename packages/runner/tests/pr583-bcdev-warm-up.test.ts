// PR-583 (R1292): `--bcdev-warm-up <Codeunit.Method>`, one uncounted throwaway run before each live bcdev baseline.
// Spec docs/superpowers/specs/2026-12-01-pr583-bcdev-warm-up.md. Every direction is pinned by a test that goes red
// when that direction is reverted.
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { FLAG_OWNERS, parseCliConfig } from "../src/cli";
import type { RunEvent } from "../src/events";
import { type SessionConfig, runSession } from "../src/orchestrator";
import { type SessionReport, renderConsole } from "../src/report";
import { ResultsStore } from "../src/store";
import { servesTestApp } from "./helpers/proven-test-app";
import { removeScratchDirs } from "./helpers/scratch";

const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const TESTS_AL = `codeunit 79100 "Warm Tests"
{
    Subtype = Test;

    [Test]
    procedure Killer()
    begin
    end;

    [Test]
    procedure Other()
    begin
    end;

    [Test]
    procedure Warm()
    begin
    end;
}
`;
const PAGE_TESTS_AL = `codeunit 79101 "Page Tests"
{
    Subtype = Test;

    [Test]
    procedure OpensPage()
    var
        P: TestPage "Customer Card";
    begin
        P.OpenEdit();
    end;
}
`;
const APP_JSON = JSON.stringify({
  id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a93",
  name: "Sandbox PR583 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const TEST_APP_JSON = JSON.stringify({
  id: "11111111-2222-3333-4444-555555555557",
  name: "t",
  publisher: "x",
  version: "1.0.0.0",
});

type Answer = Pick<TestVerdict, "outcome" | "durationMs"> &
  Partial<Pick<TestVerdict, "failureMessage" | "operation">>;

/** bcdev shape. `Killer` fails under any mutant. `warmAnswer` scripts the FIRST unmutated call of `Warm`. */
class Stub implements ExecutionBackend {
  /** Every call: the active mutant (null = unmutated), and the method. */
  readonly calls: { active: string | null; method: string }[] = [];
  deploys = 0;
  private active: string | null = null;
  private warmSeen = 0;
  mutantCalls = 0;
  constructor(
    private readonly kind: "bcdev" | "al-runner-v3",
    private readonly warmAnswer?: Answer,
    /** Run 1 of the resume case: the second mutant call goes in-flight-unknown (the run quarantines unfinished). */
    private readonly strandSecondMutant = false,
  ) {
    if (kind === "bcdev") Object.assign(this, servesTestApp());
  }
  capabilities(): BackendCapabilities {
    return {
      coverage: "procedure",
      deploy: "publish",
      isolation: "session",
      kind: this.kind,
      authoritative: this.kind === "bcdev",
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "al-runner 3.0.0-test", binarySha256: "b".repeat(64) };
  }
  async deploy(): Promise<null> {
    this.deploys += 1;
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    this.active = id;
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    this.calls.push({ active: this.active, method: ref.method });
    if (this.active === null) {
      if (ref.method === "Warm" && this.warmSeen++ === 0 && this.warmAnswer !== undefined)
        return { ref, ...this.warmAnswer };
      return {
        ref,
        outcome: "pass",
        durationMs: 5,
        ...(ref.method === "Killer" || ref.method === "Other"
          ? {
              coverage: {
                granularity: "procedure" as const,
                entries: [{ objectType: "Codeunit", objectId: 79000, procedure: "IsOverBudget" }],
              },
            }
          : {}),
      };
    }
    if (this.strandSecondMutant && ++this.mutantCalls > 1)
      return { ref, outcome: "error", durationMs: 5, operation: "in-flight-unknown" };
    const kills = ref.method === "Killer";
    return {
      ref,
      outcome: kills ? "fail" : "pass",
      durationMs: 5,
      ...(kills ? { failureMessage: "Assert.AreEqual failed" } : {}),
      attestation: { observedAny: true, identityMismatch: false },
    };
  }
}

beforeAll(async () => {
  await initParser();
});
const roots: string[] = [];
afterEach(() => {
  removeScratchDirs(roots.splice(0));
});

async function project(withPageTest = false) {
  const root = mkdtempSync(join(tmpdir(), "lethal-pr583-"));
  roots.push(root);
  await Bun.write(join(root, "app", "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(root, "app", "app.json"), APP_JSON);
  await Bun.write(join(root, "tests", "WarmTests.Codeunit.al"), TESTS_AL);
  if (withPageTest) await Bun.write(join(root, "tests", "PageTests.Codeunit.al"), PAGE_TESTS_AL);
  await Bun.write(join(root, "tests", "app.json"), TEST_APP_JSON);
  return root;
}

let n = 0;
const session = (
  root: string,
  store: ResultsStore,
  backend: Stub,
  extra: Partial<SessionConfig> = {},
  events: RunEvent[] = [],
): Promise<SessionReport> =>
  runSession({
    backend,
    store,
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, `instr-${++n}`),
    selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
    emit: [(e) => events.push(e)],
    ...extra,
  });

/** Each mutant's verdict and killer, by code: what a warm-up must never change. */
const verdicts = (r: SessionReport) =>
  r.mutants.map((m) => `${m.mutantCode} ${m.verdict} ${m.killingTest ?? "-"}`).sort();
/** Unmutated baseline rows the store recorded, by method. */
const baselineRows = (store: ResultsStore, method: string): number =>
  (
    store.db
      .query("SELECT COUNT(*) AS c FROM test_results WHERE mutant_row_id IS NULL AND method = ?")
      .get(method) as { c: number }
  ).c;

describe("PR-583: the warm-up runs once per live baseline, before its first test, and is never counted", () => {
  test("control, no flag: no warm-up call, event or report field", async () => {
    const root = await project();
    const backend = new Stub("bcdev");
    const events: RunEvent[] = [];
    const r = await session(root, new ResultsStore(":memory:"), backend, {}, events);
    expect(backend.calls.filter((c) => c.active === null && c.method === "Warm")).toHaveLength(1);
    expect(events.some((e) => e.type === "baseline-warm-up")).toBe(false);
    expect(r.baselineWarmUps).toBeUndefined();
  });

  test("with the flag: one extra unmutated Warm call FIRST, no extra baseline row, verdicts unchanged, listed", async () => {
    const root = await project();
    const control = await session(root, new ResultsStore(":memory:"), new Stub("bcdev"));
    const backend = new Stub("bcdev");
    const store = new ResultsStore(":memory:");
    const events: RunEvent[] = [];
    const r = await session(root, store, backend, { bcdevWarmUp: "Warm Tests.Warm" }, events);
    const unmutated = backend.calls.filter((c) => c.active === null);
    expect(unmutated[0]?.method).toBe("Warm");
    expect(unmutated.filter((c) => c.method === "Warm")).toHaveLength(2);
    expect(baselineRows(store, "Warm")).toBe(1);
    expect(verdicts(r)).toEqual(verdicts(control));
    expect(r.counts).toEqual(control.counts);
    expect(r.baselineWarmUps).toEqual([
      { batchIndex: 0, test: "Warm Tests.Warm", outcome: "pass", durationMs: 5 },
    ]);
    expect(events.filter((e) => e.type === "baseline-warm-up")).toHaveLength(1);
    expect(renderConsole(r)).toContain("baseline warm-up: 1 throwaway run(s) of Warm Tests.Warm");
  });

  test("a failing or timed-out warm-up changes no verdict and adds no baseline row", async () => {
    const root = await project();
    const control = await session(root, new ResultsStore(":memory:"), new Stub("bcdev"));
    for (const answer of [
      { outcome: "fail", durationMs: 7, failureMessage: "cold" },
      { outcome: "timeout", durationMs: 120_000 },
    ] as const) {
      const store = new ResultsStore(":memory:");
      const r = await session(root, store, new Stub("bcdev", answer), {
        bcdevWarmUp: "Warm Tests.Warm",
      });
      expect(verdicts(r)).toEqual(verdicts(control));
      expect(r.counts).toEqual(control.counts);
      expect(r.baselineGreen).toBe(control.baselineGreen);
      expect(baselineRows(store, "Warm")).toBe(1);
      expect(r.baselineWarmUps?.[0]?.outcome).toBe(answer.outcome);
      expect(r.quarantined).toBeUndefined();
    }
  });

  test("an --exclude-test test may serve: it runs once as the warm-up and never otherwise", async () => {
    const root = await project();
    const backend = new Stub("bcdev");
    const store = new ResultsStore(":memory:");
    const control = await session(root, new ResultsStore(":memory:"), new Stub("bcdev"), {
      excludeTests: ["Warm Tests.Warm"],
    });
    const r = await session(root, store, backend, {
      excludeTests: ["Warm Tests.Warm"],
      bcdevWarmUp: "Warm Tests.Warm",
    });
    expect(backend.calls.filter((c) => c.method === "Warm")).toEqual([
      { active: null, method: "Warm" },
    ]);
    expect(baselineRows(store, "Warm")).toBe(0);
    expect(verdicts(r)).toEqual(verdicts(control));
  });

  test("an in-flight-unknown warm-up stops the session as a baseline test's would: quarantined, no baseline run", async () => {
    const root = await project();
    const backend = new Stub("bcdev", {
      outcome: "error",
      durationMs: 5,
      operation: "in-flight-unknown",
    });
    const store = new ResultsStore(":memory:");
    const events: RunEvent[] = [];
    const r = await session(root, store, backend, { bcdevWarmUp: "Warm Tests.Warm" }, events);
    expect(r.quarantined).toBeDefined();
    expect(backend.calls).toEqual([{ active: null, method: "Warm" }]);
    expect(baselineRows(store, "Killer") + baselineRows(store, "Other")).toBe(0);
    expect(r.baselineWarmUps?.[0]?.stopped).toBe(true);
    // The baseline loop sends nothing after a stopping warm-up, so the baseline phase closes in order. Without the
    // guard its first call would throw on the unsafe latch and skip this `phase-left` (measured, PR-583 red check).
    const at = events.findIndex((e) => e.type === "baseline-warm-up");
    expect(events[at + 1]?.type).toBe("phase-left");
  });

  test("a resume that reuses the baseline snapshot runs no warm-up, and the flag does not block the resume", async () => {
    const root = await project();
    const store = new ResultsStore(":memory:");
    const first = await session(root, store, new Stub("bcdev", undefined, true));
    expect(first.quarantined).toBeDefined();
    const backend = new Stub("bcdev");
    const events: RunEvent[] = [];
    const r = await session(
      root,
      store,
      backend,
      { bcdevWarmUp: "Warm Tests.Warm", resume: "last" },
      events,
    );
    expect(r.resumedFrom).toBeDefined();
    expect(
      events.some((e) => e.type === "warning" && e.message.includes("baseline was not re-run")),
    ).toBe(true);
    expect(backend.calls.filter((c) => c.active === null && c.method === "Warm")).toEqual([]);
    expect(events.some((e) => e.type === "baseline-warm-up")).toBe(false);
  });
});

describe("PR-583: refusals", () => {
  test("a name matching no test is refused before any deploy", async () => {
    const root = await project();
    const backend = new Stub("bcdev");
    await expect(
      session(root, new ResultsStore(":memory:"), backend, { bcdevWarmUp: "Warm Tests.Nope" }),
    ).rejects.toThrow(/--bcdev-warm-up matched no test for "Warm Tests.Nope"/);
    expect(backend.deploys).toBe(0);
    expect(backend.calls).toEqual([]);
  });

  test("a test that may open a TestPage is refused", async () => {
    const root = await project(true);
    await expect(
      session(root, new ResultsStore(":memory:"), new Stub("bcdev"), {
        bcdevWarmUp: "Page Tests.OpensPage",
      }),
    ).rejects.toThrow(/may open a TestPage/);
  });

  test("any backend but bcdev is refused", async () => {
    const root = await project();
    await expect(
      session(root, new ResultsStore(":memory:"), new Stub("al-runner-v3"), {
        bcdevWarmUp: "Warm Tests.Warm",
      }),
    ).rejects.toThrow(/--bcdev-warm-up is for the bcdev backend/);
  });

  test("CLI: parsed, refused empty and with --dry-run, and a run-only flag", () => {
    const base = ["run", "--project", "p", "--tests", "t", "--backend", "bcdev"];
    expect(parseCliConfig([...base, "--bcdev-warm-up", "Warm Tests.Warm"])).toMatchObject({
      bcdevWarmUp: "Warm Tests.Warm",
    });
    expect(parseCliConfig(base)).not.toHaveProperty("bcdevWarmUp");
    expect(() => parseCliConfig([...base, "--bcdev-warm-up", " "])).toThrow(
      /--bcdev-warm-up requires a test name/,
    );
    expect(() =>
      parseCliConfig([...base, "--bcdev-warm-up", "Warm Tests.Warm", "--dry-run"]),
    ).toThrow(/--bcdev-warm-up has no effect with --dry-run/);
    expect(FLAG_OWNERS.find((f) => f.flag === "bcdev-warm-up")?.owners).toEqual(["run"]);
  });
});
