/**
 * PR-556 (R1279): the hybrid run's gate, as pure functions.
 *
 * Spec: docs/superpowers/specs/2026-12-01-hybrid-v3-bc.md (r2: amendment 1 overrides §3). A bcdev run given an
 * al-runner-v3 report keeps v3's verdict for a mutant only when every rule here holds; everything else runs on BC.
 * Opt-in, non-authoritative: nothing here changes a default.
 *
 * Two halves:
 *   - `checkHybridRun`: the run-level checks R1-R7. Each refusal is a typed error extending `Error` directly, thrown
 *     before any verdict is trusted. A fact that is not recorded refuses by name (unknown is not equal).
 *   - `gateMutant`: G1-G7 for one mutant, given BC's covering tests from this batch's coverage split (`C_bc`, never
 *     `coveringTests`) and v3's red set.
 */
import { createHash } from "node:crypto";
import type { ScopeFacts } from "./confirm";
import { assertSameScope } from "./confirm";
import type { MutantOutcome } from "./report";

// --- run-level checks (R1-R7) --------------------------------------------------------------

/**
 * What decides v3's verdicts beyond the source (amendment 1 item 8): the binary and every verdict-moving setting.
 * The setting names are resume's fingerprint fields (`SessionFingerprintInput`, resume.ts), the one list of what can
 * move a v3 verdict. BC's platform build and v3's dependency symbols are part of it.
 */
export interface HybridConfiguration {
  readonly binarySha256: string;
  /** Resume's verdict-moving v3 settings, as recorded on the v3 report (`v3Settings`). */
  readonly v3Settings: Readonly<Record<string, string | boolean>>;
  readonly v3DependencySourceSha256: string;
  readonly bcPlatformBuild: string;
}

/** The canonical text of a configuration: sorted keys, so two equal configurations compare equal as strings. */
export function configurationKey(c: HybridConfiguration): string {
  const settings = Object.keys(c.v3Settings)
    .sort()
    .map((k) => [k, c.v3Settings[k]]);
  return JSON.stringify([c.binarySha256, settings, c.v3DependencySourceSha256, c.bcPlatformBuild]);
}

/** The facts the run-level checks read. `undefined` is "not recorded", which refuses. */
export interface HybridRunFacts {
  readonly v3: {
    readonly backend: string;
    /** confirm's `partialReason`, or undefined when the report is complete. */
    readonly partialReason: string | undefined;
    readonly duplicateKeys: readonly string[];
    readonly scope: ScopeFacts;
    readonly testSourceSha256: string | undefined;
    readonly coverageMode: string | undefined;
    readonly guiAllowed: boolean | undefined;
    readonly binarySha256: string | undefined;
    readonly v3Settings: Readonly<Record<string, string | boolean>> | undefined;
    readonly dependencySourceSha256: string | undefined;
    /** Qualified names of the tests in v3's scope (`testMethods`), and of those that passed at every batch. */
    readonly testsInScope: readonly string[] | undefined;
    readonly baselinePassed: readonly string[] | undefined;
    /** R443's digest of the numbered identity entries: equal on both sides, or the keys may name other mutants. */
    readonly numberingDigest: string | undefined;
    /** PR-558 (N9): the CONTENT set of the test .al files v3 compiled (its local test folder). */
    readonly testAlSetSha256: string | undefined;
  };
  readonly bc: {
    readonly backend: string;
    readonly scope: ScopeFacts;
    readonly testSourceSha256: string | undefined;
    readonly coverageMode: string;
    readonly guiAllowed: boolean;
    readonly numberingDigest: string | undefined;
    /** PR-558 (N9): the CONTENT set of the published test app's .al entries: what BC actually runs. */
    readonly publishedTestAlSetSha256: string | undefined;
  };
}

export class HybridPublishedTestSourceMismatchError extends Error {
  constructor(v3: string, bc: string) {
    super(
      `hybrid-published-test-source-mismatch: the test app BC serves is not the test source v3 compiled (v3 ${v3}, published ${bc}). Publish the test app built from this source, then re-run (R56, N9).`,
    );
    this.name = "HybridPublishedTestSourceMismatchError";
  }
}

export class HybridNumberingMismatchError extends Error {
  constructor(v3: string, bc: string) {
    super(
      `hybrid-numbering-mismatch: the two sides numbered their mutants differently (numberingDigest v3 ${v3}, bc ${bc}), so a key may name another mutant (R443). Run both sides on one source and scope.`,
    );
    this.name = "HybridNumberingMismatchError";
  }
}

export class HybridInputNotV3Error extends Error {
  constructor(backend: string) {
    super(
      `hybrid-input-not-v3: --hybrid-from needs a report an al-runner-v3 run wrote; this one is from "${backend}".`,
    );
    this.name = "HybridInputNotV3Error";
  }
}
/** PR-739: a measurement of an al-runner build never feeds the hybrid gate (its verdicts would be trusted unmarked). */
export class HybridInputMeasureModeError extends Error {
  constructor(measure: string) {
    super(
      `hybrid-input-measure-mode: --hybrid-from's report is a measure-mode run (--al-runner-measure ${measure}), a measurement of an al-runner build; the hybrid gate never trusts its verdicts (PR-739).`,
    );
    this.name = "HybridInputMeasureModeError";
  }
}
export class HybridBackendNotBcdevError extends Error {
  constructor(backend: string) {
    super(
      `hybrid-backend-not-bcdev: --hybrid-from runs on the bcdev backend only; this run is "${backend}".`,
    );
    this.name = "HybridBackendNotBcdevError";
  }
}
export class HybridInputPartialError extends Error {
  constructor(reason: string) {
    super(
      `hybrid-input-partial: the v3 report is not complete (${reason}). Finish the v3 run first.`,
    );
    this.name = "HybridInputPartialError";
  }
}
export class HybridDuplicateKeyError extends Error {
  constructor(keys: readonly string[]) {
    super(
      `hybrid-duplicate-key: the v3 report holds ${keys.length} key(s) twice: ${keys.slice(0, 5).join(", ")}`,
    );
    this.name = "HybridDuplicateKeyError";
  }
}
export class HybridFactNotRecordedError extends Error {
  constructor(
    readonly side: "v3" | "bc",
    readonly fact: string,
  ) {
    super(
      `hybrid-fact-not-recorded: the ${side} report does not record ${fact}, and the hybrid gate refuses an unknown (spec r2, amendment 1). Re-run the ${side} side on a LethAL that records it.`,
    );
    this.name = "HybridFactNotRecordedError";
  }
}
export class HybridTestSourceMismatchError extends Error {
  constructor(v3: string, bc: string) {
    super(
      `hybrid-test-source-mismatch: the test project differs (testSourceSha256 v3 ${v3}, bc ${bc}). Run both sides on one test source.`,
    );
    this.name = "HybridTestSourceMismatchError";
  }
}
export class HybridCoverageModeError extends Error {
  constructor(side: "v3" | "bc", mode: string) {
    super(
      `hybrid-coverage-mode: the ${side} side ran with coverage "${mode}"; the gate needs ${side === "v3" ? '"al-runner"' : '"fenced" or "procedure"'} (R4).`,
    );
    this.name = "HybridCoverageModeError";
  }
}
export class HybridSessionKindError extends Error {
  constructor(v3: boolean, bc: boolean) {
    super(
      `hybrid-session-kind: GuiAllowed differs (v3 ${v3}, bc ${bc}). Set alRunnerV3.noClient on the v3 run so its session matches BC's web-service session (R895, R907). It cannot be used where al-runner refuses the tests without a client because the login events are not pinned (upstream #10683, seen on Document Output): then this gate cannot pass, and --confirm-from, which does not compare session kinds, is the way to check v3's survivors on BC (R1411).`,
    );
    this.name = "HybridSessionKindError";
  }
}
export class HybridReachPruneError extends Error {
  constructor() {
    super(
      "hybrid-reach-prune: the v3 run pruned covering tests (LETHAL_V3_REACH_PRUNE=on), so a survivor did not run every covering test (R6).",
    );
    this.name = "HybridReachPruneError";
  }
}
export class HybridUnprovenConfigurationError extends Error {
  constructor(readonly key: string) {
    super(
      `hybrid-unproven-configuration: this al-runner configuration has not passed the hybrid evidence run (spec §7, E3), so none of its verdicts is trusted. Configuration: ${key}`,
    );
    this.name = "HybridUnprovenConfigurationError";
  }
}

/**
 * R1, R2, R4, R5, R6, before any deploy; then R3 (`provenConfiguration`) once BC's build has been read on the leased
 * server (the first batch); R7 (`checkBatchTests`) after each BC baseline. Throws the first refusal.
 */
export function checkHybridRun(f: HybridRunFacts): void {
  if (f.bc.backend !== "bcdev") throw new HybridBackendNotBcdevError(f.bc.backend);
  if (f.v3.backend !== "al-runner-v3") throw new HybridInputNotV3Error(f.v3.backend);
  // R1
  if (f.v3.partialReason !== undefined) throw new HybridInputPartialError(f.v3.partialReason);
  if (f.v3.duplicateKeys.length > 0) throw new HybridDuplicateKeyError(f.v3.duplicateKeys);
  // R2 (the test source under its own name, then confirm's scope check, which since R1567 has the other files too)
  const v3Tests = need("v3", "testSourceSha256", f.v3.testSourceSha256);
  const bcTests = need("bc", "testSourceSha256", f.bc.testSourceSha256);
  if (v3Tests !== bcTests) throw new HybridTestSourceMismatchError(v3Tests, bcTests);
  assertSameScope(f.v3.scope, f.bc.scope);
  // PR-558 (N9): BC runs the PUBLISHED test app, not the local folder; its source set must be what v3 compiled.
  const v3Set = need("v3", "testAlSetSha256", f.v3.testAlSetSha256);
  const published = need(
    "bc",
    "publishedTestAlSetSha256 (the served test app's source: a source-less package cannot be compared)",
    f.bc.publishedTestAlSetSha256,
  );
  if (v3Set !== published) throw new HybridPublishedTestSourceMismatchError(v3Set, published);
  const v3Numbering = need("v3", "numberingDigest", f.v3.numberingDigest);
  const bcNumbering = need("bc", "numberingDigest", f.bc.numberingDigest);
  if (v3Numbering !== bcNumbering) throw new HybridNumberingMismatchError(v3Numbering, bcNumbering);
  // R4
  const v3Mode = need("v3", "coverageMode", f.v3.coverageMode);
  if (v3Mode !== "al-runner") throw new HybridCoverageModeError("v3", v3Mode);
  if (f.bc.coverageMode !== "fenced" && f.bc.coverageMode !== "procedure") {
    throw new HybridCoverageModeError("bc", f.bc.coverageMode);
  }
  // R5 (amendment 1 item 9: guiAllowed only)
  const gui = need("v3", "the execution context's guiAllowed", f.v3.guiAllowed);
  if (gui !== f.bc.guiAllowed) throw new HybridSessionKindError(gui, f.bc.guiAllowed);
  // R6
  const settings = need("v3", "v3Settings", f.v3.v3Settings);
  if (settings.v3ReachPrune === true) throw new HybridReachPruneError();
  need("v3", "testMethods", f.v3.testsInScope);
  need("v3", "baselinePassed", f.v3.baselinePassed);
  need("v3", "the execution context's binarySha256", f.v3.binarySha256);
  need("v3", "dependencySourceSha256", f.v3.dependencySourceSha256);
}

/** The Microsoft Base Application's app id: its installed version is the BC build in the proven configuration. */
export const BASE_APPLICATION_ID = "437dbf0e-84ff-417a-965d-ed2bb9650972";

/**
 * R3: the run's configuration key, refused unless it is on the proven list.
 * @param bcPlatformBuild the installed Base Application version(s) read by app id; not exactly one refuses.
 * @param proven the committed list of configuration keys that passed E3 (`hybrid-proven-configs.json`).
 */
export function provenConfiguration(
  f: HybridRunFacts,
  bcPlatformBuild: readonly string[] | undefined,
  proven: readonly string[],
): { readonly key: string; readonly bcPlatformBuild: string } {
  const builds = need(
    "bc",
    "the BC platform build (the installed Base Application version)",
    bcPlatformBuild,
  );
  const [build] = builds;
  if (builds.length !== 1 || build === undefined) {
    throw new HybridFactNotRecordedError(
      "bc",
      `one installed Base Application version (found ${builds.length})`,
    );
  }
  const key = configurationKey({
    binarySha256: need("v3", "the execution context's binarySha256", f.v3.binarySha256),
    v3Settings: need("v3", "v3Settings", f.v3.v3Settings),
    v3DependencySourceSha256: need("v3", "dependencySourceSha256", f.v3.dependencySourceSha256),
    bcPlatformBuild: build,
  });
  if (!proven.includes(key)) throw new HybridUnprovenConfigurationError(key);
  return { key, bcPlatformBuild: build };
}

function need<T>(side: "v3" | "bc", fact: string, v: T | undefined): T {
  if (v === undefined) throw new HybridFactNotRecordedError(side, fact);
  return v;
}

export class HybridTestSetMismatchError extends Error {
  constructor(onlyV3: readonly string[], onlyBc: readonly string[]) {
    super(
      `hybrid-test-set-mismatch: the two sides name different tests (R7): only on v3 [${onlyV3.slice(0, 5).join(", ")}${onlyV3.length > 5 ? ", ..." : ""}] (${onlyV3.length}), only on BC [${onlyBc.slice(0, 5).join(", ")}${onlyBc.length > 5 ? ", ..." : ""}] (${onlyBc.length}).`,
    );
    this.name = "HybridTestSetMismatchError";
  }
}

/** R7: BC's baseline (any batch) names exactly v3's tests in scope. */
export function checkBatchTests(v3InScope: readonly string[], bcBaseline: readonly string[]): void {
  const a = new Set(v3InScope);
  const b = new Set(bcBaseline);
  const onlyV3 = [...a].filter((t) => !b.has(t)).sort();
  const onlyBc = [...b].filter((t) => !a.has(t)).sort();
  if (onlyV3.length > 0 || onlyBc.length > 0) throw new HybridTestSetMismatchError(onlyV3, onlyBc);
}

// --- per-mutant gate -----------------------------------------------------------------------

/** The first rule a row fails, or `trusted`. Codes as in the spec's §3.2. */
export type HybridGateReason =
  | "v3-verdict"
  | "v3-path"
  | "bc-no-coverage"
  | "v3-red-test"
  | "v3-did-not-run"
  | "unconfirmable-kill"
  | "kill-mechanism"
  /** R1523: something changed during the run, so no v3 verdict is taken over (`gateBatch`). */
  | "changed-during-run"
  | "trusted";

/** `bc`: BC runs it. `bc-baseline`: BC's own baseline scores it `no-coverage` (no covering test on BC), so no mutant
 *  run happens on either side. `v3-gated`: v3's verdict stands. */
export type HybridSource = "bc" | "bc-baseline" | "v3-gated";

export interface HybridGateDecision {
  readonly source: HybridSource;
  readonly reason: HybridGateReason;
  /**
   * Amendment 1 item 7: set on EVERY v3 kill whose killer is not among BC's covering tests, whatever the reason.
   * `test` is the qualified killer when it resolved to exactly one covering test, else v3's bare name.
   */
  readonly v3OnlyKill?: { readonly test: string; readonly resolved: boolean };
  /** Amendment 2 item 1: on a trusted row, how many of BC's covering tests had an R907-flagged pass on v3. Absent: 0. */
  readonly flaggedCovering?: number;
}

/**
 * Note tags a trusted row may carry (amendment 1 item 3: an ALLOW-list). Empty: a row with any note goes to BC.
 * A tag joins only with evidence that it never marks a path BC does not take.
 */
export const HYBRID_SAFE_NOTE_TAGS: readonly string[] = [];

/**
 * Amendment 1 item 1: v3's `killingTest` is the bare method name. Resolve it through the row's own qualified
 * `coveringTests`: exactly one `Codeunit.method` whose method part equals it. Zero or several: undefined.
 */
export function resolveKiller(
  row: Pick<MutantOutcome, "killingTest" | "coveringTests">,
): string | undefined {
  const bare = row.killingTest;
  if (bare === undefined || bare === "") return undefined;
  const hits = row.coveringTests.filter((q) => q.slice(q.lastIndexOf(".") + 1) === bare);
  return hits.length === 1 ? hits[0] : undefined;
}

/** G2: the row was reached by v3's ordinary path and carries no note outside the allow-list. */
function ordinaryPath(row: MutantOutcome): boolean {
  if (row.aloneRecheck !== undefined || row.shapedRecheck !== undefined) return false;
  if (row.withheldKill !== undefined || row.carried === true) return false;
  const note = row.failureNote ?? "";
  if (note.trim() === "") return true;
  let rest = note;
  for (const tag of HYBRID_SAFE_NOTE_TAGS) rest = rest.split(tag).join("");
  return rest.trim() === "";
}

/** G7: al-runner's refusal marker (`out-of-scope:`) in a kill's text, or no text at all, is not a test noticing. */
function killTextIsATest(text: string | undefined): boolean {
  if (text === undefined || text.trim() === "") return false;
  return !/\bout-of-scope:\s/.test(text);
}

/**
 * G1-G7 for one v3 row.
 * @param cBc BC's covering tests of this mutant from this batch's coverage split (qualified names).
 * @param redV3 v3's tests that did not pass at every v3 baseline batch (qualified names), see `v3RedTests`.
 * @param flaggedV3 v3's R907-flagged passes (amendment 2 item 1: passed for G4, counted on a trusted row).
 */
export function gateMutant(
  row: MutantOutcome,
  cBc: readonly string[],
  redV3: ReadonlySet<string>,
  flaggedV3: ReadonlySet<string> = new Set(),
): HybridGateDecision {
  const bcSet = new Set(cBc);
  const isKill = row.verdict === "killed";
  const killer = isKill ? resolveKiller(row) : undefined;
  const v3OnlyKill =
    isKill && (killer === undefined || !bcSet.has(killer))
      ? { test: killer ?? row.killingTest ?? "", resolved: killer !== undefined }
      : undefined;

  const reason = ((): HybridGateReason => {
    if (row.verdict !== "killed" && row.verdict !== "survived") return "v3-verdict"; // G1
    if (!ordinaryPath(row)) return "v3-path"; // G2
    if (cBc.length === 0) return "bc-no-coverage"; // G3
    if (cBc.some((t) => redV3.has(t))) return "v3-red-test"; // G4
    if (row.verdict === "survived") {
      const v3Ran = new Set(row.coveringTests);
      if (cBc.some((t) => !v3Ran.has(t))) return "v3-did-not-run"; // G5
      return "trusted";
    }
    if (v3OnlyKill !== undefined) return "unconfirmable-kill"; // G6
    if (!killTextIsATest(row.killingTestFailure)) return "kill-mechanism"; // G7
    return "trusted";
  })();

  const source: HybridSource =
    cBc.length === 0 ? "bc-baseline" : reason === "trusted" ? "v3-gated" : "bc";
  const flaggedCovering = reason === "trusted" ? cBc.filter((t) => flaggedV3.has(t)).length : 0;
  return {
    source,
    reason,
    ...(v3OnlyKill !== undefined ? { v3OnlyKill } : {}),
    ...(flaggedCovering > 0 ? { flaggedCovering } : {}),
  };
}

/**
 * The audit draw (spec §4, as amendment 2 restates it). Batches are gated one at a time, so the run's trusted total
 * is not known until the last baseline. Each trusted row is audited when a seeded hash of its key falls under its
 * stratum's rate: `(n / 2) / v3Kills` for kills and `(n / 2) / v3Survivors` for survivors (both counted from the v3
 * report before any deploy, so the rate never depends on batch order). Resume draws the same keys. The expected
 * count is about `n` times the trusted share, and the printed count is the real one.
 */
export interface AuditRates {
  readonly killed: number;
  readonly survived: number;
}

export function auditRates(n: number, v3Kills: number, v3Survivors: number): AuditRates {
  if (!Number.isInteger(n) || n < 0)
    throw new Error(`auditRates: n must be a whole number >= 0, got ${n}`);
  const rate = (count: number): number => (count === 0 ? 0 : Math.min(1, n / 2 / count));
  return { killed: rate(v3Kills), survived: rate(v3Survivors) };
}

/** True when this trusted row is drawn. `verdict` is v3's (`killed` or `survived`). */
export function isAudited(
  key: string,
  verdict: "killed" | "survived",
  seed: string,
  rates: AuditRates,
): boolean {
  const rate = rates[verdict];
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  const h = createHash("sha256").update(`${seed}|${key}`).digest("hex");
  return Number.parseInt(h.slice(0, 8), 16) / 0x1_0000_0000 < rate;
}

/**
 * Amendment 1 item 6: v3's red set is every test in scope MINUS the tests that passed at every v3 baseline batch.
 * `passed` is the report's `baselinePassed` (absent on an older report: refused by `checkHybridRun`). The fold leaves
 * out of it a pass whose R907 flag state is unknown (R949), so such a test is red here (amendment 2 item 1).
 */
export function v3RedTests(
  inScope: readonly string[],
  passed: readonly string[],
): ReadonlySet<string> {
  const ok = new Set(passed);
  return new Set(inScope.filter((t) => !ok.has(t)));
}
