/**
 * Per-mutant healthy-path regression guard, wired into the live env-gated itests (Task 15,
 * design spec §14). `mutant-equality.ts`'s `normalizeForComparison`/`diffMutants` already do the
 * pure comparison work (semantic-identity-keyed — astHash/codeunitName/operatorName/
 * operatorMajor, never mutantCode or file:line, ignoring nondeterministic fields like duration/
 * runId/version/artifactId); this module adds the one piece those pure functions deliberately
 * don't own — durable storage of a COMMITTED baseline on disk, so a live itest run compares
 * against a known-good history, not just against itself.
 *
 * `bcdev.itest.ts`/`al-runner.itest.ts` already run the session twice per invocation and assert
 * `shape(first) === shape(second)` — that only proves same-PROCESS determinism (two runs THIS
 * invocation agree). It says nothing about a real regression introduced since the last time the
 * itest was run: two runs of a silently-broken build could still agree with each other. This
 * closes that gap by diffing against a file committed to the repo.
 *
 * R332: an itest never records a frozen baseline silently. `assertGateBaseline` refuses a missing
 * file and records only when `LETHAL_ITEST_RECORD_BASELINE` names it; every write is exclusive
 * (`wx`), so nothing is ever overwritten; a record run always fails, with exit 3 in the gate.
 * `assertMatchesBaseline` still records an absent file, which is `campaign freeze`'s job alone.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { BCDEV_CLIENT } from "../src/backend";
import type { CoverageMode } from "../src/backend";
import { COVERAGE_MODE_SET } from "../src/backend";
import type { SessionReport } from "../src/report";
import { bareHashRows, canonical, compareMutants, normalizeForComparison } from "./mutant-equality";
import type { MutantComparison, NormalizedMutant } from "./mutant-equality";

/**
 * Deterministic on-disk ordering — a baseline file's diff must never depend on report order.
 *
 * Key alone is not a total order: a semantic identity legitimately repeats (see `diffMutants`'s
 * multiset comparison — `tables.baseline.json` holds one six-deep group), and `Array#sort` is
 * stable, so within such a group the file would otherwise inherit report order verbatim. Two
 * re-records of the same verdicts could then differ as text while comparing equal. `canonical`
 * breaks the tie on the compared fields themselves.
 */
function sortedForDisk(mutants: readonly NormalizedMutant[]): NormalizedMutant[] {
  return [...mutants].sort(
    (a, b) => a.key.localeCompare(b.key) || canonical(a).localeCompare(canonical(b)),
  );
}

/**
 * R556: a committed per-mutant baseline, gate or stage. Two on-disk forms, both read:
 *   - a plain list of rows: recorded before R556 (or, for a stage, before R355), so the identity
 *     scheme and coverage mode are unknown, never assumed;
 *   - `{ "identityScheme"?: <integer>, "coverageMode"?: <mode>, "entries": [rows] }`: what a gate
 *     record (R556) and `campaign freeze` (R355, R556) write.
 */
export interface GateBaseline {
  readonly identityScheme?: number | undefined;
  readonly coverageMode?: CoverageMode | undefined;
  /** PR-479: the backend a stage was frozen on. Absent: frozen before PR-479 (a headless bcdev stage, never a client one). */
  readonly backend?: string | undefined;
  readonly entries: NormalizedMutant[];
}

const OBJECT_KEYS = new Set(["identityScheme", "coverageMode", "backend", "entries"]);

/**
 * Parses a committed baseline's raw JSON. Refuses one with no rows: an empty baseline would
 * silently match an empty-mutant report, which is this project's signature bug (empty-vs-empty
 * "matches"). Refuses any shape but the two above, and a non-integer scheme or unknown mode. A
 * parse failure is wrapped with the file's path and the remedy, never a bare SyntaxError.
 */
export function parseGateBaseline(
  baselineRaw: string,
  baselinePath: string,
  remedy: string,
): GateBaseline {
  let parsed: unknown;
  try {
    parsed = JSON.parse(baselineRaw);
  } catch (err) {
    throw new Error(`${baselinePath} is not valid JSON (${(err as Error).message}).\n${remedy}`);
  }
  // A list, or anything that is not an object (null, a string): `rowsOf` refuses all but a
  // non-empty list.
  if (Array.isArray(parsed) || parsed === null || typeof parsed !== "object") {
    return { entries: rowsOf(parsed, baselinePath, remedy) };
  }
  const obj = parsed as Record<string, unknown>;
  if (
    Object.keys(obj).some((k) => !OBJECT_KEYS.has(k)) ||
    (obj.identityScheme !== undefined && !Number.isInteger(obj.identityScheme)) ||
    (obj.coverageMode !== undefined && !isCoverageMode(obj.coverageMode)) ||
    (obj.backend !== undefined && (typeof obj.backend !== "string" || obj.backend === ""))
  ) {
    throw new Error(
      `${baselinePath} is neither a list of mutant rows nor {"identityScheme"?: <integer>, "coverageMode"?: <one of ${Object.keys(COVERAGE_MODES).join(", ")}>, "entries": [...]}. Refusing to read a baseline of unknown shape.\n${remedy}`,
    );
  }
  const { identityScheme, coverageMode, backend } = obj;
  return {
    ...(typeof identityScheme === "number" ? { identityScheme } : {}),
    ...(isCoverageMode(coverageMode) ? { coverageMode } : {}),
    ...(typeof backend === "string" ? { backend } : {}),
    entries: rowsOf(obj.entries, baselinePath, remedy),
  };
}

/** R556: the one reader every itest and script uses for a committed `*.baseline.json`. */
export async function readGateBaseline(baselinePath: string): Promise<GateBaseline> {
  return parseGateBaseline(
    await readFile(baselinePath, "utf8"),
    baselinePath,
    "Refusing to compare against it; a committed baseline is changed only by a pre-committed record run (R332).",
  );
}

function rowsOf(parsed: unknown, baselinePath: string, remedy: string): NormalizedMutant[] {
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(
      `${baselinePath} holds no mutant rows. A committed baseline must be a non-empty array of mutant rows.\n${remedy}`,
    );
  }
  return parsed as NormalizedMutant[];
}

/** R355: the closed set a stage baseline's `coverageMode` may hold. Exhaustive by type. */
const COVERAGE_MODES: Record<CoverageMode, true> = COVERAGE_MODE_SET; // PR-511: one list, in backend.ts

export function isCoverageMode(value: unknown): value is CoverageMode {
  return typeof value === "string" && Object.hasOwn(COVERAGE_MODES, value);
}

/**
 * R355: a campaign stage baseline. Two on-disk forms, both read:
 *   - a plain list of rows: frozen before R355, so the coverage mode it was measured under is
 *     UNKNOWN (`coverageMode: undefined`), never assumed;
 *   - `{ "coverageMode": <mode>, "identityScheme"?: <integer>, "entries": [rows] }`: what
 *     `campaign freeze` writes from R355 on (the scheme from R556 on).
 * The object form of a stage REQUIRES its coverage mode; `parseGateBaseline` reads both forms.
 */
export interface StageBaseline {
  readonly coverageMode: CoverageMode | undefined;
  readonly identityScheme: number | undefined;
  /** PR-479: see `GateBaseline.backend`. */
  readonly backend: string | undefined;
  readonly entries: NormalizedMutant[];
}

export function parseStageBaseline(
  baselineRaw: string,
  baselinePath: string,
  remedy: string,
): StageBaseline {
  const read = parseGateBaseline(baselineRaw, baselinePath, remedy);
  if (read.coverageMode === undefined && !Array.isArray(JSON.parse(baselineRaw))) {
    throw new Error(
      `${baselinePath} is neither a list of mutant rows nor {"coverageMode": <one of ${Object.keys(COVERAGE_MODES).join(", ")}>, "identityScheme"?: <integer>, "entries": [...]}. Refusing to read a stage baseline of unknown shape.\n${remedy}`,
    );
  }
  return {
    coverageMode: read.coverageMode,
    identityScheme: read.identityScheme,
    backend: read.backend,
    entries: read.entries,
  };
}

/**
 * PR-479: the refusal when a stage was frozen on one side of the bcdev-client line and the report ran on the
 * other. A stage with no recorded backend predates PR-479 and is a headless one. Other pairs are not refused
 * here (a v3 report may still be compared). `undefined` = compare.
 */
export function stageBackendMismatch(
  what: string,
  stage: string,
  stageBackend: string | undefined,
  reportBackend: string | undefined,
): Error | undefined {
  const frozen = stageBackend ?? "bcdev";
  const ran = reportBackend ?? "bcdev";
  if (frozen === ran) return undefined;
  if (frozen !== BCDEV_CLIENT && ran !== BCDEV_CLIENT) return undefined;
  return new Error(
    `bcdev-client-never-mixed: ${what}: stage ${stage} was frozen on backend ${frozen} and this report ran on backend ${ran}. A ${BCDEV_CLIENT} run and a headless run are never compared: coverage is off on one and not on the other, so a per-mutant match would prove nothing (PR-479).`,
  );
}

/**
 * R355: the refusal when a stage was frozen under one coverage mode and the report ran under
 * another. An unreached mutant is `no-coverage` in one mode and `survived` in the other, so a
 * per-mutant match across modes proves nothing.
 */
export function coverageModeMismatch(
  what: string,
  stage: string,
  stageMode: CoverageMode,
  reportMode: CoverageMode,
): Error {
  return new Error(
    `${what}: stage ${stage} was frozen under coverageMode "${stageMode}" and this report ran under coverageMode "${reportMode}". Refusing to compare across coverage modes (R355): an unreached mutant is no-coverage in one mode and survived in another, so a per-mutant match would prove nothing. Re-run under "${stageMode}", or freeze a new stage under "${reportMode}".`,
  );
}

/** R355: the statement a stage frozen before R355 carries wherever it is compared. */
export function stageModeUnverified(stage: string): string {
  return `coverage mode UNVERIFIED: stage ${stage} predates coverageMode in its baseline (frozen before R355), so the mode it was measured under is unknown. A matching no-coverage or survived verdict proves nothing across coverage modes. Re-freeze the stage under the intended mode to make this comparison strict.`;
}

/**
 * R296: reads `err.stack` once, where the error is made. Bun builds the stack string on the first
 * read, and if a garbage collection runs before that read, an async-thrown Error's stack comes out
 * as a bare `Error` plus frames, with no message (oven-sh/bun#34398). Every gate prints
 * `err.stack ?? err.message`, so on a long live run the per-mutant difference lines were lost.
 * One read here fixes the string before a later collection can drop the message.
 */
function withStack<E extends Error>(err: E): E {
  void err.stack;
  return err;
}

/**
 * R556: what a compare could not check about mutant identity, as one line, or undefined when the
 * baseline and the run share a recorded scheme and every paired row's text was compared.
 */
export function identityStatement(
  label: string,
  baselineScheme: number | undefined,
  currentScheme: number | undefined,
  cmp: MutantComparison,
): string | undefined {
  if (baselineScheme === undefined) {
    return `${label}: baseline predates R556 (no identity scheme, no mutated-text hash): a mutant changed under an unchanged key is UNVERIFIED`;
  }
  const unverified = `${cmp.textUnverified} mutant(s) text-UNVERIFIED (no mutated-text hash on one side, or a twin's hash shared within its group): a mutant changed under an unchanged key is not caught there`;
  if (baselineScheme !== currentScheme) {
    return `${label}: identity scheme changed (${baselineScheme} -> ${currentScheme ?? "unrecorded"}): ${cmp.textVerified} mutant(s) checked by their mutated-text hash, ${unverified}`;
  }
  return cmp.textUnverified > 0 ? `${label}: ${unverified}` : undefined;
}

/**
 * Throws on any per-mutant difference; returns the comparison. `sameScheme` only when both sides
 * record the same identity scheme (see `compareMutants`).
 */
function throwOnRowDiff(
  actual: readonly NormalizedMutant[],
  baseline: GateBaseline,
  currentScheme: number | undefined,
  baselinePath: string,
  label: string,
  remedy: string,
): MutantComparison {
  const sameScheme =
    baseline.identityScheme !== undefined && baseline.identityScheme === currentScheme;
  const cmp = compareMutants(baseline.entries, actual, { sameScheme });
  const diffs = cmp.differences;
  if (diffs.length > 0) {
    throw withStack(
      new Error(
        `${label}: per-mutant regression against the committed baseline at ${baselinePath} (${diffs.length} mutant(s) differ):\n${diffs.map((d) => `  - ${d}`).join("\n")}\n${remedy}`,
      ),
    );
  }
  return cmp;
}

/** Report-side scheme, or undefined when the report records none (or a non-integer). */
function schemeOf(report: SessionReport): number | undefined {
  const s: unknown = report.identityScheme;
  return Number.isInteger(s) ? (s as number) : undefined;
}

/**
 * Record-or-diff. `campaign freeze` ONLY, where writing an absent `<stage>.baseline.json` is the
 * verb's job. R332: no itest may call it; `tests/baseline-wiring.test.ts` enforces that.
 */
export async function assertMatchesBaseline(
  report: SessionReport,
  baselinePath: string,
  label: string,
  coverageMode?: CoverageMode,
  /** PR-479: `campaign freeze` passes the report's backend; a new stage records it, an existing one must agree. */
  backend?: string,
): Promise<void> {
  const actual = sortedForDisk(normalizeForComparison(report));
  let baselineRaw: string | undefined;
  try {
    baselineRaw = await readFile(baselinePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const scheme = schemeOf(report);
  if (baselineRaw === undefined) {
    // R355: `campaign freeze` passes the report's mode and the stage records it, and (R556) the
    // report's identity scheme. Without a mode (the seeding use in baseline-guard.test.ts) this
    // writes the plain list.
    const body =
      coverageMode === undefined
        ? actual
        : {
            coverageMode,
            ...(backend !== undefined ? { backend } : {}),
            ...(scheme !== undefined ? { identityScheme: scheme } : {}),
            entries: actual,
          };
    await writeFile(baselinePath, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    console.log(
      `${label}: no committed baseline at ${baselinePath}, recorded this run's per-mutant verdicts as the new baseline. Review and commit this file.`,
    );
    return;
  }
  const remedy = `If this difference is EXPECTED (the fixture or an operator legitimately changed), delete ${baselinePath}, re-run to record a new baseline, review the diff, then commit it.`;
  const stage: GateBaseline =
    coverageMode === undefined
      ? parseGateBaseline(baselineRaw, baselinePath, remedy)
      : parseStageBaseline(baselineRaw, baselinePath, remedy);
  if (
    coverageMode !== undefined &&
    stage.coverageMode !== undefined &&
    stage.coverageMode !== coverageMode
  ) {
    throw coverageModeMismatch(`${label} freeze`, label, stage.coverageMode, coverageMode);
  }
  if (coverageMode !== undefined) {
    const mixed = stageBackendMismatch(`${label} freeze`, label, stage.backend, backend);
    if (mixed !== undefined) throw mixed;
  }
  const cmp = throwOnRowDiff(actual, stage, scheme, baselinePath, label, remedy);
  if (coverageMode !== undefined && stage.coverageMode === undefined) {
    console.log(`${label}: ${stageModeUnverified(label)}`);
  }
  const identity = identityStatement(label, stage.identityScheme, scheme, cmp);
  if (identity !== undefined) console.log(identity);
}

/** R332: lists the gate baselines a record run may write, by basename, comma-separated. */
export const RECORD_BASELINE_ENV = "LETHAL_ITEST_RECORD_BASELINE";

/** R918: `env` without the record request, so a leg that only compares (MOE, WRE) can never write. */
export function compareOnlyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { [RECORD_BASELINE_ENV]: _record, ...rest } = env;
  return rest;
}

const gateHow = (enable: string, name: string, script: string): string =>
  `${enable} ${RECORD_BASELINE_ENV}=${name} bun run ${script}`;

/**
 * R332: every gate baseline, by basename, and the command that records it. The basename is the
 * whole contract: all frozen baselines live in `packages/runner/itest/`, so a basename names one
 * file, and `tests/baseline-wiring.test.ts` pins every gate's path to `join(HERE, <this key>)`.
 */
export const GATE_BASELINES: Readonly<Record<string, string>> = {
  // R654 S3: the eight `al-runner.*.baseline.json` files left with `itest:alrunner` (the retired
  // .NET al-runner's gate).
  "bcdev.baseline.json": gateHow("LETHAL_ITEST_BCDEV=1", "bcdev.baseline.json", "itest:bcdev"),
  "bcdev.names.baseline.json": gateHow(
    "LETHAL_ITEST_BCDEV=1",
    "bcdev.names.baseline.json",
    "itest:bcdev-names",
  ),
  "bcdev.wrapped.baseline.json": gateHow(
    "LETHAL_ITEST_BCDEV=1",
    "bcdev.wrapped.baseline.json",
    "itest:bcdev-wrapped",
  ),
  // PR-671 step 5: REF's rows, recorded once on bc1 after the hand pre-commitment (aa1bcd0a3 plus its §6).
  "bcdev.prune.baseline.json": gateHow(
    "LETHAL_ITEST_BCDEV_PRUNE=1",
    "bcdev.prune.baseline.json",
    "itest:bcdev-prune",
  ),
  "envtool.baseline.json": gateHow(
    "LETHAL_ITEST_ENVTOOL=1",
    "envtool.baseline.json",
    "itest:envtool",
  ),
  "harden.baseline.json": gateHow("LETHAL_ITEST_HARDEN=1", "harden.baseline.json", "itest:harden"),
  "hang.single.baseline.json": gateHow(
    "LETHAL_ITEST_HANG=1",
    "hang.single.baseline.json",
    "itest:hang",
  ),
  "tables.baseline.json": gateHow("LETHAL_ITEST_TABLES=1", "tables.baseline.json", "itest:tables"),
  // R586 leg T: v3's own tables baseline, recorded once on alpha.2 (pre-committed 290/57/59 of 406).
  "al-runner-v3.tables.baseline.json": gateHow(
    "LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_TABLES=1 LETHAL_ITEST_V3_LEGS=T",
    "al-runner-v3.tables.baseline.json",
    "itest:alrunner-v3",
  ),
  // R654 S2: legs L1, Y-A and Y-B (pre-commitment
  // docs/superpowers/specs/2026-10-22-r654-v3-gate-legs-precommitment.md, 43115c78).
  "al-runner-v3.layout.baseline.json": gateHow(
    "LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_LEGS=L1",
    "al-runner-v3.layout.baseline.json",
    "itest:alrunner-v3",
  ),
  "al-runner-v3.symbols-lethala.baseline.json": gateHow(
    "LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_LEGS=Y-A",
    "al-runner-v3.symbols-lethala.baseline.json",
    "itest:alrunner-v3",
  ),
  "al-runner-v3.symbols-lethalb.baseline.json": gateHow(
    "LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_LEGS=Y-B",
    "al-runner-v3.symbols-lethalb.baseline.json",
    "itest:alrunner-v3",
  ),
  // R602: legs MO (sandbox-multiobject) and WR (sandbox-wrapped), pre-committed on master before
  // any live run; each waits in PENDING_FIRST_RECORD for its one record run.
  "al-runner-v3.multiobject.baseline.json": gateHow(
    "LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_LEGS=MO",
    "al-runner-v3.multiobject.baseline.json",
    "itest:alrunner-v3",
  ),
  "al-runner-v3.wrapped.baseline.json": gateHow(
    "LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_LEGS=WR",
    "al-runner-v3.wrapped.baseline.json",
    "itest:alrunner-v3",
  ),
  // PR-144: leg RC (sandbox-recheck, the withheld-kill recheck), pre-committed in
  // docs/superpowers/specs/2026-11-18-pr144-withheld-kill-recheck.md section 0b; recorded 2026-11-18 (section 0h).
  "al-runner-v3.recheck.baseline.json": gateHow(
    "LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_LEGS=RC",
    "al-runner-v3.recheck.baseline.json",
    "itest:alrunner-v3",
  ),
  // PR-347: leg TC (sandbox-tailcut, the refused-cut tail on by default), pre-committed in
  // docs/superpowers/specs/2026-11-23-pr347-refused-cut-tail-default.md; recorded once on 2026-11-23 (see PENDING_FIRST_RECORD).
  "al-runner-v3.tailcut.baseline.json": gateHow(
    "LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_LEGS=TC",
    "al-runner-v3.tailcut.baseline.json",
    "itest:alrunner-v3",
  ),
  // PR-537: leg SR (the shaped-survivor recheck, an invented pair the leg writes), pre-committed in
  // docs/superpowers/specs/2026-11-29-pr537-shaped-survivor-recheck.md amendment 1; recorded on 2026-11-29. R1431
  // (amendment 3) changed the leg's tests and added a session without a baseline; this file's rows did not move.
  "al-runner-v3.shaped.baseline.json": gateHow(
    "LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_LEGS=SR",
    "al-runner-v3.shaped.baseline.json",
    "itest:alrunner-v3",
  ),
  // PR-340: `itest:alrunner-v3-carry` (sandbox-carry, the SingleInstance carry walk), pre-committed in
  // docs/superpowers/specs/2026-11-22-pr340-v3-carry-walk.md section 7; waits in PENDING_FIRST_RECORD.
  "al-runner-v3.carry.baseline.json": gateHow(
    "LETHAL_ITEST_ALRUNNER_V3_CARRY=1",
    "al-runner-v3.carry.baseline.json",
    "itest:alrunner-v3-carry",
  ),
};

/**
 * Registered gate baselines that have never been recorded. Its gate still REFUSES to start without
 * the file (R332); this list only lets the offline wiring test tell "pre-committed, waiting for its
 * one record run" from "missing". The commit that records a file removes it from here, and the
 * wiring test fails while a listed file exists. R387's CLI-default leg was recorded 2026-10-01
 * (al-runner.cli-default.baseline.json), and R383's multi-object leg 2026-10-02
 * (al-runner.multiobject.baseline.json, per mutant as pre-committed in
 * docs/superpowers/specs/2026-10-02-r383-multiobject-refusal-precommitment.md). R-204b's
 * single-path hang leg (`hang.single.baseline.json`) was recorded 2026-10-06 on Cronus28 (record
 * exit 3, confirm PASS), per docs/superpowers/specs/2026-10-06-r204b-hang-single-path-precommitment.md.
 * R-300b's wrapped leg (`al-runner.wrapped.baseline.json`) was recorded 2026-10-06 on al-runner
 * v2.12.0-main.c39ad5de (record exit 3, confirm PASS; `--define` measured to ADD to app.json's
 * symbols), per docs/superpowers/specs/2026-10-06-r300b-wrapped-leg-precommitment.md.
 * R497's bcdev wrapped leg (`bcdev.wrapped.baseline.json`) was recorded 2026-10-08 on Cronus28
 * (record exit 3, confirm PASS, fenced and hub per mutant equal), per
 * docs/superpowers/specs/2026-10-08-r497-bcdev-wrapped-precommitment.md.
 * R557's names legs were recorded 2026-10-20 per pre-commitment r4
 * (docs/superpowers/specs/2026-10-09-r557-names-precommitment.md): `bcdev.names.baseline.json` on
 * Cronus28 (record exit 3, confirm PASS) and `al-runner.names.baseline.json` on al-runner
 * v2.12.0-main.f06ee78c (record exit 3, confirm PASS). The two files are byte-identical.
 * R586's leg T (`al-runner-v3.tables.baseline.json`) was recorded 2026-10-21 on al-runner v3
 * 3.0.0-alpha.2 (91253f2d6), LethAL 0043dda1: record exit 3 at 290 / 57 / 59 over 406, its 52
 * differences from `tables.baseline.json` equal to `precommitment-tables-52.txt` by key and by
 * transition (pre-commitments dcdd1489, abe76fa6, c7c505e6).
 * R654 S2's three v3 legs (`al-runner-v3.layout.baseline.json`,
 * `al-runner-v3.symbols-lethala.baseline.json`, `al-runner-v3.symbols-lethalb.baseline.json`) were
 * recorded 2026-10-22 on al-runner v3 3.0.0-alpha.2 (91253f2d6) in one record run (exit 3,
 * `/coord/handoff/R-654/s2-record.log`) at 7 / 3 / 0, 5 / 4 / 0 and 5 / 4 / 0 as pre-committed
 * (43115c78), each identical per mutant to its .NET al-runner twin.
 * R602's two v3 legs (`al-runner-v3.multiobject.baseline.json`, `al-runner-v3.wrapped.baseline.json`)
 * waited here and were recorded once on 2026-10-24 (R-602, after their pre-commitment c2f67f0a), equal to
 * it per mutant; the list is empty again.
 * PR-144/PR-162's leg RC (`al-runner-v3.recheck.baseline.json`) waited here and was recorded once on
 * 2026-11-18 by the R849 route, equal to spec section 0h's expected rows; the list is empty again.
 * PR-340's `al-runner-v3.carry.baseline.json` (`itest:alrunner-v3-carry`) waited here and was recorded once on
 * 2026-11-22 (main-bf3a3e863), equal per mutant to its pre-commitment's §7 table (8 killed, 5 survived); the list is
 * empty again.
 * PR-347's `al-runner-v3.tailcut.baseline.json` (leg TC) waited here and was recorded once on 2026-11-23 (main-bf3a3e863)
 * by the R849 route, equal per mutant to `expected/al-runner-v3.tailcut.baseline.json` (verdicts and killers from the
 * spec's TC_TABLE: 8 killed, 1 survived, 1 error); the list is empty again.
 * PR-537's `al-runner-v3.shaped.baseline.json` (leg SR) waited here and was recorded once on 2026-11-29 by the R849
 * route, equal per mutant to `expected/al-runner-v3.shaped.baseline.json` (4 killed, all by `B_ValueIsRight`, as its
 * pre-commitment's amendment 1 predicted); the list is empty again.
 * PR-671 step 5's `bcdev.prune.baseline.json` (`itest:bcdev-prune`'s REF leg) waited here and was recorded once on
 * bc1 on 2026-12-06 (record run 06:10:10 to 07:08:43Z), equal per mutant to the hand pre-commitment
 * (docs/superpowers/specs/2026-12-06-pr671-step5-bcdev-prune-precommit.md: 63 killed, 52 survived); the list is
 * empty again.
 */
export const PENDING_FIRST_RECORD: readonly string[] = [];

/** R332: thrown after a gate record run wrote its baseline. The gate exits 3: never a pass. */
export class BaselineRecordedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BaselineRecordedError";
  }
}

/** The command that records this baseline. Throws for a file that is not registered. */
export function recordHowFor(baselinePath: string): string {
  const name = basename(baselinePath);
  const gate = GATE_BASELINES[name];
  if (gate !== undefined) return gate;
  throw new Error(
    `${baselinePath} is not a registered frozen baseline. Register its basename in GATE_BASELINES (baseline-guard.ts).`,
  );
}

/** True when `LETHAL_ITEST_RECORD_BASELINE` lists this file's basename. Any unknown entry throws. */
export function recordRequested(
  baselinePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[RECORD_BASELINE_ENV];
  if (raw === undefined || raw === "") return false;
  const listed = raw.split(",").map((s) => s.trim());
  for (const entry of listed) {
    if (GATE_BASELINES[entry] === undefined) {
      throw new Error(
        `${RECORD_BASELINE_ENV} lists ${JSON.stringify(entry)}, which is not a gate baseline. It takes exact basenames from: ${Object.keys(GATE_BASELINES).join(", ")}.`,
      );
    }
  }
  const name = basename(baselinePath);
  const armed = listed.includes(name);
  if (!armed) {
    console.error(
      `${RECORD_BASELINE_ENV}=${raw} does not name ${name}; this gate still compares ${baselinePath} against its committed baseline as usual (verdict unchanged). Named instead: ${listed.join(", ")}.`,
    );
  }
  return armed;
}

function overwriteRefusal(baselinePath: string, label: string): Error {
  return withStack(
    new Error(
      `${label}: record mode refuses to overwrite the committed baseline at ${baselinePath}. Recording is one-time: a change needs a new pre-commitment, then the file deleted deliberately, then one record run.`,
    ),
  );
}

function missingRefusal(baselinePath: string, label: string): Error {
  return withStack(
    new Error(
      `${label}: no committed baseline at ${baselinePath}. This gate never records one silently; after a pre-commitment, record once with:\n  ${recordHowFor(baselinePath)}\nthen re-run without the record variable to confirm a pass, review the file and commit it.`,
    ),
  );
}

/** Startup check shared by every preflight: missing (record off) or present (record on) throws. */
export function preflightFrozenBaseline(
  baselinePath: string,
  label: string,
  record: boolean,
): void {
  recordHowFor(baselinePath);
  const exists = existsSync(baselinePath);
  if (record && exists) throw overwriteRefusal(baselinePath, label);
  if (!record && !exists) throw missingRefusal(baselinePath, label);
}

/** First line of every writing gate's `main()`: fails in seconds, before any live work. */
export function preflightGateBaseline(
  baselinePath: string,
  label: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  preflightFrozenBaseline(baselinePath, label, recordRequested(baselinePath, env));
}

/** First line of every READER's `main()`. Readers never record, so record mode is ignored. */
export function preflightReadOnlyBaseline(baselinePath: string, label: string): void {
  preflightFrozenBaseline(baselinePath, label, false);
}

/** The ONLY baseline write an itest performs. `wx`: the OS refuses if the file exists. */
async function writeBaselineOnce(
  actual: readonly NormalizedMutant[],
  baselinePath: string,
  label: string,
): Promise<void> {
  // R556: the object form, so a later compare knows the scheme these keys were minted under.
  const body = { identityScheme: IDENTITY_SCHEME, entries: actual };
  try {
    await writeFile(baselinePath, `${JSON.stringify(body, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST")
      throw overwriteRefusal(baselinePath, label);
    throw err;
  }
}

async function compareWithCommitted(
  actual: readonly NormalizedMutant[],
  baselinePath: string,
  label: string,
): Promise<void> {
  if (!existsSync(baselinePath)) throw missingRefusal(baselinePath, label);
  const remedy = `If this difference is EXPECTED, write a pre-commitment, delete ${baselinePath}, record once with:\n  ${recordHowFor(baselinePath)}\nthen re-run without the record variable to confirm a pass, review the diff and commit it.`;
  const baseline = parseGateBaseline(await readFile(baselinePath, "utf8"), baselinePath, remedy);
  // R556: a baseline that records hashes must be met by a run that has them, or the text check
  // would switch itself off without a word.
  const bare = bareHashRows(baseline.entries, actual);
  if (bare.length > 0) {
    throw withStack(
      new Error(
        `${label}: the committed baseline at ${baselinePath} records a mutated-text hash per mutant, but ${bare.length} mutant(s) of this run have no mutated-text hash (no mutatedText, or a redacted one), first ${bare[0]?.key}. Refusing: the text check would switch itself off.`,
      ),
    );
  }
  const cmp = throwOnRowDiff(actual, baseline, IDENTITY_SCHEME, baselinePath, label, remedy);
  const identity = identityStatement(label, baseline.identityScheme, IDENTITY_SCHEME, cmp);
  if (identity !== undefined) console.log(identity);
}

/**
 * R810: a record on a pinned build. `readCommitted` returns the file as committed at HEAD (the
 * working copy is deleted before a record), or undefined when HEAD has none. `undo` takes the run's
 * rows back out of the pin (leg T only); undefined from it means the rows do not read the pin.
 * Only an itest running under an active pin passes this; without it nothing here is reachable.
 */
export interface PinnedRecord {
  readonly readCommitted: (baselinePath: string) => string | undefined;
  readonly undo?: (rows: NormalizedMutant[]) => NormalizedMutant[] | undefined;
  /**
   * R849: the file as it is on disk now (undefined when absent). Used only to prove a pre-committed
   * expected file is the one at HEAD. Defaults to a real read.
   */
  readonly readWorking?: (path: string) => string | undefined;
  /** R849: where a refused record dumps the run's rows. Defaults to the system temp directory. */
  readonly dumpDir?: string;
}

/** R849: a record on a binary that is not `current` is refused before any leg runs. */
export class NonCurrentRecordRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonCurrentRecordRefusedError";
  }
}

/**
 * R849/R850: the baselines are the record of what `current` reads, so a record on any other binary
 * (a gated release with no hand pin, such as alpha.2, has nothing to check it) is refused.
 * Both paths must already be resolved (symlinks followed). `requested` is the baselines asked for.
 */
export function assertRecordOnCurrent(
  requested: readonly string[],
  bin: string,
  current: string,
): void {
  if (requested.length === 0 || bin === current) return;
  throw new NonCurrentRecordRefusedError(
    `al-runner-v3-itest-record-not-current: a record run needs the build current names (${requested.join(", ")}); this run uses ${bin}, current is ${current}`,
  );
}

/** R849: a record with no build pin has no committed rows to check against (and ignores any expected file). */
export function assertRecordPinned(requested: readonly string[], pinned: boolean): void {
  if (requested.length === 0 || pinned) return;
  throw new NonCurrentRecordRefusedError(
    `al-runner-v3-itest-record-unpinned: a record run needs a build pin, so its rows are checked against what was committed (${requested.join(", ")}); this build has none`,
  );
}

/** R849: the top-level key of a refused run's dump. `parseGateBaseline` refuses it, so a dump is never an expected file. */
export const DUMP_ONLY_KEY = "dumpOnlyNotAnExpectedFile";

/**
 * R849: problems with the files under `itest/expected/`: each must be named for a v3 baseline,
 * and must differ from that baseline at HEAD (equal means stale: delete it). Pure, so a test can
 * feed it a list; the real folder is empty between changes.
 */
export function expectedFileProblems(
  files: readonly { name: string; expected: string; baseline: string | undefined }[],
): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (!f.name.startsWith("al-runner-v3.") || GATE_BASELINES[f.name] === undefined) {
      out.push(`${f.name}: not named for a v3 baseline`);
      continue;
    }
    if (f.baseline === undefined) continue;
    const parse = (raw: string) => parseGateBaseline(raw, f.name, "expected file check").entries;
    if (pinnedRowsDifference(parse(f.expected), parse(f.baseline)) === undefined)
      out.push(
        `${f.name}: stale, the baseline at HEAD already equals it; delete the expected file`,
      );
  }
  return out;
}

/** R849: where a pre-committed expected file for this baseline lives. A subfolder, so the hook's glob skips it. */
export function expectedPathFor(baselinePath: string): string {
  return join(dirname(baselinePath), "expected", basename(baselinePath));
}

/** R810: a pinned record refused. Not a BaselineRecordedError: it is a failure, nothing was written. */
export class PinnedRecordRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PinnedRecordRefusedError";
  }
}

/**
 * R810: `git show HEAD:<file>` for a committed baseline. Undefined when HEAD has no such file; any
 * other git failure (no repository, no HEAD) throws, so it is not mistaken for a missing file.
 */
export function gitShowHead(baselinePath: string, rev = "HEAD"): string | undefined {
  // R849: the folder of an expected file may not exist on disk (not committed yet): start from the
  // nearest folder that does, and name the file relative to it. `rev` is the sha captured when the
  // run began, so a commit made during the run is not seen.
  let from = dirname(baselinePath);
  while (!existsSync(from) && dirname(from) !== from) from = dirname(from);
  const spec = `${rev}:./${relative(from, baselinePath).split(sep).join("/")}`;
  try {
    return execFileSync("git", ["-C", from, "show", spec], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? "");
    if (/does not exist in|exists on disk, but not in/.test(stderr)) return undefined;
    throw new Error(`git show ${spec} failed: ${stderr.trim() || String(err)}`);
  }
}

/**
 * R810: the rows a pinned record may write are the committed rows, exactly: every field of every
 * row, in order. Returns the refusal text, or undefined when they are equal.
 */
export function pinnedRowsDifference(
  committed: readonly NormalizedMutant[],
  rows: readonly NormalizedMutant[],
): string | undefined {
  const disk = (r: NormalizedMutant) => JSON.parse(JSON.stringify(r)) as Record<string, unknown>;
  let differing = Math.abs(committed.length - rows.length);
  let first: string | undefined;
  if (differing > 0) first = `row count ${committed.length} committed, ${rows.length} in this run`;
  for (let i = 0; i < Math.min(committed.length, rows.length); i++) {
    const c = disk(committed[i] as NormalizedMutant);
    const a = disk(rows[i] as NormalizedMutant);
    if (JSON.stringify(c) === JSON.stringify(a)) continue;
    differing++;
    if (first !== undefined) continue;
    const ck = Object.keys(c);
    const ak = Object.keys(a);
    const field =
      [...new Set([...ck, ...ak])].find((k) => JSON.stringify(c[k]) !== JSON.stringify(a[k])) ??
      "field order";
    first = `row ${i} (${String(c.key)}), field ${field}: committed ${JSON.stringify(c[field])}, run ${JSON.stringify(a[field])}`;
  }
  if (differing === 0) return undefined;
  return `${differing} row(s) differ, first ${first ?? "?"}`;
}

async function pinnedRecordRows(
  actual: NormalizedMutant[],
  baselinePath: string,
  label: string,
  pinned: PinnedRecord,
): Promise<NormalizedMutant[]> {
  let dumped = "";
  const refuse = (why: string) =>
    withStack(
      new PinnedRecordRefusedError(
        `${label}: a record on a pinned build may write only the rows already committed; ${why}. Nothing was written.${dumped}`,
      ),
    );
  // R849: `formatFailure` clips long text, so a refused run's rows go to a file that names the new keys.
  const dump = (rows: NormalizedMutant[]) => {
    try {
      const dir = mkdtempSync(join(pinned.dumpDir ?? tmpdir(), "pinned-record-"));
      const file = join(dir, basename(baselinePath));
      writeFileSync(
        file,
        // A top-level key `parseGateBaseline` refuses: the dump cannot be copied in as an expected file.
        `${JSON.stringify({ [DUMP_ONLY_KEY]: "a run's rows, for reading keys; not an expected file", entries: rows }, null, 2)}\n`,
      );
      dumped = ` This run's rows are in ${file}.`;
    } catch {
      dumped = " (the rows could not be dumped)";
    }
  };
  // R849: a pre-committed expected file at HEAD, when there is one, is what the run must equal.
  // The working copy must be the same text, so an expected file written after the run cannot count.
  const expectedPath = expectedPathFor(baselinePath);
  const atHead = pinned.readCommitted(expectedPath);
  const readWorking =
    pinned.readWorking ?? ((p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined));
  const working = readWorking(expectedPath);
  if (working !== atHead) {
    const how =
      atHead === undefined
        ? "untracked, not committed"
        : working === undefined
          ? "deleted but not committed"
          : "modified but not committed";
    throw refuse(
      `the expected file ${expectedPath} is not what HEAD holds (${how}); commit it before the run: a run cannot be checked against a file shaped after it`,
    );
  }
  const raw = atHead ?? pinned.readCommitted(baselinePath);
  if (raw === undefined) throw refuse(`no committed file at HEAD for ${baselinePath}`);
  const committed = parseGateBaseline(
    raw,
    baselinePath,
    "A pinned record needs a valid file at HEAD.",
  );
  if (atHead !== undefined) {
    // A stale expected file: the baseline at HEAD already equals it, so it no longer says anything new.
    const base = pinned.readCommitted(baselinePath);
    if (
      base !== undefined &&
      pinnedRowsDifference(
        committed.entries,
        parseGateBaseline(base, baselinePath, "The baseline at HEAD must be valid.").entries,
      ) === undefined
    ) {
      throw refuse(
        `the expected file ${expectedPath} is stale: the baseline at HEAD already equals it; delete the expected file`,
      );
    }
  }
  const rows = pinned.undo === undefined ? actual : pinned.undo(actual);
  if (rows === undefined) {
    dump(actual);
    throw refuse("a pinned key is absent, repeated, or does not read the pin");
  }
  const why = pinnedRowsDifference(committed.entries, rows);
  if (why !== undefined) {
    dump(rows);
    throw refuse(why);
  }
  return rows;
}

/**
 * R332: compare, or (record mode naming this file) write once and throw BaselineRecordedError.
 * R810: with `pinned` (an active build pin), the record first proves the rows equal the committed
 * ones. Without it the record is unchanged and never calls git.
 */
export async function assertGateBaseline(
  report: SessionReport,
  baselinePath: string,
  label: string,
  env: NodeJS.ProcessEnv = process.env,
  pinned?: PinnedRecord,
): Promise<void> {
  recordHowFor(baselinePath);
  const actual = sortedForDisk(normalizeForComparison(report));
  if (!recordRequested(baselinePath, env)) {
    await compareWithCommitted(actual, baselinePath, label);
    return;
  }
  const toWrite =
    pinned === undefined ? actual : await pinnedRecordRows(actual, baselinePath, label, pinned);
  await writeBaselineOnce(toWrite, baselinePath, label);
  throw new BaselineRecordedError(
    `${label}: RECORDED ${baselinePath}; NOT a pass. Review it against the pre-commitment, re-run without ${RECORD_BASELINE_ENV} to confirm it passes, then commit it.`,
  );
}
