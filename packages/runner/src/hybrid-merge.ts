/**
 * PR-556 (R1279): `lethal hybrid-merge <v3.json> <bc.json>`: the `lethal-hybrid` artifact (spec §5, amendments 1-2).
 *
 * Joins a v3 report to the report of the `--hybrid-from` bcdev run made from it. It RECOMPUTES every gate decision
 * from the v3 report and the BC run's recorded inputs and refuses on any difference: it never trusts the BC run's
 * own labels. Every refusal is a typed error extending `Error` directly, thrown before anything is written.
 * The artifact is NON-AUTHORITATIVE, always (until the owner rules).
 */
import { asSessionReport, partialReason, scopeOfReport } from "./confirm";
import {
  type DependencyComparison,
  compareDependencyPackages,
  dependencyLines,
} from "./dependency-packages";
import {
  type HybridGateDecision,
  type HybridGateReason,
  type HybridSource,
  checkHybridRun,
  gateMutant,
  isAudited,
  provenConfiguration,
} from "./hybrid-gate";
import HYBRID_PROVEN_CONFIGS from "./hybrid-proven-configs.json";
import { planHybrid, v3FactsOf } from "./hybrid-run";
import { keyOf } from "./mutant-key";
import type { MutantOutcome } from "./report";

export const HYBRID_KIND = "lethal-hybrid";
export const HYBRID_VERSION = 1;

export class HybridMergeError extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "HybridMergeError";
  }
}

export interface HybridMergedRow {
  readonly key: string;
  readonly file: string;
  readonly line: number;
  readonly operatorName: string;
  readonly procedureName: string;
  readonly v3Verdict: string;
  /** Absent when BC did not run it. */
  readonly bcVerdict?: string;
  readonly finalVerdict: string;
  readonly source: HybridSource;
  /** The gate's reason, or `bc-batch` for a row BC recorded in a batch the gate never reached (an all-red baseline). */
  readonly gate: HybridGateReason | "bc-batch";
  readonly audited?: true;
  readonly killingTest?: string;
  readonly v3OnlyKill?: { readonly test: string; readonly resolved: boolean };
  readonly flaggedCovering?: number;
  readonly flags: readonly ("audit-failed" | "bc-error")[];
}

/** One audit split (amendment 2 condition: kills/survivors, and rests-on-a-flagged-pass yes/no, each apart). */
export interface HybridAuditSplit {
  readonly trusted: number;
  readonly drawn: number;
  /** Drawn rows BC scored killed, timeout-killed or survived. */
  readonly measured: number;
  readonly disagreements: number;
  readonly disagreementKeys: readonly string[];
  /** disagreements / measured, or null when nothing was measured ("not audited"). */
  readonly rate: number | null;
  /** 3 / measured when nothing disagreed and something was measured; else null. */
  readonly bound95: number | null;
}

export interface HybridArtifact {
  readonly kind: "lethal-hybrid";
  readonly hybridVersion: number;
  /** Always true until the owner rules (spec §7, E5). */
  readonly nonAuthoritative: true;
  readonly v3Sha256: string;
  readonly bcSha256: string;
  readonly configuration: { readonly key: string; readonly bcPlatformBuild: string };
  readonly flags: readonly "dependency-symbols-differ"[];
  /** The needed packages that differ between the two runs. */
  readonly dependencyPackages: DependencyComparison;
  readonly rows: readonly HybridMergedRow[];
  readonly totals: {
    readonly bySource: Readonly<Record<string, number>>;
    readonly byGate: Readonly<Record<string, number>>;
    readonly v3OnlyKills: number;
    /** Null when the audit disagreed (fail closed: the trusted rows then need a pure BC run). */
    readonly score: number | null;
    readonly provenance: string;
  };
  readonly audit: {
    readonly n: number;
    readonly seed: string;
    readonly failed: boolean;
    /** Build review S4: a drawn row BC did not measure (an error, a no-coverage): unknown is not agreement, so no score. */
    readonly incomplete: boolean;
    readonly killed: HybridAuditSplit;
    readonly survived: HybridAuditSplit;
    /** Trusted rows resting on an R907-flagged pass (flaggedCovering > 0), and the rest: first-class per the ruling. */
    readonly flagged: HybridAuditSplit;
    readonly unflagged: HybridAuditSplit;
  };
}

const isKill = (v: string | undefined): boolean => v === "killed" || v === "timeout-killed";
const measuredVerdict = (v: string | undefined): boolean => isKill(v) || v === "survived";

function split(rows: readonly HybridMergedRow[]): HybridAuditSplit {
  const drawn = rows.filter((r) => r.audited === true);
  const measured = drawn.filter((r) => measuredVerdict(r.bcVerdict));
  const bad = measured.filter((r) => isKill(r.bcVerdict) !== isKill(r.v3Verdict));
  return {
    trusted: rows.length,
    drawn: drawn.length,
    measured: measured.length,
    disagreements: bad.length,
    disagreementKeys: bad.map((r) => r.key).sort(),
    rate: measured.length === 0 ? null : bad.length / measured.length,
    bound95: measured.length > 0 && bad.length === 0 ? 3 / measured.length : null,
  };
}

export function mergeHybrid(p: {
  readonly v3: unknown;
  readonly v3Sha256: string;
  readonly bc: unknown;
  readonly bcSha256: string;
  /** TESTS and the E2 leg only: replaces the committed proven list. The CLI never sets it. */
  readonly proven?: readonly string[];
}): HybridArtifact {
  const bc = asSessionReport(p.bc);
  if (bc.backend !== "bcdev") {
    throw new HybridMergeError(
      "hybrid-merge-bc-not-bcdev",
      `the BC report is from "${bc.backend}"`,
    );
  }
  const h = bc.hybrid;
  if (h === undefined)
    throw new HybridMergeError(
      "hybrid-merge-not-hybrid",
      "the BC report is not a --hybrid-from run",
    );
  if (h.inputSha256 !== p.v3Sha256) {
    throw new HybridMergeError(
      "hybrid-merge-input-sha",
      `the BC run gated against ${h.inputSha256}, this v3 file is ${p.v3Sha256}`,
    );
  }
  const partial = partialReason(bc);
  if (partial !== undefined) throw new HybridMergeError("hybrid-merge-bc-partial", partial);
  const configuration = h.configuration;
  if (configuration === undefined) {
    throw new HybridMergeError(
      "hybrid-merge-no-configuration",
      "the BC run recorded no proven configuration",
    );
  }
  const plan = planHybrid(
    { inputPath: h.inputPath, input: p.v3, inputSha256: p.v3Sha256, audit: h.audit, seed: h.seed },
    { confirm: false, skipKnownSurvivors: false, exactSites: false },
  );
  if (JSON.stringify(plan.tests) !== JSON.stringify(h.tests)) {
    throw new HybridMergeError(
      "hybrid-merge-test-table",
      "the recorded test table is not the v3 report's",
    );
  }
  if (plan.duplicateKeys.length > 0)
    throw new HybridMergeError("hybrid-merge-duplicate-key", plan.duplicateKeys.join(", "));
  // Build review S1: the run-level checks and R3 again, from the two reports themselves, never the recorded label.
  const facts = {
    v3: v3FactsOf(plan),
    bc: {
      backend: bc.backend,
      scope: scopeOfReport(bc),
      testSourceSha256: bc.testSourceSha256,
      coverageMode: bc.coverageMode ?? "none",
      guiAllowed: false,
      numberingDigest: bc.numberingDigest,
      publishedTestAlSetSha256: bc.publishedTestAlSetSha256,
    },
  };
  checkHybridRun(facts);
  const recomputedConfig = provenConfiguration(
    facts,
    [configuration.bcPlatformBuild],
    p.proven ?? HYBRID_PROVEN_CONFIGS,
  );
  if (recomputedConfig.key !== configuration.key) {
    throw new HybridMergeError(
      "hybrid-merge-configuration-mismatch",
      `the BC run recorded ${configuration.key}, the two reports give ${recomputedConfig.key}`,
    );
  }
  // PR-559 (R1280): every BC row must come from the proven configuration's build. The session's own recorded build,
  // and the resumed run's (the build its carried rows were measured on) when it resumed one; unknown refuses.
  const builds = [
    ["this run", bc.bcBuild],
    ...(bc.resumedFrom !== undefined ? [["the resumed run", bc.resumedFrom.bcBuild] as const] : []),
  ] as const;
  for (const [whose, b] of builds) {
    if (b !== configuration.bcPlatformBuild) {
      throw new HybridMergeError(
        "hybrid-merge-build-mismatch",
        `${whose} recorded BC build ${b ?? "unknown"}, the proven configuration names ${configuration.bcPlatformBuild} (R1280)`,
      );
    }
  }

  const bcRows = new Map<string, MutantOutcome>();
  for (const m of bc.mutants) {
    const k = keyOf(m);
    if (bcRows.has(k))
      throw new HybridMergeError("hybrid-merge-duplicate-key", `the BC report holds ${k} twice`);
    if (!plan.rows.has(k))
      throw new HybridMergeError(
        "hybrid-merge-unknown-key",
        `the BC report holds ${k}, the v3 report does not`,
      );
    bcRows.set(k, m);
  }

  const decided = new Map<string, (typeof h.decisions)[number]>();
  for (const d of h.decisions) {
    if (decided.has(d.key)) throw new HybridMergeError("hybrid-merge-duplicate-decision", d.key);
    const row = plan.rows.get(d.key);
    if (row === undefined)
      throw new HybridMergeError("hybrid-merge-unknown-key", `a decision names ${d.key}`);
    const cBc = d.cBc.map((i) => {
      const t = plan.tests[i];
      if (t === undefined)
        throw new HybridMergeError("hybrid-merge-test-table", `index ${i} is outside the table`);
      return t;
    });
    const gated = gateMutant(row, cBc, plan.red, plan.flagged);
    // R1523: as `gateBatch`: BC ran what v3's verdict would have stood for. Any other difference is refused below.
    const again: HybridGateDecision =
      gated.source === "v3-gated" && d.source === "bc" && d.reason === "changed-during-run"
        ? { source: "bc", reason: "changed-during-run" }
        : gated;
    const audited =
      again.source === "v3-gated" &&
      (row.verdict === "killed" || row.verdict === "survived") &&
      isAudited(d.key, row.verdict, h.seed, plan.rates);
    const recorded = JSON.stringify([
      d.source,
      d.reason,
      d.v3OnlyKill ?? null,
      d.flaggedCovering ?? null,
      d.audited === true,
    ]);
    const recomputed = JSON.stringify([
      again.source,
      again.reason,
      again.v3OnlyKill ?? null,
      again.flaggedCovering ?? null,
      audited,
    ]);
    if (recorded !== recomputed) {
      throw new HybridMergeError(
        "hybrid-merge-decision-mismatch",
        `${d.key}: recorded ${recorded}, recomputed ${recomputed}`,
      );
    }
    // Build review S2: a row BC measured in this run names its covering tests from the same split; the recorded
    // `cBc` must equal them, or the recomputation above rested on a list nothing measured.
    const b = bcRows.get(d.key);
    if (b !== undefined && b.carried !== true) {
      const measured = JSON.stringify([...b.coveringTests].sort());
      if (measured !== JSON.stringify([...cBc].sort())) {
        throw new HybridMergeError(
          "hybrid-merge-covering-mismatch",
          `${d.key}: the decision's covering tests are not the ones BC's row recorded`,
        );
      }
    }
    decided.set(d.key, d);
  }

  const rows: HybridMergedRow[] = [];
  for (const [key, v3] of plan.rows) {
    const d = decided.get(key);
    const b = bcRows.get(key);
    const base = {
      key,
      file: v3.file,
      line: v3.line,
      operatorName: v3.operatorName,
      procedureName: v3.procedureName ?? "",
      v3Verdict: v3.verdict,
    };
    if (d === undefined) {
      // A batch the gate never reached (an all-red baseline records every mutant): BC's own row, or nothing.
      if (b === undefined)
        throw new HybridMergeError(
          "hybrid-merge-unmeasured-key",
          `${key}: no gate decision and no BC row`,
        );
      rows.push({
        ...base,
        bcVerdict: b.verdict,
        finalVerdict: b.verdict,
        source: "bc",
        gate: "bc-batch",
        ...(b.killingTest !== undefined ? { killingTest: b.killingTest } : {}),
        flags: b.verdict === "error" ? ["bc-error"] : [],
      });
      continue;
    }
    const mustHaveBc = d.source !== "v3-gated" || d.audited === true;
    if (mustHaveBc && b === undefined) {
      throw new HybridMergeError(
        "hybrid-merge-unmeasured-key",
        `${key}: the gate sent it to BC (${d.reason}), BC's report has no row`,
      );
    }
    if (!mustHaveBc && b !== undefined) {
      throw new HybridMergeError(
        "hybrid-merge-unselected-key",
        `${key}: trusted and not drawn, yet BC recorded it`,
      );
    }
    const final = d.source === "v3-gated" ? v3.verdict : (b?.verdict ?? v3.verdict);
    const killer = d.source === "v3-gated" ? v3.killingTest : b?.killingTest;
    rows.push({
      ...base,
      ...(b !== undefined ? { bcVerdict: b.verdict } : {}),
      finalVerdict: final,
      source: d.source,
      gate: d.reason,
      ...(d.audited === true ? { audited: true as const } : {}),
      ...(killer !== undefined ? { killingTest: killer } : {}),
      ...(d.v3OnlyKill !== undefined ? { v3OnlyKill: d.v3OnlyKill } : {}),
      ...(d.flaggedCovering !== undefined ? { flaggedCovering: d.flaggedCovering } : {}),
      flags: b?.verdict === "error" ? ["bc-error"] : [],
    });
  }
  rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const trusted = rows.filter((r) => r.source === "v3-gated");
  const audit = {
    n: h.audit,
    seed: h.seed,
    killed: split(trusted.filter((r) => r.v3Verdict === "killed")),
    survived: split(trusted.filter((r) => r.v3Verdict === "survived")),
    flagged: split(trusted.filter((r) => (r.flaggedCovering ?? 0) > 0)),
    unflagged: split(trusted.filter((r) => (r.flaggedCovering ?? 0) === 0)),
  };
  const failed = audit.killed.disagreements + audit.survived.disagreements > 0;
  const incomplete =
    audit.killed.measured < audit.killed.drawn || audit.survived.measured < audit.survived.drawn;
  const finalRows = failed
    ? rows.map((r) =>
        r.source === "v3-gated" ? { ...r, flags: [...r.flags, "audit-failed" as const] } : r,
      )
    : rows;
  const count = (f: (r: HybridMergedRow) => string) =>
    finalRows.reduce<Record<string, number>>((acc, r) => {
      const k = f(r);
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});
  const kills = finalRows.filter((r) => isKill(r.finalVerdict)).length;
  const scored = kills + finalRows.filter((r) => r.finalVerdict === "survived").length;
  const onBc = finalRows.filter((r) => r.source !== "v3-gated").length;
  const audited = trusted.filter((r) => r.audited === true).length;
  return {
    kind: HYBRID_KIND,
    hybridVersion: HYBRID_VERSION,
    nonAuthoritative: true,
    v3Sha256: p.v3Sha256,
    bcSha256: p.bcSha256,
    configuration,
    flags: (() => {
      const v3 = asSessionReport(p.v3);
      return v3.dependencySourceSha256 !== bc.dependencySourceSha256
        ? ["dependency-symbols-differ" as const]
        : [];
    })(),
    dependencyPackages: compareDependencyPackages(
      asSessionReport(p.v3).dependencyPackages,
      bc.dependencyPackages,
    ),
    rows: finalRows,
    totals: {
      bySource: count((r) => r.source),
      byGate: count((r) => r.gate),
      v3OnlyKills: finalRows.filter((r) => r.v3OnlyKill !== undefined).length,
      score: failed || incomplete || scored === 0 ? null : kills / scored,
      provenance: `${onBc} verdict(s) measured on BC, ${trusted.length} taken from al-runner under the hybrid gate (configuration ${configuration.key.slice(0, 80)}...), ${audited} of those audited on BC. NON-AUTHORITATIVE.`,
    },
    audit: { ...audit, failed, incomplete },
  };
}

/** The lines `lethal hybrid-merge` prints. */
export function renderHybrid(a: HybridArtifact): string[] {
  const s = (name: string, x: HybridAuditSplit) =>
    `  ${name}: ${x.trusted} trusted, ${x.drawn} drawn, ${x.measured} measured on BC, ${x.disagreements} disagree${
      x.rate === null
        ? " (not audited)"
        : ` (rate ${x.rate.toFixed(4)}${x.bound95 !== null ? `, 95% bound ${x.bound95.toFixed(4)}` : ""})`
    }`;
  return [
    `lethal-hybrid (NON-AUTHORITATIVE): ${a.totals.provenance}`,
    a.totals.score === null
      ? `  score: none (${a.audit.failed ? "the audit disagreed" : a.audit.incomplete ? "a drawn row was not measured on BC" : "nothing was scored"}): the trusted rows need a pure BC run`
      : `  score: ${(a.totals.score * 100).toFixed(1)}%`,
    `  v3-only kills (BC cannot run the killer; never counted as BC's): ${a.totals.v3OnlyKills}`,
    s("audit, v3 kills", a.audit.killed),
    s("audit, v3 survivors", a.audit.survived),
    s("audit, resting on an R907-flagged pass", a.audit.flagged),
    s("audit, not resting on a flagged pass", a.audit.unflagged),
    ...(a.audit.flagged.disagreements > 0
      ? [
          "  the flagged split disagrees with BC: it goes back to BC before any owner ruling (orchestrator, 2026-11-30)",
        ]
      : []),
    ...(a.flags.includes("dependency-symbols-differ") ? ["  flag: dependency-symbols-differ"] : []),
    ...dependencyLines(a.dependencyPackages).map((l) => `  ${l}`),
  ];
}
