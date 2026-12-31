/**
 * R1372 (PR-723): a partly-replayable gate runs ONE check sequence, `gateChecks`, both live and in replay. This pins,
 * by parse (the TypeScript AST), never by a line grep:
 * - the calls inside `gateChecks`, in source order: the live run's checks keep their order (byte-identical live run);
 * - the live path (`main`) passes the gate's live checks as `gateChecks`' last argument, and only those;
 * - the replay path (`replay`) passes a callback that only skips, by name: it calls no server.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";

const ITEST = join(import.meta.dir, "..", "itest");

const calleeName = (c: ts.CallExpression): string | undefined =>
  ts.isIdentifier(c.expression)
    ? c.expression.text
    : ts.isPropertyAccessExpression(c.expression)
      ? c.expression.name.text
      : undefined;

/** Callee names under `n`, in source order. Array and string plumbing is left out: it decides no check. */
const PLUMBING = new Set([
  "map",
  "filter",
  "sort",
  "join",
  "localeCompare",
  "stringify",
  "log",
  "includes",
  "slice",
  "get",
  "query",
  "at",
  "every",
  "some",
  "find",
]);
function callsIn(n: ts.Node): string[] {
  const out: string[] = [];
  const walk = (x: ts.Node): void => {
    if (ts.isCallExpression(x)) {
      const name = calleeName(x);
      if (name !== undefined && !PLUMBING.has(name)) out.push(name);
    }
    ts.forEachChild(x, walk);
  };
  walk(n);
  return out;
}

function fn(sf: ts.SourceFile, name: string): ts.FunctionDeclaration {
  const found = sf.statements.find(
    (s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name,
  );
  if (found === undefined) throw new Error(`${sf.fileName}: no function ${name}`);
  return found;
}

/** The last argument of every `gateChecks(...)` call inside `scope`. */
function liveArgs(scope: ts.Node): ts.Expression[] {
  const out: ts.Expression[] = [];
  const walk = (x: ts.Node): void => {
    if (ts.isCallExpression(x) && calleeName(x) === "gateChecks") {
      const last = x.arguments[x.arguments.length - 1];
      if (last !== undefined) out.push(last);
    }
    ts.forEachChild(x, walk);
  };
  walk(scope);
  return out;
}

interface Pinned {
  readonly checks: readonly string[];
  /**
   * The calls in main's live argument (a callback, or an object of named hooks), in source order. Absent for a gate
   * whose live steps all come AFTER `gateChecks` returns (they stay inline in main, unchanged): see `trailingSkips`.
   */
  readonly live?: readonly string[];
  /** The calls in replay's live argument: only skips (default one). */
  readonly replay?: readonly string[];
  /** For a gate without `live`: how many live steps `replay` skips by name after `gateChecks`. */
  readonly trailingSkips?: number;
  /** The calls in `readLeg`, where a gate whose leg is read back keeps its warnings and repro checks, in order. */
  readonly readLeg?: readonly string[];
}

const GATES: Record<string, Pinned> = {
  "bcdev.itest.ts": {
    checks: [
      "leg",
      "assertVerdictTable",
      "assertSessionLiveness",
      "assertGateBaseline",
      "deepEqual",
      "leg",
      "assertVerdictTable",
      "deepEqual",
      "deepEqual",
      "shape",
      "shape",
      "liveChecks",
    ],
    live: ["runProtocolInvariantProbes"],
    readLeg: [
      "readSavedLeg",
      "checkGateWarnings",
      "runIdOf",
      "sessionIdLiveness",
      "killReproductionFailures",
    ],
  },
  "tables.itest.ts": {
    checks: [
      "leg",
      "assertVerdictTable",
      "assertSessionLiveness",
      "assertTriggerKillAndSurvive",
      "readDeployedManifests",
      "assertTrioTextEvidence",
      "assertFilterLiteralEvidence",
      "assertArmOracle",
      "assertGateBaseline",
      "deepEqual",
      "leg",
      "assertVerdictTable",
      "deepEqual",
      "assertTriggerKillAndSurvive",
      "readDeployedManifests",
      "assertTrioTextEvidence",
      "assertFilterLiteralEvidence",
      "assertArmOracle",
      "liveChecks",
      "deepEqual",
      "shape",
      "shape",
    ],
    live: ["runReachBaselineProbes", "assertReachControl", "assertReachControl"],
    // all = the GH-24 reach-control rows, read by run id.
    readLeg: [
      "readSavedLeg",
      "checkGateWarnings",
      "runIdOf",
      "sessionIdLiveness",
      "all",
      "killReproductionFailures",
    ],
  },
  "hang.itest.ts": {
    checks: [
      "leg",
      "onLeg",
      "stopOnQuarantine",
      "assertOnLeg",
      "printLegFailureDiagnostics",
      "checkGateWarnings",
      "leg",
      "onLeg",
      "stopOnQuarantine",
      "assertSingleLeg",
      "printLegFailureDiagnostics",
      "assertGateBaseline",
      "checkGateWarnings",
      "baselineStarted",
      "leg",
      "onLeg",
      "baselineProbe",
      "baselineLegFailures",
      "readQuarantineRecords",
      "stop",
      "dumpBaselineLeg",
      "printLegFailureDiagnostics",
      "baselinePassed",
      "checkGateWarnings",
      "leg",
      "onLeg",
      "assertOffLeg",
      "printLegFailureDiagnostics",
      "checkGateWarnings",
    ],
    // stop = the STOP marker; baselineStarted and baselineProbe time the leg to the probe's release.
    live: ["fireStop", "now", "probeAcquire", "now", "setLegState"],
    replay: ["skip", "skip"],
  },
  "test-app-publish.itest.ts": {
    // Steps 1-3; steps 4-7 (alc compile, named runs, publish, restore) stay inline in main after it.
    checks: [
      "readSavedLeg",
      "runIdOf",
      "assertKillsReproduced",
      "checkGateWarnings",
      "equal",
      "readGateBaseline",
      "diffMutants",
      "normalizeForComparison",
      "equal",
      "loadInstalledArtifact",
      "ok",
      "equal",
      "keyOf",
      "ok",
      "equal",
      "ok",
      "pick",
      "pick",
      "ok",
    ],
    trailingSkips: 4,
  },
  "verify.itest.ts": {
    // Step 1; steps 2-6 (verifyFromCli, read-back, lease, refusals, the ratio) stay inline in main after it.
    checks: [
      "readSavedLeg",
      "assertKillsReproduced",
      "runIdOf",
      "checkGateWarnings",
      "storeChecked",
      "equal",
      "readGateBaseline",
      "diffMutants",
      "normalizeForComparison",
      "equal",
      // pick's body
      "ok",
      "equal",
      "keyOf",
      "ok",
      "equal",
      "pick",
      "pick",
      "pick",
      "keyOf",
      // keysOf's body
      "ok",
      "explain",
      "ok",
      "equal",
      // each predicted gap
      "ok",
      "deepEqual",
      "keysOf",
      "equal",
      "deepEqual",
      "equal",
      "equal",
      "equal",
      "equal",
      "equal",
      "ok",
      "equal",
      "deepEqual",
      "keysOf",
      "equal",
      "ok",
      "deepEqual",
      "ok",
      "ok",
      "ok",
    ],
    trailingSkips: 5,
  },
  "lend.itest.ts": {
    // biome-ignore format: one gate leg per line reads better than one call per line
    checks: [
      "session", "printTable", "equal", "assertCounts", "assertFrozen", "assertCodes", "getRun", "ok", "ok", "ok",
      "ok", "equal", "equal", "endsWith", "endsWith", "all", "deepEqual", "ranHere", "ok",
      "session", "assertHistoryLent", "assertCodes", "assertIdentity", "assertMeasuredIn",
      "seed", "session", "printTable", "assertCodes", "ok", "message", "ok", "message", "equal", "ranHere", "equal",
      "equal", "deepEqual", "carriedKeys", "carriedInPartBatch", "assertFrozen", "deepEqual", "assertIdentity",
      "assertMeasuredIn",
      "seed", "seed", "seed", "seed", "keyOfCode", "seed", "keySet", "keySet",
      "session", "printTable", "assertCodes", "message", "ok", "ok", "message", "equal", "ranHere", "deepEqual",
      "carriedKeys", "carriedInPartBatch", "assertFrozen", "equal", "deepEqual", "keyOf", "ok", "assertIdentity",
      "assertMeasuredIn",
      "seed", "seed", "has", "keySet", "session", "printTable", "assertCodes", "equal", "message", "equal", "ranHere",
      "deepEqual", "carriedKeys", "carriedInPartBatch", "has", "keySet", "assertFrozen", "equal", "deepEqual",
      "assertIdentity",
      "seed", "session", "assertHistoryLent", "assertCodes", "assertIdentity",
      "seed", "session", "assertNothingLent", "assertCodes", "equal", "message", "assertIdentity",
      "seed", "session", "assertNothingLent", "assertCodes", "message", "ok", "assertIdentity",
      "seed", "assertRefused", "refused", "endsWith", "seed", "assertRefused", "refused", "seed", "assertRefused",
      "refused", "assertRefused", "refused", "seed", "assertRefused", "refused",
      "seed", "keySet", "keySet", "session", "printTable", "assertCodes", "message", "ok", "ok", "message", "equal",
      "ranHere", "deepEqual", "carriedKeys", "carriedInPartBatch", "assertFrozen", "equal", "deepEqual", "keyOf", "ok",
      "assertIdentity", "equal", "getRun",
      "seed", "equal", "getRun", "reset", "session", "printTable", "assertCodes", "ok", "message", "ok", "message", "ok",
      "ranHere", "equal", "deepEqual", "carriedKeys", "carriedInPartBatch", "assertFrozen", "deepEqual", "getRun",
      "equal", "equal",
    ],
    // session runs a leg; seed, refused and reset save the ids and outputs a replay reads; reset's own checks.
    live: [
      "session",
      "put",
      "seedRunFrom",
      "put",
      "refusalOf",
      "session",
      "put",
      "performForceResetLease",
      "connection",
      "equal",
      "equal",
      "ok",
    ],
    // Reads of the saved leg and ids.json; the force reset's checks skipped by name.
    replay: ["readLeg", "read", "read", "skip", "read"],
  },
  "verify-agreement.itest.ts": {
    // biome-ignore format: grouped by step reads better than one call per line
    checks: [
      // step 1 (A)
      "leg", "equal", "equal", "readGateBaseline", "diffMutants", "normalizeForComparison", "equal",
      "assertSingleBatch", "assertHardenVerdicts", "assertHardenMarks", "equal", "equal", "deepEqual",
      "plantedRow", "mutantAt", "equal", "equal", "keyOf", "ok", "set", "idOf",
      // step 2, then step 3 with its named live hooks where the live checks sat
      "scratchSuite", "readJson", "verify", "parse", "equal", "equal", "equal", "equal", "equal", "spies",
      "deepEqual", "equal", "equal", "ok", "equal", "equal", "readBack", "startsWith", "deepEqual", "equal",
      "equal", "equal", "ok", "equal", "equal", "ok", "equal", "ok", "equal", "equal", "ok", "idOf", "ok",
      "rowOf", "equal", "deepEqual", "equal", "equal", "ok", "rowOf", "ok", "deepEqual", "deepEqual", "rowOf",
      "equal", "equal", "equal", "equal", "deepEqual", "quarantine", "lease", "assertReachFields",
      "fromEntries", "ok", "idOf", "idOf", "checkGateWarnings",
      // step 4 (B)
      "leg", "assertFreshFullRun", "equal", "equal", "equal", "equal", "equal", "siteOf", "siteOf", "ok", "has",
      "mutantAt", "equal", "describeRow", "equal", "equal", "describeRow", "equal", "describeRow", "equal",
      // R1564: one `equal` (no survivor's site carries a risk) where S5 was looked up and listed.
      "describeRow", "assertHardenMarks", "equal", "deepEqual",
      // steps 5 and 6
      "compareVerifyToFullRun", "compareVerifyToFullRun", "indexOf", "toFixed", "toFixed", "equal", "deepEqual",
      "ok", "equal", "idOf", "startsWith", "equal", "ok", "equal", "equal", "idOf", "ok",
    ],
    // biome-ignore format: the hooks' calls, in source order
    live: [
      "writeScratchSuite", "deepEqual", "quarantineRecords", "defaultQuarantineDir", "verifyFromCli", "runVerify",
      "push", "write", "codes", "examples", "writeFileSync", "equal", "ok", "connect", "fetchPublishedAppPackage",
      "ok", "equal", "hashPackage", "close", "quarantineRecords", "defaultQuarantineDir", "deepEqual", "verify",
      "acquire", "hostname", "randomUUID", "ok", "release",
    ],
    // scratchSuite, spies, readBack, quarantine, lease; verify reads verify-out.json (a bare function name).
    replay: ["skip", "skip", "skip", "skip", "skip"],
    readLeg: ["readSavedLeg", "assertKillsReproduced", "runIdOf", "checkGateWarnings"],
  },
};

describe("R1372: each partly-replayable gate checks in one pinned order, live and in replay", () => {
  for (const [file, pinned] of Object.entries(GATES)) {
    const sf = ts.createSourceFile(
      file,
      readFileSync(join(ITEST, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );

    test(`${file}: gateChecks' calls, in order`, () => {
      expect(callsIn(fn(sf, "gateChecks"))).toEqual([...pinned.checks]);
    });

    const { readLeg: pinnedReadLeg } = pinned;
    if (pinnedReadLeg !== undefined)
      test(`${file}: readLeg's calls (warnings, run id, repro), in order`, () => {
        expect(callsIn(fn(sf, "readLeg"))).toEqual([...pinnedReadLeg]);
      });

    const { live: pinnedLive } = pinned;
    if (pinnedLive !== undefined) {
      test(`${file}: the live run passes exactly its live checks`, () => {
        const args = liveArgs(fn(sf, "main"));
        expect(args).toHaveLength(1);
        const [live] = args;
        expect(live === undefined ? [] : callsIn(live)).toEqual([...pinnedLive]);
      });

      test(`${file}: the replay's live callback only skips, by name`, () => {
        const args = liveArgs(fn(sf, "replay"));
        expect(args).toHaveLength(1);
        const [skip] = args;
        expect(skip === undefined ? [] : callsIn(skip)).toEqual([...(pinned.replay ?? ["skip"])]);
      });
    } else {
      test(`${file}: the replay skips each live step by name, and main runs gateChecks once`, () => {
        expect(callsIn(fn(sf, "replay")).filter((c) => c === "skip")).toHaveLength(
          pinned.trailingSkips ?? -1,
        );
        expect(callsIn(fn(sf, "main")).filter((c) => c === "gateChecks")).toHaveLength(1);
      });
    }
  }
});
