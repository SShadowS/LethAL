// R586 T19 (plan r2 §12, r3 F6, r4 I-3): the v3 update gate with fakes, every outcome both ways.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname, join, relative, resolve } from "node:path";
import { V3_GATE_LEGS } from "../packages/runner/itest/al-runner-v3-gate";
import { assemblyFingerprint } from "../packages/runner/src/al-runner-v3-assembly-fingerprint";
import { resolveDotnetSidecar } from "../packages/runner/src/al-runner-v3-backend";
import { V3_CAPABILITY_FACTS } from "../packages/runner/src/al-runner-v3-contract";
import type { KnownPair } from "../packages/runner/src/al-runner-v3-known-pairs";
import { type GatedBuild, checkGated, parseGated } from "../packages/runner/src/al-runner-v3-pin";
import {
  ECHO_MODE_FACTS,
  type GatedBuildEntry,
  PRIVATE_PIN_DELTAS,
  type PrivatePinDelta,
  type V3BuildPin,
  V3_BUILD_PINS,
  handV3Pin,
  v3ReadingsDigest,
} from "../packages/runner/src/al-runner-v3-pins";
import type { SleepVerdict } from "../packages/runner/src/sleep-log";
import { openMarks } from "./al-runner-v3-left-builds";
import {
  type CommitOrder,
  ECHO_MODE_CONFIG_FILE,
  ECHO_MODE_TIMEOUT_S,
  EM_CODE_EXEMPT,
  EM_CODE_FILES,
  EM_CODE_UNWALKED,
  GATED_BUILDS_FILE,
  GATE_STEPS,
  GATE_WORKTREE,
  GatedBuildsReaderTestsError,
  HEAVY_JOB,
  type Outcome,
  type PublishResult,
  ROOT,
  ReaderTestsRedError,
  type UpdateDeps,
  type UpdateHandlers,
  V3_CDO_DEFAULT,
  V3_GATE_INPUT_FILES,
  argv0FromCmdline,
  assemblyDirsSha,
  batchingRecordLine,
  candidates,
  carryEchoMode,
  checkPrivateRoot,
  copyCacheTree,
  countHeavyJobs,
  dailyOnce,
  dispatchUpdate,
  edgeOnce,
  edgeRejudge,
  emCodeSha,
  emFinalSuffix,
  emNotMeasuredOf,
  expectedSha,
  forwardAgain,
  gateInputsMovedIn,
  gateOne,
  goBack,
  isUnderRoot,
  judgeReadings,
  legEchoMode,
  lostFields,
  mainOnce,
  mergeEchoDropFacts,
  movesUnder,
  mustReadText,
  parseGateLegs,
  parseUpdateArgs,
  pinDigests,
  privateGateOnce,
  privatePinRefusal,
  privateRealDeps,
  publishPending,
  publishToMaster,
  readReceipt,
  realDeps,
  receiptEchoDropFacts,
  refreshRows,
  resetEmNotMeasured,
  resetMustRead,
  runToLog,
  savedEdge,
  shippedRow,
  staleCause,
  updateExitCode,
  updateOnce,
} from "./al-runner-v3-update";
import { sweepReportLines } from "./family-sweep";

// R416's pattern: the update gate's install flow is Linux-only (a symlink for `current`, moved by
// rename; /proc for "in use"; /work/tools), so its T19 and edge-path tests run on Linux only (the
// unit-linux CI job). The receipt and worktree-preparation tests are pure and run everywhere.
const linuxOnly = process.platform === "win32" ? describe.skip : describe;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const GATED_COMMIT = "abcdef1234567abcdef1234567abcdef12345678";
const FIXED_COMMIT = "fedcba7654321fedcba7654321fedcba76543210";
const REGATE_COMMIT = "1234567abcdef1234567abcdef1234567abcdef1";

/**
 * R1243 (PR-506): the pid a fake OTHER holder of the gate lock carries. `takeGateLock` treats a holder whose pid is
 * `process.pid` as this process's own lock, never a live other update, so a fixed 4242 read "pass" on a CI worker whose
 * real pid was 4242 (four skip-path tests on one attempt). Read at call time, never equal to this process's pid.
 */
const otherPid = (): number => (process.pid === 4242 ? 4243 : 4242);

let root = "";
afterEach(async () => {
  if (root !== "") await rm(root, { recursive: true, force: true });
});

async function setup(commit = GATED_COMMIT): Promise<string> {
  if (root !== "") await rm(root, { recursive: true, force: true });
  root = await mkdtemp(join(tmpdir(), "lethal-r586-update-"));
  const cur = join(root, "3.0.0-alpha.2-91253f2d6");
  await mkdir(cur, { recursive: true });
  await writeFile(join(cur, "al-runner"), "alpha2");
  await writeFile(
    join(cur, ".gated"),
    JSON.stringify({
      version: "alrunner 3.0.0-alpha.2 (91253f2d6)",
      binarySha256: sha("alpha2"),
      lethalCommit: commit,
    }),
  );
  await symlink(cur, join(root, "current"));
  return root;
}

/** The readings digest of a hand pin, as a gate's receipt reports it. */
const digestOfPin = (id: string): string => {
  const p = V3_BUILD_PINS.find((x) => x.id === id);
  return p === undefined ? "" : v3ReadingsDigest(p);
};

/** Legs that give `o` by gateOutcome over the exact leg set (M3). */
const legsFor = (o: Outcome): Record<string, string> => ({
  ...Object.fromEntries(V3_GATE_LEGS.map((l, i) => [l, i === 0 ? o : "pass"])),
  K: "pass",
});

function fake(o: {
  /** R814: the receipt's `pinApplied`, and what the fakes answer. */
  pinApplied?: string;
  order?: CommitOrder;
  orderThrows?: boolean;
  /** R1484: per-call order (wins over `order`); and the known-pair list (default: none, so older tests see no pair). */
  orderOf?: (base: string, head: string) => CommitOrder;
  knownPairs?: readonly KnownPair[];
  noPinFromAt?: string[];
  /** R1258: per LethAL commit, the gate-input files that differ from HEAD (absent: none moved). */
  inputsMovedAt?: Readonly<Record<string, readonly string[]>>;
  pinDigest?: string;
  listed?: readonly GatedBuildEntry[];
  publish?: (e: readonly GatedBuildEntry[]) => Promise<PublishResult>;
  outcome?: Outcome;
  badNonce?: boolean;
  badSha?: boolean;
  badSums?: boolean;
  inUse?: boolean;
  tags?: string[];
  legs?: Record<string, string>;
  receiptCommit?: string;
  receiptSha?: string;
  lines?: string[];
  warnFacts?: Record<string, string>;
  /** PR-117: the receipt's leg C capability readings and whether DBM batched (the update script reads both with `legs.DBM`). */
  batchFacts?: Record<string, string>;
  dbmBatched?: boolean;
  edMeasured?: boolean;
  heavy?: number;
  free?: number;
  /** R952: the memory rule's answer for the gate; "no-limit" answers undefined (no cgroup limit). Absent: no such dep. */
  mem?: { refuse: boolean; message: string } | "no-limit";
  /** Written as `gate.log` beside the receipt, as `realDeps().runGate` does (R633 I1). */
  gateLog?: string;
  /** The gate throws this after writing its files (a non-zero exit). */
  throwText?: string;
  /** R639 I3: `/proc/<pid>/cmdline` by pid (absent: no such pid), and the orphan pids. */
  procs?: Record<number, string>;
  orphans?: number[];
  /** R639: `--version` of every binary (default: alpha.3's). */
  version?: string;
  /** R639 L6: runs inside the gate, before the receipt is written. */
  onGate?: () => Promise<void>;
  /** R614 I2: the gate's preparation line, sent through runGate's `log`. */
  prepLine?: string;
  /** R586d: the gate's outcome per candidate tag (falls back to `outcome`). */
  byTag?: Record<string, Outcome>;
  /** R777: the legs per LethAL commit (absent: all of `V3_GATE_LEGS`), and the script's commit. */
  legsByCommit?: Record<string, readonly string[]>;
  self?: string;
  /** R777: `isAncestor` (default: true only toward origin/master). */
  ancestor?: (a: string, b: string) => boolean;
  /** R777: outcomes per gate call, in order, before `byTag` and `outcome`. */
  seq?: Outcome[];
  /** R777: the receipt names the sha256 of the binary actually gated. */
  realSha?: boolean;
  /** PR-584: the suspend log's verdict for the gate run ("throw": a malformed log). Absent: no such dep. */
  sleep?: SleepVerdict | "throw";
}) {
  let lastTag = "";
  const seen = {
    tagsGated: [] as string[],
    gates: [] as string[],
    envs: [] as Readonly<Record<string, string>>[],
    extracts: 0,
    downloads: 0,
    logs: [] as string[],
    published: [] as string[],
  };
  const deps: UpdateDeps = {
    procCmdline: async (pid) => o.procs?.[pid],
    procsWithCwdUnder: async () => o.orphans ?? [],
    heavyJobs: async () => o.heavy ?? 0,
    freeGb: async () => o.free ?? 20,
    ...(o.mem !== undefined
      ? { gateMemory: async () => (o.mem === "no-limit" ? undefined : o.mem) }
      : {}),
    root,
    listReleases: async () =>
      o.tags ?? ["edge", "v3.0.0-alpha.3", "v3.0.0-alpha.2", "v3.0.0-alpha.1"],
    download: async (tag, dir) => {
      lastTag = tag;
      seen.downloads += 1;
      await writeFile(join(dir, "t.tar.xz"), "tarball");
      await writeFile(
        join(dir, "SHA256SUMS"),
        `${o.badSums === true ? "0".repeat(64) : sha("tarball")}  t.tar.xz\n`,
      );
      return { tarball: join(dir, "t.tar.xz"), sums: join(dir, "SHA256SUMS") };
    },
    extract: async (_t, dir) => {
      seen.extracts += 1;
      await writeFile(join(dir, "al-runner"), "alpha3");
      return join(dir, "al-runner");
    },
    versionOf: async () => o.version ?? "al-runner 3.0.0-alpha.3 (c893e3633)",
    runGate: async (commit, env, log) => {
      seen.tagsGated.push(lastTag);
      const outcome = o.seq?.shift() ?? o.byTag?.[lastTag] ?? o.outcome;
      const gatedSha =
        o.realSha === true
          ? sha(await readFile(env.LETHAL_ALRUNNER_V3_PATH ?? "", "utf8"))
          : undefined;
      seen.gates.push(commit);
      seen.envs.push(env);
      if (o.prepLine !== undefined) await log(o.prepLine);
      await o.onGate?.();
      const receiptPath = env.LETHAL_V3_GATE_RECEIPT ?? "";
      if (o.gateLog !== undefined) {
        await writeFile(join(dirname(receiptPath), "gate.log"), o.gateLog);
        await writeFile(join(dirname(receiptPath), "serve-keep-clean.json"), o.gateLog); // R1389
      }
      if (outcome === undefined) {
        if (o.throwText !== undefined) throw new Error(o.throwText);
        return;
      }
      await writeFile(
        env.LETHAL_V3_GATE_RECEIPT ?? "",
        JSON.stringify({
          nonce: o.badNonce === true ? "stale" : env.LETHAL_V3_GATE_NONCE,
          binarySha256:
            gatedSha ?? o.receiptSha ?? (o.badSha === true ? sha("other") : sha("alpha3")),
          lethalCommit: o.receiptCommit ?? commit,
          dirty: false,
          outcome,
          legs: o.legs ?? legsFor(outcome),
          lines: o.lines ?? [],
          ...(o.warnFacts !== undefined ? { warnFacts: o.warnFacts } : {}),
          ...(o.batchFacts !== undefined ? { batchFacts: o.batchFacts } : {}),
          ...(o.dbmBatched === true ? { dbmBatched: true } : {}),
          ...(o.edMeasured === true ? { edMeasured: true } : {}),
          ...(o.pinApplied !== undefined
            ? { pinApplied: o.pinApplied, pinDigest: o.pinDigest ?? digestOfPin(o.pinApplied) }
            : {}),
        }),
      );
      if (o.throwText !== undefined) throw new Error(o.throwText);
    },
    pinFromAt: async (c) => !(o.noPinFromAt ?? []).includes(c),
    gateInputsMovedSince: async (c) => o.inputsMovedAt?.[c] ?? [],
    commitOrder: async (base: string, head: string) => {
      if (o.orderThrows === true) throw new Error("compare failed");
      return o.orderOf?.(base, head) ?? o.order ?? "ahead";
    },
    knownPairs: () => o.knownPairs ?? [],
    publishEntries:
      o.publish ??
      (async (e) => {
        seen.published.push(...e.map((x) => x.id));
        return { published: e.map((x) => x.id), refused: [] };
      }),
    // alpha.2 stands for the seed row: every older test's candidates start above it.
    listedBuilds: () =>
      o.listed ??
      ([{ id: "a2", track: "release", tag: "v3.0.0-alpha.2" }] as unknown as GatedBuildEntry[]),
    inUse: async () => o.inUse === true,
    readingsDecide: false, // R1577: most tests here have no SC and EM; those of the rule set it
    log: async (l) => {
      seen.logs.push(l);
    },
    now: () => "2026-10-21T00:00:00Z",
    legsAt: async (c) => o.legsByCommit?.[c] ?? V3_GATE_LEGS,
    selfCommit: async () => o.self ?? FIXED_COMMIT,
    isAncestor: async (a, b) => o.ancestor?.(a, b) ?? b === "origin/master",
    ...(o.sleep !== undefined
      ? {
          sleepVerdict: () => {
            if (o.sleep === "throw") throw new Error("sleep log line 2: unknown shape");
            return o.sleep;
          },
        }
      : {}),
  };
  return { deps, seen };
}

const current = async () => readlink(join(root, "current"));
const ALPHA2_DIR = "3.0.0-alpha.2-91253f2d6";
const ALPHA3_DIR = "3.0.0-alpha.3-c893e3633";
const EDGE_DIR = "edge-c893e3633-c893e3633";
/** R814: a release's pass installs its own folder and leaves `current` where it was. */
const releaseOnlyInstalled = async (dir: string) => {
  expect(existsSync(join(root, dir, "al-runner"))).toBe(true);
  expect(await current()).toBe(join(root, ALPHA2_DIR));
};
/** The edge path's deps, on a fake. */
const edgeOf = (o: Parameters<typeof fake>[0], commit = "c893e3633") => {
  const f = fake(o);
  return { ...f, deps: { ...f.deps, edgeCommit: async () => commit } };
};
const failedAt = (tag: string, commit = GATED_COMMIT) => join(root, "failed", `${tag}@${commit}`);

linuxOnly("T19: the v3 update gate", () => {
  test("candidates: alphas above the gated one, NEWEST first, never edge", () => {
    expect(
      candidates(["edge", "v3.0.0-alpha.3", "v3.0.0-alpha.4", "v3.0.0-alpha.2", "v2.12.0"], 2),
    ).toEqual(["v3.0.0-alpha.4", "v3.0.0-alpha.3"]);
    expect(expectedSha(`${"a".repeat(64)}  x.tar.xz\n`, "/d/x.tar.xz")).toBe("a".repeat(64));
  });

  test("R586d: versions compare by their alpha number, not as text: alpha.10 is newer than alpha.9", () => {
    expect(
      candidates(
        [
          "v3.0.0-alpha.9",
          "v3.0.0-alpha.10",
          "v3.0.0-alpha.3",
          "v3.0.0-alpha.2",
          "v3.0.0-alpha.1",
          "v3.0.0-alpha.5+edge.1",
        ],
        2,
      ),
    ).toEqual(["v3.0.0-alpha.10", "v3.0.0-alpha.9", "v3.0.0-alpha.3"]);
  });

  const TAGS_345 = [
    "edge",
    "v3.0.0-alpha.3",
    "v3.0.0-alpha.5",
    "v3.0.0-alpha.4",
    "v3.0.0-alpha.2",
    "v3.0.0-alpha.1",
  ];

  test("R586d: a newest pass stops the run: no older candidate is downloaded or gated", async () => {
    await setup();
    const { deps, seen } = fake({ outcome: "pass", tags: TAGS_345 });
    expect(await updateOnce(deps)).toEqual(["pass"]);
    expect(seen.tagsGated).toEqual(["v3.0.0-alpha.5"]);
    expect(seen.downloads).toBe(1);
    await releaseOnlyInstalled("3.0.0-alpha.5-c893e3633");
  });

  test("R586d: a newest fail falls back to the next older candidate, which passes", async () => {
    await setup();
    const { deps, seen } = fake({
      tags: TAGS_345,
      byTag: { "v3.0.0-alpha.5": "gate-fail", "v3.0.0-alpha.4": "pass" },
    });
    expect(await updateOnce(deps)).toEqual(["gate-fail", "pass"]);
    expect(seen.tagsGated).toEqual(["v3.0.0-alpha.5", "v3.0.0-alpha.4"]);
    await releaseOnlyInstalled("3.0.0-alpha.4-c893e3633");
  });

  test("R586d: held and infra-fail also fall back to an older candidate", async () => {
    await setup();
    const { deps, seen } = fake({
      tags: TAGS_345,
      byTag: { "v3.0.0-alpha.5": "held", "v3.0.0-alpha.4": "infra-fail", "v3.0.0-alpha.3": "pass" },
    });
    expect(await updateOnce(deps)).toEqual(["held", "infra-fail", "pass"]);
    expect(seen.tagsGated).toEqual(["v3.0.0-alpha.5", "v3.0.0-alpha.4", "v3.0.0-alpha.3"]);
    await releaseOnlyInstalled("3.0.0-alpha.3-c893e3633");
    expect(
      seen.logs.some((l) =>
        l.includes("v3.0.0-alpha.3: passed after v3.0.0-alpha.4 was not judged (infra-fail) today"),
      ),
    ).toBe(true);
  });

  test("R586d: all candidates fail: current is unchanged and each failure is recorded", async () => {
    await setup();
    const { deps, seen } = fake({ outcome: "gate-fail", tags: TAGS_345 });
    expect(await updateOnce(deps)).toEqual(["gate-fail", "gate-fail", "gate-fail"]);
    expect(seen.tagsGated).toEqual(["v3.0.0-alpha.5", "v3.0.0-alpha.4", "v3.0.0-alpha.3"]);
    for (const n of [3, 4, 5])
      expect(existsSync(join(failedAt(`v3.0.0-alpha.${n}`), "al-runner"))).toBe(true);
    expect(await current()).toBe(join(root, "3.0.0-alpha.2-91253f2d6"));
  });

  test("R586d: a candidate already in failed/<tag>@<this commit> is skipped without a gate; the next older one is tried", async () => {
    await setup();
    await mkdir(failedAt("v3.0.0-alpha.5"), { recursive: true });
    const { deps, seen } = fake({ outcome: "pass", tags: TAGS_345 });
    expect(await updateOnce(deps)).toEqual(["gate-fail", "pass"]);
    expect(seen.tagsGated).toEqual(["v3.0.0-alpha.4"]);
    await releaseOnlyInstalled("3.0.0-alpha.4-c893e3633");
  });

  test("an edge pass: installed with .gated naming the gating commit, current moved; the gate ran at .gated's lethalCommit", async () => {
    await setup();
    const { deps, seen } = edgeOf({ outcome: "pass" });
    expect(await edgeOnce(deps)).toBe("pass");
    expect(seen.gates).toEqual([GATED_COMMIT]);
    const cur = await current();
    expect(cur).toBe(join(root, EDGE_DIR));
    const g = JSON.parse(await readFile(join(cur, ".gated"), "utf8"));
    expect(g).toMatchObject({
      binarySha256: sha("alpha3"),
      lethalCommit: GATED_COMMIT,
      tarballSha256: sha("tarball"),
    });
  });

  test("R612 M-2: a pass writes the receipt's warn-fact readings into .gated, the diverged one included; none, none written", async () => {
    await setup();
    const { deps } = fake({
      outcome: "pass",
      warnFacts: { "serve-keep-reasons": "diverged" },
    });
    expect(await updateOnce(deps)).toEqual(["pass"]);
    const g = JSON.parse(await readFile(join(root, ALPHA3_DIR, ".gated"), "utf8"));
    expect(g.warnFacts).toEqual({ "serve-keep-reasons": "diverged" });
    await setup();
    expect(await updateOnce(fake({ outcome: "pass" }).deps)).toEqual(["pass"]);
    const g2 = JSON.parse(await readFile(join(root, ALPHA3_DIR, ".gated"), "utf8"));
    expect("warnFacts" in g2).toBe(false);
  });

  describe("PR-117: batchFacts are recorded only from a gate that proved batching", () => {
    const ALL = Object.fromEntries(V3_CAPABILITY_FACTS.map((n) => [n, "matches"]));
    const withDbm = (dbm: string | undefined) => {
      const { DBM: _d, ...rest } = legsFor("pass");
      return dbm === undefined ? rest : { ...rest, DBM: dbm };
    };
    const gatedOf = async () =>
      JSON.parse(await readFile(join(root, ALPHA3_DIR, ".gated"), "utf8"));

    test("a receipt with legs.DBM pass and dbmBatched writes batchFacts into .gated", async () => {
      await setup();
      const { deps } = fake({
        outcome: "pass",
        batchFacts: ALL,
        dbmBatched: true,
        legs: withDbm("pass"),
      });
      expect(await updateOnce(deps)).toEqual(["pass"]);
      expect((await gatedOf()).batchFacts).toEqual(ALL);
    });

    test("none written when DBM is not pass, is absent, or did not batch", async () => {
      for (const o of [
        { dbm: "gate-fail", batched: true },
        { dbm: "infra-fail", batched: true },
        { dbm: undefined, batched: true },
        { dbm: "pass", batched: false },
      ]) {
        await setup();
        const { deps } = fake({
          outcome: "pass",
          batchFacts: ALL,
          dbmBatched: o.batched,
          legs: withDbm(o.dbm),
        });
        // R1577: leg DBM decides too, so without its pass there is no record at all.
        if (o.dbm !== "pass") {
          expect(await updateOnce(deps), JSON.stringify(o)).not.toEqual(["pass"]);
          expect(existsSync(join(root, ALPHA3_DIR, ".gated"))).toBe(false);
          continue;
        }
        expect(await updateOnce(deps)).toEqual(["pass"]);
        expect("batchFacts" in (await gatedOf()), JSON.stringify(o)).toBe(false);
      }
    });

    test("the update log says whether the record allows batching, both ways", async () => {
      await setup();
      const yes = fake({
        outcome: "pass",
        batchFacts: ALL,
        dbmBatched: true,
        legs: withDbm("pass"),
        pinApplied: "edge-d72d3197d",
      });
      await updateOnce(yes.deps);
      expect(yes.seen.logs.join("\n")).toContain("gate record allows baseline batching");
      await setup();
      const no = fake({ outcome: "pass", legs: withDbm("pass") });
      await updateOnce(no.deps);
      expect(no.seen.logs.join("\n")).toContain(
        "gate record does not allow baseline batching (no batchFacts",
      );
    });

    test("L: a receipt that does not qualify because a capability fact did not read matches names that fact in the log", async () => {
      await setup();
      const bad = { ...ALL, "batch-lane-hint-only": "diverged" };
      const f = fake({ outcome: "pass", batchFacts: bad, legs: withDbm("pass") });
      await updateOnce(f.deps);
      expect(f.seen.logs.join("\n")).toContain(
        "gate record does not allow baseline batching (the gate read batch-lane-hint-only diverged)",
      );
      expect("batchFacts" in (await gatedOf())).toBe(false);
      expect(batchingRecordLine(undefined, true, ALL)).toContain("no batchFacts");
    });

    test("batchingRecordLine: each reason by name; the pin half of the Sleep rule", () => {
      expect(batchingRecordLine(ALL, true)).toBe("gate record allows baseline batching");
      expect(batchingRecordLine(ALL, false)).toMatch(/does not allow .*sleep-is-noop/);
      expect(batchingRecordLine({ ...ALL, "batch-lane-hint-only": "diverged" }, true)).toContain(
        "the gate read batch-lane-hint-only diverged",
      );
      const { "batch-no-cross-row": _x, ...rest } = ALL;
      expect(batchingRecordLine(rest, true)).toContain("batch-no-cross-row not recorded");
    });

    test("a --regate whose receipt does not qualify writes none, although the old .gated had them", async () => {
      await setup();
      const gatedFile = join(await current(), ".gated");
      const old = JSON.parse(await readFile(gatedFile, "utf8"));
      await writeFile(gatedFile, JSON.stringify({ ...old, batchFacts: ALL }));
      const { deps } = fake({ outcome: "pass", receiptSha: sha("alpha2"), legs: withDbm("pass") });
      deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
      const g = JSON.parse(await readFile(gatedFile, "utf8"));
      expect(g.lethalCommit).toBe(REGATE_COMMIT);
      expect("batchFacts" in g).toBe(false);
    });

    // PR-676. Red: inherit the old .gated's sidecarFacts or sidecarPolicySha, or run leg SC on a current with no sidecar.
    test("PR-676: a --regate of a current with no sidecar records leg SC unmeasurable, never the old reading", async () => {
      await setup();
      const gatedFile = join(await current(), ".gated");
      const old = JSON.parse(await readFile(gatedFile, "utf8"));
      await writeFile(
        gatedFile,
        JSON.stringify({
          ...old,
          sidecarFacts: { "entry-no-cross-sidecar-static": "matches" },
          sidecarPolicySha: "a".repeat(40),
        }),
      );
      const { deps, seen } = fake({ outcome: "pass", receiptSha: sha("alpha2") });
      deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      let calls = 0;
      const withSc = {
        ...deps,
        sidecarFact: async () => {
          calls++;
          return { verdict: "matches", measured: "" };
        },
      };
      expect(await updateOnce(withSc, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
      const g = JSON.parse(await readFile(gatedFile, "utf8"));
      expect(g.sidecarFacts).toEqual({ "entry-no-cross-sidecar-static": "unmeasurable" });
      expect("sidecarPolicySha" in g).toBe(false);
      expect(calls).toBe(0);
      expect(seen.logs.join("\n")).toContain(
        "leg SC unmeasurable: no .NET sidecar (no sidecar was recorded)",
      );
    });

    // Review nit: leg SC ran before the re-gate built `current` a sidecar, so it read "no sidecar" every time.
    // Red: run legSidecar before `sidecarFields` (calls stays 0).
    test("PR-676: a --regate that builds current a sidecar runs leg SC on current WITH it", async () => {
      await setup();
      const { deps } = fake({ outcome: "pass", receiptSha: sha("alpha2") });
      deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      const ran: string[] = [];
      const withSc = {
        ...deps,
        buildSidecar: async (_c: string, out: string) => {
          await writeFile(join(out, "AlDotNetSidecar.dll"), "dll");
          return join(out, "AlDotNetSidecar.dll");
        },
        sidecarFact: async (binary: string) => {
          if (existsSync(join(dirname(binary), "dotnet-sidecar", "AlDotNetSidecar.dll")))
            ran.push(binary);
          return { verdict: "matches", measured: "" };
        },
      };
      expect(await updateOnce(withSc, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
      expect(ran).toEqual([join(await current(), "al-runner")]);
      const g = JSON.parse(await readFile(join(await current(), ".gated"), "utf8"));
      expect(g.sidecarFacts).toEqual({ "entry-no-cross-sidecar-static": "matches" });
    });

    // R1351 (PR-872 review): a session refuses a helper whose sha256 is not the recorded one and tells the user to gate the
    // build again, so a re-gate must not copy the old record over a changed or missing file. Red: keep `gated.dotnetSidecar`
    // without reading the file (the record keeps sha "recorded"), or rebuild an unchanged one (calls is 1).
    test("R1351: a --regate builds current's sidecar again when the file is changed or missing, and keeps it when it is not", async () => {
      for (const now of ["recorded", "changed", undefined] as const) {
        await setup();
        const cur = await current();
        const dll = join(cur, "dotnet-sidecar", "AlDotNetSidecar.dll");
        await mkdir(dirname(dll), { recursive: true });
        await rm(dll, { force: true });
        if (now !== undefined) await writeFile(dll, now);
        const gatedFile = join(cur, ".gated");
        const old = JSON.parse(await readFile(gatedFile, "utf8"));
        const file = "dotnet-sidecar/AlDotNetSidecar.dll";
        await writeFile(
          gatedFile,
          JSON.stringify({ ...old, dotnetSidecar: { file, sha256: sha("recorded") } }),
        );
        const { deps, seen } = fake({ outcome: "pass", receiptSha: sha("alpha2") });
        deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
        let calls = 0;
        const withBuilder = {
          ...deps,
          buildSidecar: async (_c: string, out: string) => {
            calls++;
            await writeFile(join(out, "AlDotNetSidecar.dll"), "rebuilt");
            return join(out, "AlDotNetSidecar.dll");
          },
        };
        // The two checks a session makes on the folder before it starts: the build's record, then its sidecar.
        const bin = join(cur, "al-runner");
        const sessionSidecar = async () =>
          resolveDotnetSidecar(
            undefined,
            bin,
            await checkGated(bin, "alrunner 3.0.0-alpha.2 (91253f2d6)"),
          );
        if (now === "changed")
          expect(String(await sessionSidecar().catch((e: unknown) => e))).toContain(
            "al-runner-v3-dotnet-sidecar-changed",
          );
        expect(await updateOnce(withBuilder, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
        // The way out the refusal names works: the session now starts, on the recorded file, with no warning.
        expect(await sessionSidecar()).toEqual({ path: dll });
        const bytes = await readFile(dll, "utf8");
        expect(bytes).toBe(now === "recorded" ? "recorded" : "rebuilt");
        expect(calls).toBe(now === "recorded" ? 0 : 1);
        const g = JSON.parse(await readFile(gatedFile, "utf8"));
        expect(g.dotnetSidecar).toEqual({ file, sha256: sha(bytes) });
        expect(seen.logs.join("\n").includes("building it again (R1351)")).toBe(now !== "recorded");
      }
    });

    test("a --regate whose receipt qualifies writes this gate's batchFacts", async () => {
      await setup();
      const { deps } = fake({
        outcome: "pass",
        receiptSha: sha("alpha2"),
        batchFacts: ALL,
        dbmBatched: true,
        legs: withDbm("pass"),
      });
      deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
      const g = JSON.parse(await readFile(join(await current(), ".gated"), "utf8"));
      expect(g.batchFacts).toEqual(ALL);
    });
  });

  test("R614 I2: the gate's preparation line reaches the update log, tagged, on a pass and on a gate-fail", async () => {
    for (const outcome of ["pass", "gate-fail"] as const) {
      await setup();
      const { deps, seen } = fake({ outcome, prepLine: "fixture .alpackages: marked" });
      await updateOnce(deps);
      expect(seen.logs).toContain(
        "2026-10-21T00:00:00Z v3.0.0-alpha.3: fixture .alpackages: marked",
      );
    }
  });

  test("an edge pass while a v3 process runs: installed, current NOT moved, and retried (edge not marked seen)", async () => {
    await setup();
    const { deps, seen } = edgeOf({ outcome: "pass", inUse: true });
    expect(await edgeOnce(deps)).toBe("pass");
    expect(await current()).toBe(join(root, ALPHA2_DIR));
    expect(seen.logs.some((l) => l.includes("deferred: in use"))).toBe(true);
    expect(existsSync(join(root, "edge.last-seen"))).toBe(false);
  });

  test("a stale receipt (another nonce) or another binary's is infra-fail; current stays", async () => {
    await setup();
    expect(await updateOnce(fake({ outcome: "pass", badNonce: true }).deps)).toEqual([
      "infra-fail",
    ]);
    expect(await updateOnce(fake({ outcome: "pass", badSha: true }).deps)).toEqual(["infra-fail"]);
    expect(await updateOnce(fake({}).deps)).toEqual(["infra-fail"]);
    expect(await current()).toBe(join(root, "3.0.0-alpha.2-91253f2d6"));
  });

  test("three infra-fails in a row print a line for the orchestrator; infra-fail keeps nothing", async () => {
    await setup();
    const { deps, seen } = fake({});
    for (let i = 0; i < 3; i++) await updateOnce(deps);
    expect(seen.logs.some((l) => l.includes("3 infra-fails in a row"))).toBe(true);
    expect(existsSync(failedAt("v3.0.0-alpha.3"))).toBe(false);
  });

  test("a checksum mismatch is infra-fail and the tarball is never extracted", async () => {
    await setup();
    const { deps, seen } = fake({ outcome: "pass", badSums: true });
    expect(await updateOnce(deps)).toEqual(["infra-fail"]);
    expect(seen.extracts).toBe(0);
    expect(seen.gates).toEqual([]);
  });

  test("gate-fail goes to failed/<tag>@<commit>: the next run at that commit does not gate it again", async () => {
    await setup();
    const a = fake({ outcome: "gate-fail" });
    expect(await updateOnce(a.deps)).toEqual(["gate-fail"]);
    expect(existsSync(join(failedAt("v3.0.0-alpha.3"), "al-runner"))).toBe(true);
    const b = fake({ outcome: "pass" });
    expect(await updateOnce(b.deps)).toEqual(["gate-fail"]);
    expect(b.seen.gates).toEqual([]);
  });

  test("RC-2 (I-2): a build that gate-failed is gated AGAIN after .gated moves to a new LethAL commit, and NOT at the same commit", async () => {
    await setup();
    // The build gate-fails at the old commit, through the gate itself.
    const first = fake({ outcome: "gate-fail" });
    expect(await updateOnce(first.deps)).toEqual(["gate-fail"]);
    expect(first.seen.gates).toEqual([GATED_COMMIT]);
    // At the SAME commit it is not gated again: the gate is never invoked.
    const same = fake({ outcome: "pass" });
    expect(await updateOnce(same.deps)).toEqual(["gate-fail"]);
    expect(same.seen.gates.length).toBe(0);
    // A LethAL fix moves .gated to a new commit: the same build is gated again (0 -> 1).
    const cur = await current();
    const gated = JSON.parse(await readFile(join(cur, ".gated"), "utf8"));
    await writeFile(join(cur, ".gated"), JSON.stringify({ ...gated, lethalCommit: FIXED_COMMIT }));
    const fixed = fake({ outcome: "held" });
    expect(fixed.seen.gates.length).toBe(0);
    expect(await updateOnce(fixed.deps)).toEqual(["held"]);
    expect(fixed.seen.gates).toEqual([FIXED_COMMIT]);
    expect(existsSync(join(root, "held", "v3.0.0-alpha.3"))).toBe(true);
  });

  test("held is kept under held/, never blacklisted, and current does not move", async () => {
    await setup();
    const { deps, seen } = fake({ outcome: "held" });
    expect(await updateOnce(deps)).toEqual(["held"]);
    expect(existsSync(join(root, "held", "v3.0.0-alpha.3"))).toBe(true);
    expect(existsSync(failedAt("v3.0.0-alpha.3"))).toBe(false);
    expect(await current()).toBe(join(root, "3.0.0-alpha.2-91253f2d6"));
    expect(seen.logs.some((l) => l.includes("HELD"))).toBe(true);
  });

  // R-996: the upstream repro report, for a new candidate only, against the current pin, never a verdict.
  describe("R-996: the upstream repros run on each new candidate", () => {
    const withRepros = <D extends UpdateDeps>(
      deps: D,
      calls: string[][],
      lines: string[] | Error,
    ): D => ({
      ...deps,
      upstreamRepros: async (candidate: string, cur: string) => {
        calls.push([candidate, cur]);
        if (lines instanceof Error) throw lines;
        return lines;
      },
    });
    for (const outcome of ["pass", "gate-fail"] as const) {
      test(`an edge candidate (${outcome}): run on the candidate binary against current's, and every line logged`, async () => {
        await setup();
        const cur = join(await current(), "al-runner");
        const calls: string[][] = [];
        const { deps, seen } = edgeOf({ outcome });
        const r = await edgeOnce(
          withRepros(deps, calls, ["FLIPPED to BC: r1 T: re-run DO", "upstream repros: 1 test(s)"]),
        );
        expect(r).toBe(outcome);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.[1]).toBe(cur);
        expect(calls[0]?.[0]).not.toBe(cur);
        expect(seen.logs.some((l) => l.endsWith("FLIPPED to BC: r1 T: re-run DO"))).toBe(true);
      });
    }
    test("a failing repro run is logged and changes no verdict", async () => {
      await setup();
      const calls: string[][] = [];
      const { deps, seen } = edgeOf({ outcome: "pass" });
      expect(await edgeOnce(withRepros(deps, calls, new Error("boom")))).toBe("pass");
      expect(seen.logs.some((l) => l.includes("upstream repros not run: Error: boom"))).toBe(true);
    });
    test("not on --regate (no new build) and not on an infra-fail", async () => {
      await setup();
      const calls: string[][] = [];
      const re = fake({ outcome: "pass", receiptSha: sha("alpha2") });
      re.deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      await updateOnce(withRepros(re.deps, calls, []), { regateAt: REGATE_COMMIT });
      expect(calls).toEqual([]);
      await setup();
      const inf = edgeOf({ outcome: "infra-fail" });
      await edgeOnce(withRepros(inf.deps, calls, []));
      expect(calls).toEqual([]);
    });
  });

  // R1539. Red: drop the call, call it after the move, or let its throw through.
  describe("R1539: the cascade endings of each new candidate, as a report", () => {
    for (const outcome of ["pass", "gate-fail"] as const)
      test(`a candidate (${outcome}): both commits are asked while current stands, and every line is logged`, async () => {
        await setup();
        const before = await current();
        const calls: string[][] = [];
        const { deps, seen } = edgeOf({ outcome });
        const r = await edgeOnce({
          ...deps,
          cascadeEndings: async (next: string, cur: string) => {
            calls.push([next, cur, String((await current()) === before)]);
            return ["NEW UNKEPT cascade refusal: x"];
          },
        });
        expect(r).toBe(outcome);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.slice(1)).toEqual(["91253f2d6", "true"]);
        expect(calls[0]?.[0]).not.toBe("91253f2d6");
        expect(seen.logs.some((l) => l.endsWith("NEW UNKEPT cascade refusal: x"))).toBe(true);
      });
    test("a source that cannot be read is logged loudly and changes no verdict", async () => {
      await setup();
      const { deps, seen } = edgeOf({ outcome: "pass" });
      const cascadeEndings = async () => {
        throw new Error("read 0 endings");
      };
      expect(await edgeOnce({ ...deps, cascadeEndings })).toBe("pass");
      expect(seen.logs.some((l) => l.includes("CASCADE ENDINGS NOT READ"))).toBe(true);
    });
    // Red: drop `candidate` or the infra-fail condition.
    test("not on --regate (no new build) and not on an infra-fail", async () => {
      let calls = 0;
      const cascadeEndings = async () => {
        calls += 1;
        return [];
      };
      await setup();
      const re = fake({ outcome: "pass", receiptSha: sha("alpha2") });
      re.deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      await updateOnce({ ...re.deps, cascadeEndings }, { regateAt: REGATE_COMMIT });
      await setup();
      await edgeOnce({ ...edgeOf({ outcome: "infra-fail" }).deps, cascadeEndings });
      expect(calls).toBe(0);
    });
  });

  // PR-618: the family sweep, the candidate against current per cell; a report, never a verdict.
  describe("PR-618: the family sweep runs on each new candidate, as a report", () => {
    const SUMMARY_HEAD =
      "family\tjoin\tcells\tequal before\tequal now\tfixed\tregressed\tnewly refused\tnewly answered\tchanged, still wrong\trefusal changed\tno BC answer\tcell changed\terror";
    const withSweep = <D extends UpdateDeps>(
      deps: D,
      calls: string[][],
      lines: readonly string[] | Error,
    ): D => ({
      ...deps,
      familySweep: async (candidate: string, cur: string, out: string) => {
        calls.push([candidate, cur, out]);
        if (lines instanceof Error) throw lines;
        return lines;
      },
    });
    const REGRESSED = sweepReportLines(
      `${SUMMARY_HEAD}\na\tj\t2\t2\t1\t0\t1\t0\t0\t0\t0\t0\t0\t`,
      "family\tid\tcell\tmove\na\t51001\tT M\tregressed",
      "/out/candidate/moves.tsv",
    );

    // Red: pass current as the candidate (or the other way round), or drop the call.
    test("an edge candidate: swept against current's binary, into a new folder under the root, every line logged", async () => {
      await setup();
      const cur = join(await current(), "al-runner");
      const calls: string[][] = [];
      const { deps, seen } = edgeOf({ outcome: "pass" });
      expect(
        await edgeOnce(withSweep(deps, calls, ["family sweep, candidate against the pin: x"])),
      ).toBe("pass");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[1]).toBe(cur);
      expect(calls[0]?.[0]).not.toBe(cur);
      expect(calls[0]?.[2]?.startsWith(join(root, "family-sweep", ""))).toBe(true);
      expect(seen.logs.some((l) => l.endsWith("family sweep, candidate against the pin: x"))).toBe(
        true,
      );
    });

    // Red: let a regression change the outcome, or swallow the REGRESSION line.
    test("a regression is logged loudly and the gate's pass stands", async () => {
      await setup();
      expect(REGRESSED[1]).toStartWith("REGRESSION (family sweep): 1 cell(s)");
      const { deps, seen } = edgeOf({ outcome: "pass" });
      expect(await edgeOnce(withSweep(deps, [], REGRESSED))).toBe("pass");
      expect(
        seen.logs.some(
          (l) => l.includes("REGRESSION (family sweep): 1 cell(s)") && l.includes("a 51001"),
        ),
      ).toBe(true);
    });

    const SWEPT = (regressed: number, answered: number) =>
      sweepReportLines(
        `${SUMMARY_HEAD}\na\tj\t2\t2\t1\t0\t${regressed}\t0\t${answered}\t0\t0\t0\t0\t`,
        [
          "family\tid\tcell\tmove\tdepends\tclass before",
          ...(regressed > 0 ? ["a\t51001\tT M\tregressed\t\tequal"] : []),
          ...(answered > 0 ? ["a\t51002\tT M\tnewly answered\t\tv3 refused"] : []),
        ].join("\n"),
        "/out/candidate/moves.tsv",
      );
    const sweptBlock = async (lines: readonly string[] | Error): Promise<string[]> => {
      await setup();
      resetMustRead();
      const { deps } = edgeOf({ outcome: "pass" });
      expect(await edgeOnce(withSweep(deps, [], lines))).toBe("pass"); // a report: it blocks nothing
      return mustReadText().split("\n");
    };

    // Red: leave `read.sweep` unset, or take one kind of line out of `isLoudSweepLine`.
    test("R1602: the block holds a regression, a wrong answer and a sweep that did not run, each as a !! line", async () => {
      const both = await sweptBlock(SWEPT(1, 1));
      expect(both[0]).toBe("MUST READ: the lines marked !!");
      for (const kind of ["REGRESSION (family sweep): 1", "ANSWERED WRONGLY (family sweep): 1"])
        expect(both.filter((l) => l.startsWith(`  !! ${kind} cell(s)`))).toHaveLength(1);
      const died = await sweptBlock(new Error("sweep died"));
      expect(died).toContain("  !! FAMILY SWEEP FAILED (not run): Error: sweep died");
    });

    // Red: put every line of the sweep into the block, or print a kind with a count of 0.
    test("R1602: with no such cell the block says nothing of the sweep", async () => {
      const lines = SWEPT(0, 0);
      expect(lines).toHaveLength(1); // the count line stays in the log
      expect((await sweptBlock(lines)).filter((l) => /family sweep/i.test(l))).toEqual([]);
    });

    // Red: drop the catch's log line (a failed sweep would pass in silence), or let the throw escape.
    test("a sweep that throws is a loud FAILED line, and changes no verdict", async () => {
      await setup();
      const { deps, seen } = edgeOf({ outcome: "pass" });
      expect(await edgeOnce(withSweep(deps, [], new Error("sweep died")))).toBe("pass");
      expect(
        seen.logs.some((l) => l.includes("FAMILY SWEEP FAILED (not run): Error: sweep died")),
      ).toBe(true);
    });

    test("not on --regate (no new build) and not on an infra-fail", async () => {
      await setup();
      const calls: string[][] = [];
      const re = fake({ outcome: "pass", receiptSha: sha("alpha2") });
      re.deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      await updateOnce(withSweep(re.deps, calls, []), { regateAt: REGATE_COMMIT });
      expect(calls).toEqual([]);
      await setup();
      const inf = edgeOf({ outcome: "infra-fail" });
      await edgeOnce(withSweep(inf.deps, calls, []));
      expect(calls).toEqual([]);
    });

    // Red: sweep the candidate first, or without `--baseline <out>/pin`.
    test("realDeps: the pin is swept first, then the candidate with the pin as its baseline", async () => {
      const out = join(root, "fs-out");
      const argvs: string[][] = [];
      const d = realDeps(root, {
        run: async (argv) => {
          argvs.push(argv);
          const dir = argv[argv.indexOf("--out") + 1] ?? "";
          await mkdir(dir, { recursive: true });
          await writeFile(
            join(dir, "summary.tsv"),
            `${SUMMARY_HEAD}\na\tj\t1\t1\t1\t0\t0\t0\t0\t0\t0\t0\t0\t\n`,
          );
          await writeFile(join(dir, "moves.tsv"), "family\tid\n");
          return "";
        },
      });
      const lines = (await d.familySweep?.("/cand/al-runner", "/pin/al-runner", out)) ?? [];
      expect(argvs.map((a) => a.slice(2))).toEqual([
        ["--out", join(out, "pin"), "--bin", "/pin/al-runner"],
        [
          "--out",
          join(out, "candidate"),
          "--bin",
          "/cand/al-runner",
          "--baseline",
          join(out, "pin"),
        ],
      ]);
      expect(argvs[0]?.[1]).toEndWith("family-sweep.ts");
      expect(lines[0]).toContain("1 of 1 families");
      expect(lines.at(-1)).toMatch(/^family sweep took \d+ s \(pin and candidate\)$/);
    });
  });

  test("--regate gates the CURRENT build at the new commit; on pass .gated takes that commit", async () => {
    await setup();
    const { deps, seen } = fake({ outcome: "pass", receiptSha: sha("alpha2") });
    deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
    expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(seen.gates).toEqual([REGATE_COMMIT]);
    const g = JSON.parse(await readFile(join(await current(), ".gated"), "utf8"));
    expect(g.lethalCommit).toBe(REGATE_COMMIT);
  });

  test("R1017: --regate of a current that has a sidecar gates a copy that cannot see it, with current's .gated beside it", async () => {
    await setup();
    const cur = await current();
    await mkdir(join(cur, "dotnet-sidecar"), { recursive: true });
    await writeFile(join(cur, "dotnet-sidecar", "AlDotNetSidecar.dll"), "dll");
    const f = fake({ outcome: "pass", receiptSha: sha("alpha2") });
    f.deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
    const seenAtGate: { sidecar: boolean; gated: string | undefined; bytes: string }[] = [];
    const deps = {
      ...f.deps,
      runGate: async (
        c: string,
        env: Readonly<Record<string, string>>,
        log: (l: string) => Promise<void>,
      ) => {
        const p = env.LETHAL_ALRUNNER_V3_PATH ?? "";
        const g = join(dirname(p), ".gated");
        seenAtGate.push({
          sidecar: existsSync(join(dirname(p), "dotnet-sidecar")),
          gated: existsSync(g) ? await readFile(g, "utf8") : undefined,
          bytes: await readFile(p, "utf8"),
        });
        return f.deps.runGate(c, env, log);
      },
    };
    const gatedBefore = await readFile(join(cur, ".gated"), "utf8");
    expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(seenAtGate).toEqual([
      { sidecar: false, gated: gatedBefore, bytes: await readFile(join(cur, "al-runner"), "utf8") },
    ]);
    // current keeps its sidecar, and its .gated takes the new commit as before.
    expect(existsSync(join(cur, "dotnet-sidecar", "AlDotNetSidecar.dll"))).toBe(true);
    expect(JSON.parse(await readFile(join(cur, ".gated"), "utf8")).lethalCommit).toBe(
      REGATE_COMMIT,
    );
  });

  test("R1017: a binary with no sidecar beside it is gated in place, as before", async () => {
    await setup();
    const f = fake({ outcome: "pass", receiptSha: sha("alpha2") });
    f.deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
    expect(await updateOnce(f.deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(f.seen.envs[0]?.LETHAL_ALRUNNER_V3_PATH).toBe(join(await current(), "al-runner"));
  });

  test("R632 A: the gate gets LETHAL_ITEST_V3_CDO (the gate page's checkout by default), on a candidate and on --regate", async () => {
    await setup();
    const want = process.env.LETHAL_ITEST_V3_CDO ?? V3_CDO_DEFAULT;
    expect(V3_CDO_DEFAULT).toBe("/work/lethal-wt/cdo-r396");
    const a = fake({ outcome: "gate-fail" });
    await updateOnce(a.deps);
    expect(a.seen.envs.map((e) => e.LETHAL_ITEST_V3_CDO)).toEqual([want]);
    const b = fake({ outcome: "gate-fail", receiptSha: sha("alpha2") });
    await updateOnce(b.deps, { regateAt: REGATE_COMMIT });
    expect(b.seen.envs.map((e) => e.LETHAL_ITEST_V3_CDO)).toEqual([want]);
  });

  test("R632 C: the receipt is kept beside the outcome (failed/, held/, infra/, regate/) and its lines are logged", async () => {
    await setup();
    const line = "C: gate-fail: none-selected-exit: diverged, pre-committed matches";
    const a = fake({ outcome: "gate-fail", lines: [line] });
    expect(await updateOnce(a.deps)).toEqual(["gate-fail"]);
    const kept = join(failedAt("v3.0.0-alpha.3"), "receipt.json");
    expect(JSON.parse(await readFile(kept, "utf8")).lines).toEqual([line]);
    expect(a.seen.logs.join("\n")).toContain(line);

    await setup();
    const h = fake({ outcome: "held", lines: ["C: held: x"] });
    expect(await updateOnce(h.deps)).toEqual(["held"]);
    expect(existsSync(join(root, "held", "v3.0.0-alpha.3", "receipt.json"))).toBe(true);

    await setup();
    const i = fake({ outcome: "infra-fail", lines: ["D1: infra-fail: unset"] });
    expect(await updateOnce(i.deps)).toEqual(["infra-fail"]);
    const inf = join(root, "infra", "v3.0.0-alpha.3.receipt.json");
    expect(JSON.parse(await readFile(inf, "utf8")).lines).toEqual(["D1: infra-fail: unset"]);
    expect(i.seen.logs.join("\n")).toContain("D1: infra-fail: unset");

    await setup();
    const r = fake({ outcome: "gate-fail", receiptSha: sha("alpha2"), lines: ["T: gate-fail"] });
    expect(await updateOnce(r.deps, { regateAt: REGATE_COMMIT })).toEqual(["gate-fail"]);
    expect(existsSync(join(root, "regate", `${REGATE_COMMIT}.receipt.json`))).toBe(true);
    expect(existsSync(join(root, "failed"))).toBe(false);
  });

  test("R632 D: the failed/ early return is logged, with the --regate hint", async () => {
    await setup();
    await updateOnce(fake({ outcome: "gate-fail" }).deps);
    const b = fake({ outcome: "pass" });
    expect(await updateOnce(b.deps)).toEqual(["gate-fail"]);
    expect(b.seen.logs.join("\n")).toMatch(/already gate-failed at abcdef1.*--regate/);
  });

  test("R632 D: the alpha path and --regate are skipped with 3 other heavy jobs or under 10 GB; 2 and 10 proceed", async () => {
    await setup();
    for (const o of [{ heavy: 3 }, { free: 9 }]) {
      const a = fake({ outcome: "pass", ...o });
      expect(await updateOnce(a.deps)).toEqual(["skipped"]);
      const r = fake({ outcome: "pass", receiptSha: sha("alpha2"), ...o });
      expect(await updateOnce(r.deps, { regateAt: REGATE_COMMIT })).toEqual(["skipped"]);
      expect(a.seen.gates.length + r.seen.gates.length).toBe(0);
      expect(a.seen.logs.join("\n")).toMatch(/skipped for the day/);
    }
    expect(await updateOnce(fake({ outcome: "pass", heavy: 2, free: 10 }).deps)).toEqual(["pass"]);
  });

  test("R952: where the cgroup names a limit, the memory rule decides, not the job count", async () => {
    await setup();
    // 3 heavy jobs and 2 GB by free: skipped before; memory admits the gate, so it runs
    const busy = fake({
      outcome: "pass",
      heavy: 3,
      free: 2,
      mem: { refuse: false, message: "admitted" },
    });
    expect(await updateOnce(busy.deps)).toEqual(["pass"]);
    // no heavy job at all, but memory refuses: skipped, and the log names the memory reading
    const full = fake({
      outcome: "pass",
      heavy: 0,
      mem: { refuse: true, message: "memory: max 32.0 GiB ... -> REFUSED (x)" },
    });
    expect(await updateOnce(full.deps)).toEqual(["skipped"]);
    expect(full.seen.gates).toEqual([]);
    expect(full.seen.logs.join("\n")).toContain("skipped for the day: memory: max 32.0 GiB");
    // no cgroup limit to read: the job count decides as before
    const host = fake({ outcome: "pass", heavy: 3, mem: "no-limit" });
    expect(await updateOnce(host.deps)).toEqual(["skipped"]);
    expect(host.seen.logs.join("\n")).toContain("3 heavy jobs are running");
  });

  test("PR-60: under a cgroup limit freeGb is never called; with none it is, and the log says it reads the host", async () => {
    await setup();
    const limited = fake({ outcome: "pass", mem: { refuse: false, message: "admitted" } });
    const boom = async (): Promise<number> => {
      throw new Error("freeGb must not be called under a cgroup limit");
    };
    expect(await updateOnce({ ...limited.deps, freeGb: boom })).toEqual(["pass"]);
    const refused = fake({ outcome: "pass", mem: { refuse: true, message: "memory: REFUSED" } });
    expect(await updateOnce({ ...refused.deps, freeGb: boom })).toEqual(["skipped"]);
    const host = fake({ outcome: "pass", free: 2, mem: "no-limit" });
    expect(await updateOnce(host.deps)).toEqual(["skipped"]);
    expect(host.seen.logs.join("\n")).toContain("reads the host");
  });

  test("R633 I1: gate.log is kept beside the outcome, even with no receipt, and the gate's error is logged", async () => {
    await setup();
    const i = fake({
      gateLog: "C: refusal-row-shape = diverged | exit 1",
      throwText: "exit 1: boom",
    });
    expect(await updateOnce(i.deps)).toEqual(["infra-fail"]);
    expect(await readFile(join(root, "infra", "v3.0.0-alpha.3.gate.log"), "utf8")).toContain(
      "refusal-row-shape = diverged",
    );
    expect(existsSync(join(root, "infra", "v3.0.0-alpha.3.receipt.json"))).toBe(false);
    expect(i.seen.logs.join("\n")).toContain("exit 1: boom");
    // R1389: a later run with no raw rows leaves none of the earlier run's beside its own outcome
    const raw = join(root, "infra", "v3.0.0-alpha.3.serve-keep-clean.json");
    expect(existsSync(raw)).toBe(true);
    await updateOnce(fake({ throwText: "exit 1: again" }).deps);
    expect(existsSync(raw)).toBe(false);

    await setup();
    await updateOnce(fake({ outcome: "gate-fail", gateLog: "g" }).deps);
    expect(existsSync(join(failedAt("v3.0.0-alpha.3"), "gate.log"))).toBe(true);
    // R1389: leg C's raw rows too, else a person who reads `unclean` finds nothing
    expect(existsSync(join(failedAt("v3.0.0-alpha.3"), "serve-keep-clean.json"))).toBe(true);

    await setup();
    await updateOnce(fake({ outcome: "held", gateLog: "h" }).deps);
    expect(existsSync(join(root, "held", "v3.0.0-alpha.3", "gate.log"))).toBe(true);

    await setup();
    const r = fake({ outcome: "pass", receiptSha: sha("alpha2"), gateLog: "r" });
    await updateOnce(r.deps, { regateAt: REGATE_COMMIT });
    expect(existsSync(join(root, "regate", `${REGATE_COMMIT}.gate.log`))).toBe(true);
  });

  test("R805: a pass keeps its receipt and gate.log beside .gated; a gate-fail keeps them only under failed/", async () => {
    await setup();
    await updateOnce(fake({ outcome: "pass", gateLog: "O1: commit kind" }).deps);
    const dest = join(root, ALPHA3_DIR);
    expect(await readFile(join(dest, "gate.log"), "utf8")).toBe("O1: commit kind");
    expect(JSON.parse(await readFile(join(dest, "receipt.json"), "utf8")).outcome).toBe("pass");

    await setup();
    await updateOnce(fake({ outcome: "gate-fail", gateLog: "g" }).deps);
    expect(existsSync(join(failedAt("v3.0.0-alpha.3"), "gate.log"))).toBe(true);
    expect(existsSync(join(root, "3.0.0-alpha.3-c893e3633"))).toBe(false);
  });

  test("R805: a deferred pass and an edge pass keep both files; a regate pass leaves the build folder alone", async () => {
    await setup();
    await edgeOnce(edgeOf({ outcome: "pass", gateLog: "d", inUse: true }).deps);
    const deferred = join(root, EDGE_DIR);
    expect(await current()).toBe(join(root, ALPHA2_DIR));
    expect(existsSync(join(deferred, "gate.log"))).toBe(true);
    expect(existsSync(join(deferred, "receipt.json"))).toBe(true);

    await setup();
    const e = fake({ outcome: "pass", gateLog: "e" });
    await edgeOnce({ ...e.deps, edgeCommit: async () => "c893e3633" });
    expect(existsSync(join(await current(), "gate.log"))).toBe(true);
    expect(existsSync(join(await current(), "receipt.json"))).toBe(true);

    await setup();
    const r = fake({ outcome: "pass", receiptSha: sha("alpha2"), gateLog: "r" });
    await updateOnce(r.deps, { regateAt: REGATE_COMMIT });
    expect(existsSync(join(await current(), "gate.log"))).toBe(false);
    expect(existsSync(join(await current(), "receipt.json"))).toBe(false);
  });

  test("R805: a re-pass of one build keeps only the latest log; a failed copy still moves current", async () => {
    await setup();
    const dest = join(root, ALPHA3_DIR);
    await mkdir(dest);
    await writeFile(join(dest, "gate.log"), "an older pass");
    await updateOnce(fake({ outcome: "pass", gateLog: "the latest pass" }).deps);
    expect(await readFile(join(dest, "gate.log"), "utf8")).toBe("the latest pass");

    await setup();
    await mkdir(join(root, EDGE_DIR, "gate.log"), { recursive: true });
    const { deps, seen } = edgeOf({ outcome: "pass", gateLog: "p" });
    expect(await edgeOnce(deps)).toBe("pass");
    expect(await current()).toBe(join(root, EDGE_DIR));
    expect(seen.logs.join("\n")).toMatch(/gate\.log not kept/);
  });

  test("R633 M2: a failed copy is logged and never blocks the verdict (a regate pass still writes .gated)", async () => {
    await setup();
    await writeFile(join(root, "regate"), "a file where the folder should be");
    const { deps, seen } = fake({ outcome: "pass", receiptSha: sha("alpha2"), gateLog: "r" });
    expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    const g = JSON.parse(await readFile(join(await current(), ".gated"), "utf8"));
    expect(g.lethalCommit).toBe(REGATE_COMMIT);
    expect(seen.logs.join("\n")).toMatch(/not kept/);
  });

  test("R633 I1: runToLog writes stdout and stderr to the log on every exit, and throws on non-zero", async () => {
    await setup();
    const log = join(root, "gate.log");
    await runToLog(["sh", "-c", "echo out-0; echo err-0 >&2"], {}, root, log);
    expect(await readFile(log, "utf8")).toMatch(/out-0[\s\S]*err-0/);
    await expect(
      runToLog(["sh", "-c", "echo out-3; echo err-3 >&2; exit 3"], {}, root, log),
    ).rejects.toThrow(/exit 3[\s\S]*err-3/);
    expect(await readFile(log, "utf8")).toMatch(/out-3[\s\S]*err-3/);
  });
});

describe("R950: which running process a move of `current` affects", () => {
  const root = "/work/tools/al-runner-v3";
  const exe = `${root}/edge-42af5d384-42af5d384/al-runner`;
  test("one started through current/ counts; one on an explicit build path does not", () => {
    expect(movesUnder(root, exe, `${root}/current/al-runner`)).toBe(true);
    expect(movesUnder(root, exe, exe)).toBe(false);
    expect(movesUnder(root, exe, `${root}/edge-2bd87774f-2bd87774f/al-runner`)).toBe(false);
  });
  test("the safe side: an unreadable or relative argv[0] counts; a process off root never does", () => {
    expect(movesUnder(root, exe, undefined)).toBe(true);
    expect(movesUnder(root, exe, "al-runner")).toBe(true);
    expect(movesUnder(root, "/usr/bin/bash", `${root}/current/al-runner`)).toBe(false);
  });
  test("a non-normal path through current/ counts (build review r1)", () => {
    for (const a of [
      `${root}//current/al-runner`,
      `${root}/./current/al-runner`,
      `${root}/edge-x/../current/al-runner`,
    ])
      expect(movesUnder(root, exe, a), a).toBe(true);
  });
  test("argv[0] is the cmdline's first NUL-separated field; none when the cmdline is empty", () => {
    expect(argv0FromCmdline(`${root}/current/al-runner\0serve\0--x\0`)).toBe(
      `${root}/current/al-runner`,
    );
    expect(argv0FromCmdline("")).toBeUndefined();
  });
});

describe("R633 I2 and M5", () => {
  test("I2: a skipped --regate exits 2; a skipped alpha run, or a regate that ran, exits 0", () => {
    expect(updateExitCode(true, ["skipped"])).toBe(2);
    expect(updateExitCode(false, ["skipped"])).toBe(0);
    expect(updateExitCode(true, ["pass"])).toBe(0);
  });
  test("R851: one job counts once, whatever its wrappers and workers", () => {
    const job = 77;
    const p = (pid: number, args: string, pgid = job) => ({ pid, ppid: 1, pgid, args });
    const procs = [
      p(1, "bash -c cd /x && bun packages/runner/itest/al-runner-v3.itest.ts"),
      p(2, "flock -n -E 111 /coord/locks/heavy.1 bun packages/runner/itest/al-runner-v3.itest.ts"),
      p(3, "bun packages/runner/itest/al-runner-v3.itest.ts"),
      p(4, "/home/dev/.bun/bin/bun packages/runner/itest/al-runner-v3.itest.ts"),
      p(5, "bun packages/runner/itest/al-runner-v3.itest.ts --worker 1", 88),
    ];
    expect(countHeavyJobs(procs, 1)).toBe(1);
  });
  test("R934: a queued heavy-slot.sh --wait waiter is no job; a holding wrapper counts once, by its slot", () => {
    const cmd = "bun packages/runner/src/cli.ts run --project /x";
    const waiter = {
      pid: 1,
      ppid: 0,
      pgid: 1,
      args: `bash scripts/heavy-slot.sh --wait other ${cmd}`,
    };
    const sleeping = { pid: 2, ppid: 1, pgid: 1, args: "sleep 5" };
    expect(countHeavyJobs([waiter, sleeping], 0)).toBe(0);
    const holder = { pid: 3, ppid: 0, pgid: 3, args: `bash scripts/heavy-slot.sh other ${cmd}` };
    const job = { pid: 4, ppid: 3, pgid: 3, args: cmd };
    expect(countHeavyJobs([waiter, sleeping, holder, job], 1)).toBe(1);
  });
  test("R952: a --peak waiter is no job; a job whose argv only mentions heavy-slot.sh is still one", () => {
    const cmd = "bun packages/runner/src/cli.ts run --project /x";
    const waiter = {
      pid: 1,
      ppid: 0,
      pgid: 1,
      args: `bash scripts/heavy-slot.sh --wait --peak gate other ${cmd}`,
    };
    expect(countHeavyJobs([waiter], 0)).toBe(0);
    // the counted direction: a heavy job in its own group naming the wrapper later in its argv
    const mention = {
      pid: 5,
      ppid: 0,
      pgid: 5,
      args: `${cmd} --note scripts/heavy-slot.sh other x`,
    };
    expect(countHeavyJobs([mention], 0)).toBe(1);
  });
  test("PR-844: the heat rule's guard is no job of its own, and a --cores wrapper is a wrapper", () => {
    const cmd = "bun packages/runner/src/cli.ts run --project /x";
    const slot = `bash scripts/heavy-slot.sh --wait --peak gate --cores 14-15 other ${cmd}`;
    expect(countHeavyJobs([{ pid: 1, ppid: 0, pgid: 1, args: slot }], 0)).toBe(0);
    const rows = [
      { pid: 3, ppid: 0, pgid: 3, args: slot },
      { pid: 4, ppid: 3, pgid: 3, args: `/usr/bin/bun scripts/heat-rule.ts run 14-15 ${cmd}` },
      { pid: 5, ppid: 4, pgid: 5, args: cmd },
    ];
    expect(countHeavyJobs(rows, 1)).toBe(1);
  });
  test("R952 review: the Bash tool's shell that launched a queued waiter is no job", () => {
    const cmd = "bun packages/runner/src/cli.ts run --project /x";
    const shell = {
      pid: 1,
      ppid: 0,
      pgid: 1,
      args: `/bin/bash -c source /tmp/snap.sh && eval 'cd /w && bash scripts/heavy-slot.sh --wait other ${cmd}'`,
    };
    const waiter = {
      pid: 2,
      ppid: 1,
      pgid: 2,
      args: `bash scripts/heavy-slot.sh --wait other ${cmd}`,
    };
    expect(countHeavyJobs([shell, waiter], 0)).toBe(0);
    // the same shell with no wrapper below it still names a job of its own
    expect(countHeavyJobs([shell], 0)).toBe(1);
  });
  // R930: the shape measured 2026-11-11 with an invented command: the harness's shell, the job's
  // shell and `timeout` (which moves itself into a new group) are three groups for one job.
  test("R930: shells above a job's own process add no job; a reader is never one", () => {
    const cmd = "bun packages/runner/src/cli.ts run --project /x";
    const procs = [
      { pid: 1, ppid: 0, pgid: 1, args: `/bin/bash -c source snap.sh && eval 'timeout 9 ${cmd}'` },
      { pid: 2, ppid: 1, pgid: 2, args: `bash scripts/heavy-slot.sh other timeout 9 ${cmd}` },
      { pid: 3, ppid: 2, pgid: 3, args: `timeout 9 ${cmd}` },
      { pid: 4, ppid: 3, pgid: 3, args: cmd },
    ];
    expect(countHeavyJobs(procs, 0)).toBe(1);
    const grep = { pid: 5, ppid: 0, pgid: 5, args: `grep -E cli.ts run|itest` };
    expect(countHeavyJobs([grep, ...procs], 0)).toBe(1);
  });
  test("R930: a shell with no job below it still counts (only it may name the work)", () => {
    // review r2 (corpus-snapshot): only the shell names the corpus; its child names nothing heavy.
    const census = [
      { pid: 6, ppid: 0, pgid: 6, args: "bash -c cd /work/src/BC.History && bun census.ts ." },
      { pid: 7, ppid: 6, pgid: 6, args: "bun census.ts ." },
    ];
    expect(countHeavyJobs(census, 0)).toBe(1);
    // A retry loop between attempts reads as a job too: the safe direction (a skipped update).
    const loop = {
      pid: 8,
      ppid: 0,
      pgid: 8,
      args: "sh -c until bun packages/runner/src/cli.ts run --project /x; do sleep 60; done",
    };
    expect(countHeavyJobs([loop], 0)).toBe(1);
  });
  test("R930: two real jobs started through shells still count as two", () => {
    const job = (g: number, cmd: string) => [
      { pid: g, ppid: 0, pgid: g, args: `bash -c timeout 9 ${cmd}` },
      { pid: g + 1, ppid: g, pgid: g + 1, args: `timeout 9 ${cmd}` },
      { pid: g + 2, ppid: g + 1, pgid: g + 1, args: cmd },
    ];
    const procs = [
      ...job(10, "bun packages/runner/src/cli.ts run --project /a"),
      ...job(20, "/home/dev/.bun/bin/bun packages/runner/itest/al-runner-v3.itest.ts"),
    ];
    expect(countHeavyJobs(procs, 0)).toBe(2);
    expect(countHeavyJobs(procs, 1, ["baseapp"])).toBe(3);
  });
  test("R851: three real jobs still count as three, and stop the update", () => {
    const p = (pid: number, pgid: number) => ({
      pid,
      ppid: 1,
      pgid,
      args: "bun scripts/verify.ts",
    });
    expect(countHeavyJobs([p(1, 10), p(2, 20), p(3, 30)], 0)).toBe(3);
  });
  test("R851: a held lock is a job even when no process names one", () => {
    expect(countHeavyJobs([], 3)).toBe(3);
    expect(countHeavyJobs([{ pid: 1, ppid: 1, pgid: 1, args: "sleep 100" }], 2)).toBe(2);
  });
  test("R905: two jobs with a BaseApp-class or unclassed slot fill the container; two other do not", () => {
    expect(countHeavyJobs([], 2, ["baseapp", "other"])).toBe(3);
    expect(countHeavyJobs([], 2, [undefined, "other"])).toBe(3);
    expect(countHeavyJobs([], 2, ["other", "other"])).toBe(2);
    expect(countHeavyJobs([], 1, ["baseapp"])).toBe(1);
  });
  test("M5: a heavy job is counted with a bare or a full-path bun; the update script is not", () => {
    for (const cmd of [
      "bun packages/runner/itest/al-runner-v3.itest.ts",
      "/home/dev/.bun/bin/bun packages/runner/itest/al-runner-v3.itest.ts",
      "/usr/local/bin/bun scripts/verify.ts",
    ])
      expect(HEAVY_JOB.test(cmd)).toBe(true);
    expect(HEAVY_JOB.test("bun scripts/al-runner-v3-update.ts --regate x")).toBe(false);
  });
});

describe("RC-3 (M3): the receipt must prove what it claims", () => {
  const write = async (r: object) => {
    const p = join(root, "receipt.json");
    await writeFile(p, JSON.stringify(r));
    return p;
  };
  const base = (o: object = {}) => ({
    nonce: "n",
    binarySha256: "s",
    lethalCommit: GATED_COMMIT,
    dirty: false,
    outcome: "pass",
    legs: legsFor("pass"),
    ...o,
  });
  test("every leg passed at the requested commit: pass", async () => {
    await setup();
    expect((await readReceipt(await write(base()), "n", "s", GATED_COMMIT)).outcome).toBe("pass");
  });
  test("R1150 (PR-238): a pass naming a pin this checkout lacks is infra-fail by name; a known pin passes; a held one stays held", async () => {
    await setup();
    const gone = await readReceipt(
      await write(base({ pinApplied: "edge-0000gone0", pinDigest: "0".repeat(64) })),
      "n",
      "s",
      GATED_COMMIT,
    );
    expect(gone.outcome).toBe("infra-fail");
    expect(gone.why).toMatch(
      /the gate applied pin edge-0000gone0, which this checkout does not have/,
    );
    const known = V3_BUILD_PINS[0];
    if (known === undefined) throw new Error("no hand pin");
    const ok = await readReceipt(
      await write(base({ pinApplied: known.id, pinDigest: v3ReadingsDigest(known) })),
      "n",
      "s",
      GATED_COMMIT,
    );
    expect(ok.outcome).toBe("pass");
    const held = await readReceipt(
      await write(base({ outcome: "held", legs: legsFor("held"), pinApplied: "edge-0000gone0" })),
      "n",
      "s",
      GATED_COMMIT,
    );
    expect(held.outcome).toBe("held");
  });
  test("outcome pass with a leg missing, or skipped, is infra-fail", async () => {
    await setup();
    const { T: _t, ...missing } = legsFor("pass");
    expect(
      (await readReceipt(await write(base({ legs: missing })), "n", "s", GATED_COMMIT)).outcome,
    ).toBe("infra-fail");
    expect(
      (
        await readReceipt(
          await write(base({ legs: { ...legsFor("pass"), X: "skipped" } })),
          "n",
          "s",
          GATED_COMMIT,
        )
      ).outcome,
    ).toBe("infra-fail");
    expect(
      (await readReceipt(await write(base({ legs: {} })), "n", "s", GATED_COMMIT)).outcome,
    ).toBe("infra-fail");
  });
  test("R632 A: an infra-fail receipt that lacks legs names the missing legs in why", async () => {
    await setup();
    const { D1: _d, D1c: _c, ...legs } = legsFor("pass");
    const r = await readReceipt(
      await write(base({ outcome: "infra-fail", legs })),
      "n",
      "s",
      GATED_COMMIT,
    );
    expect(r.outcome).toBe("infra-fail");
    expect(r.why).toMatch(/missing legs D1,D1c/);
    const full = await readReceipt(await write(base()), "n", "s", GATED_COMMIT);
    expect(full.why).not.toMatch(/missing/);
  });
  test("outcome pass with a gate-fail leg is infra-fail (the legs and the outcome disagree)", async () => {
    await setup();
    const legs = { ...legsFor("pass"), S1: "gate-fail" };
    const r = await readReceipt(await write(base({ legs })), "n", "s", GATED_COMMIT);
    expect(r.outcome).toBe("infra-fail");
    expect(r.why).toMatch(/give gate-fail/);
  });
  test("a receipt of another LethAL commit is infra-fail", async () => {
    await setup();
    const r = await readReceipt(
      await write(base({ lethalCommit: "0000000aaaaaaa" })),
      "n",
      "s",
      GATED_COMMIT,
    );
    expect(r.outcome).toBe("infra-fail");
    expect(r.why).toMatch(/not the requested/);
  });
  test("F6: a PREFIX of the requested commit, either way, is infra-fail; only the full equal sha passes", async () => {
    await setup();
    for (const at of [GATED_COMMIT.slice(0, 2), GATED_COMMIT.slice(0, 12)]) {
      const r = await readReceipt(await write(base({ lethalCommit: at })), "n", "s", GATED_COMMIT);
      expect(r.outcome).toBe("infra-fail");
    }
    const short = await readReceipt(await write(base()), "n", "s", GATED_COMMIT.slice(0, 12));
    expect(short.outcome).toBe("infra-fail");
  });
  test("F5: a pass from a dirty gate worktree (or one that does not say) is infra-fail", async () => {
    await setup();
    for (const dirty of [true, undefined]) {
      const r = await readReceipt(await write(base({ dirty })), "n", "s", GATED_COMMIT);
      expect(r.outcome).toBe("infra-fail");
      expect(r.why).toMatch(/not clean/);
    }
  });
});

// The fixture .alpackages half (R614) is `prepareFixtureSymbols`, tested in
// packages/runner/tests/fixture-symbols.test.ts.
describe("M4: the gate worktree is prepared", () => {
  test("bun install (F5: --frozen-lockfile) and the native parser build always run", () => {
    expect(GATE_STEPS).toEqual([
      ["bun", "install", "--frozen-lockfile"],
      ["bun", "scripts/build-native-parser.ts"],
    ]);
  });
});

linuxOnly("the daily edge path (edgeOnce)", () => {
  const edge = (
    o: Parameters<typeof fake>[0],
    e: { commit?: string; heavy?: number; free?: number } = {},
  ) => {
    const f = fake(o);
    return {
      ...f,
      deps: {
        ...f.deps,
        edgeCommit: async () => e.commit ?? "c893e3633",
        heavyJobs: async () => e.heavy ?? 0,
        freeGb: async () => e.free ?? 20,
      },
    };
  };

  test("an unchanged edge commit is a no-op: nothing downloaded or gated", async () => {
    await setup();
    await writeFile(join(root, "edge.last-seen"), "c893e3633\n");
    const { deps, seen } = edge({ outcome: "pass" });
    expect(await edgeOnce(deps)).toBe("no-op");
    expect(seen.gates).toEqual([]);
    expect(seen.extracts).toBe(0);
  });

  test("a new commit is gated; a pass moves the pointer and records the commit as seen", async () => {
    await setup();
    await writeFile(join(root, "edge.last-seen"), "0000000aaa\n");
    const { deps, seen } = edge({ outcome: "pass" });
    expect(await edgeOnce(deps)).toBe("pass");
    expect(seen.gates).toEqual([GATED_COMMIT]);
    expect(await current()).not.toBe(join(root, "3.0.0-alpha.2-91253f2d6"));
    expect((await readFile(join(root, "edge.last-seen"), "utf8")).trim()).toBe("c893e3633");
  });

  test("R586d: --edge stays a single candidate: a failing edge never falls back to a release", async () => {
    await setup();
    const { deps, seen } = edge({
      outcome: "gate-fail",
      tags: ["edge", "v3.0.0-alpha.5", "v3.0.0-alpha.4", "v3.0.0-alpha.2"],
    });
    expect(await edgeOnce(deps)).toBe("gate-fail");
    expect(seen.tagsGated).toEqual(["edge-c893e3633"]);
    expect(await current()).toBe(join(root, "3.0.0-alpha.2-91253f2d6"));
  });

  test("a bad hash is refused and nothing is extracted; the commit is NOT marked seen (retried)", async () => {
    await setup();
    const { deps, seen } = edge({ outcome: "pass", badSums: true });
    expect(await edgeOnce(deps)).toBe("infra-fail");
    expect(seen.extracts).toBe(0);
    expect(existsSync(join(root, "edge.last-seen"))).toBe(false);
  });

  test("a gate-fail leaves the pointer unmoved; held is kept, not blacklisted", async () => {
    await setup();
    expect(await edgeOnce(edge({ outcome: "gate-fail" }).deps)).toBe("gate-fail");
    expect(await current()).toBe(join(root, "3.0.0-alpha.2-91253f2d6"));
    await rm(join(root, "edge.last-seen"));
    const version = "al-runner 3.0.0-alpha.3+edge.20261021 (d00d00d00)";
    expect(await edgeOnce(edge({ outcome: "held", version }, { commit: "d00d00d00" }).deps)).toBe(
      "held",
    );
    expect(existsSync(join(root, "held", "edge-d00d00d00"))).toBe(true);
    expect(existsSync(failedAt("edge-d00d00d00"))).toBe(false);
    expect(await current()).toBe(join(root, "3.0.0-alpha.2-91253f2d6"));
  });

  test("R1578: a download that is another build than the name read is refused: nothing gated, kept or marked seen", async () => {
    for (const outcome of ["pass", "held", "gate-fail"] as const) {
      await setup();
      const { deps, seen } = edge({ outcome }, { commit: "d00d00d00" });
      expect(await edgeOnce(deps)).toBe("skipped");
      expect(seen.gates).toEqual([]);
      expect(seen.published).toEqual([]);
      for (const d of ["held", "failed", "infra"]) expect(existsSync(join(root, d))).toBe(false);
      expect(existsSync(join(root, "edge.last-seen"))).toBe(false);
      expect(await current()).toBe(join(root, "3.0.0-alpha.2-91253f2d6"));
      expect(seen.logs.join("\n")).toMatch(
        /al-runner-v3-edge-name-mismatch.*d00d00d00.*c893e3633.*not marked seen/,
      );
      expect((await readdir(root)).filter((d) => d.startsWith(".work-"))).toEqual([]);
    }
  });

  test("R1578: a failed download is infra-fail at once: current is not re-gated first, no work folder stays", async () => {
    await setup();
    const f = edge({
      outcome: "pass",
      inputsMovedAt: { [GATED_COMMIT]: ["packages/runner/itest/gate-expected.ts"] },
      realSha: true,
    });
    const download = async (): Promise<never> => {
      throw new Error("no network");
    };
    expect(await edgeOnce({ ...f.deps, download })).toBe("infra-fail");
    expect(f.seen.gates).toEqual([]);
    expect(f.seen.logs.join("\n")).toMatch(/infra-fail: download: Error: no network/);
    expect(existsSync(join(root, "infra", "edge-c893e3633.count"))).toBe(true);
    expect((await readdir(root)).filter((d) => d.startsWith(".work-"))).toEqual([]);
  });

  test("R1578: the edge is downloaded right after its name is read, before the re-gate of current", async () => {
    await setup();
    const f = edge({
      outcome: "pass",
      inputsMovedAt: { [GATED_COMMIT]: ["packages/runner/itest/gate-expected.ts"] },
      realSha: true,
    });
    const order: string[] = [];
    const { edgeCommit, download, runGate } = f.deps;
    const deps = {
      ...f.deps,
      edgeCommit: async () => {
        order.push("name");
        return edgeCommit();
      },
      download: async (tag: string, dir: string) => {
        order.push("download");
        return download(tag, dir);
      },
      runGate: async (...a: Parameters<typeof runGate>) => {
        order.push(`gate ${a[0] === FIXED_COMMIT ? "script's commit" : a[0]}`);
        await runGate(...a);
      },
    };
    expect(await edgeOnce(deps)).toBe("pass");
    expect(order).toEqual([
      "name",
      "download",
      "gate script's commit", // the re-gate of current
      "gate script's commit", // the edge
    ]);
    expect(f.seen.downloads).toBe(1);
  });

  /** A saved download in `<root>/saved/<name>`, and the edge path on it; GitHub is out of reach. */
  const saved = async (name: string, o: Parameters<typeof fake>[0], tarball = "tarball") => {
    await setup();
    const folder = join(root, "saved", name);
    await mkdir(folder, { recursive: true });
    const file = "al-runner-edge-x86_64-unknown-linux-musl.tar.xz";
    await writeFile(join(folder, file), tarball);
    await writeFile(join(folder, "SHA256SUMS"), `${sha("tarball")}  ${file}\n`);
    const f = fake(o);
    const offline = async (): Promise<never> => {
      throw new Error("GitHub was asked");
    };
    return { folder, seen: f.seen, deps: { ...f.deps, edgeCommit: offline, download: offline } };
  };

  test("R1578: --edge-saved gates a saved download as --edge does, and asks GitHub nothing", async () => {
    const s = await saved("edge-c893e3633", { outcome: "pass" });
    expect(await edgeOnce(savedEdge(s.deps, s.folder))).toBe("pass");
    expect(s.seen.gates).toEqual([GATED_COMMIT]);
    expect(await current()).toBe(join(root, EDGE_DIR));
    expect((await readdir(s.folder)).sort()).toEqual([
      "SHA256SUMS",
      "al-runner-edge-x86_64-unknown-linux-musl.tar.xz",
    ]);
  });

  test("R1578: --edge-saved refuses another build, other bytes, and a folder without a commit in its name", async () => {
    const other = await saved("edge-d00d00d00", { outcome: "pass" });
    expect(await edgeOnce(savedEdge(other.deps, other.folder))).toBe("skipped");
    expect(other.seen.logs.join("\n")).toMatch(/al-runner-v3-edge-name-mismatch/);
    const bytes = await saved("edge-c893e3633", { outcome: "pass" }, "changed");
    expect(await edgeOnce(savedEdge(bytes.deps, bytes.folder))).toBe("infra-fail");
    expect(bytes.seen.logs.join("\n")).toMatch(/CHECKSUM MISMATCH/);
    for (const s of [other, bytes]) expect(s.seen.gates).toEqual([]);
    expect(await current()).toBe(join(root, ALPHA2_DIR));
    expect(() => savedEdge(bytes.deps, "/x/newest")).toThrow(
      /al-runner-v3-edge-saved-refused.*edge-<commit>/,
    );
    // held/ and failed/ use the name, so a longer spelling of the same commit is another key.
    const long = await saved("edge-c893e3633aa", { outcome: "pass" });
    expect(await edgeOnce(savedEdge(long.deps, long.folder))).toBe("skipped");
    const two = await saved("edge-c893e3633", { outcome: "pass" });
    await writeFile(join(two.folder, "b-x86_64-unknown-linux-gnu.tar.xz"), "tarball");
    expect(await edgeOnce(savedEdge(two.deps, two.folder))).toBe("infra-fail");
    expect(two.seen.logs.join("\n")).toMatch(/exactly one linux-x64 tarball/);
  });

  test("R1578: --edge-saved keeps the live edge's mark, and refuses a build that is installed or held", async () => {
    const s = await saved("edge-c893e3633", { outcome: "pass" });
    const marks = join(root, "edge.last-seen");
    await writeFile(marks, "0000000aaa\n");
    const run = () => edgeOnce(savedEdge(s.deps, s.folder));
    expect(await run()).toBe("pass");
    expect(await readFile(marks, "utf8")).toBe("0000000aaa\nc893e3633\n");
    expect(await run()).toBe("no-op");
    // The daily run: neither build is gated again.
    for (const commit of ["0000000aaa", "c893e3633"])
      expect(await edgeOnce(edge({ outcome: "pass" }, { commit }).deps)).toBe("no-op");
    await writeFile(marks, "0000000aaa\n");
    await expect(run()).rejects.toThrow(
      /al-runner-v3-edge-saved-refused: edge-c893e3633-c893e3633 /,
    );
    const h = await saved("edge-c893e3633", { outcome: "held" });
    expect(await edgeOnce(savedEdge(h.deps, h.folder))).toBe("held");
    await rm(join(root, "edge.last-seen"));
    await expect(edgeOnce(savedEdge(h.deps, h.folder))).rejects.toThrow(
      /al-runner-v3-edge-saved-refused: held\/edge-c893e3633 exists/,
    );
    expect(existsSync(join(root, ".gate.lock"))).toBe(false);
  });

  test("skipped with 3 other heavy jobs or under 10 GB; 2 other heavy jobs and 10 GB proceed", async () => {
    await setup();
    const a = edge({ outcome: "pass" }, { heavy: 3 });
    expect(await edgeOnce(a.deps)).toBe("skipped");
    expect(a.seen.logs.join("\n")).toMatch(/3 heavy jobs are running \(limit: 2 others\)/);
    const b = edge({ outcome: "pass" }, { free: 9 });
    expect(await edgeOnce(b.deps)).toBe("skipped");
    expect(b.seen.logs.join("\n")).toMatch(/9 GB/);
    expect(a.seen.gates.length + b.seen.gates.length).toBe(0);
    const c = edge({ outcome: "pass" }, { heavy: 2, free: 10 });
    expect(await edgeOnce(c.deps)).toBe("pass");
  });
});

// R639 I3: one lock around every gate path.
linuxOnly("R639 the gate lock (L1-L6)", () => {
  const lockPath = () => join(root, ".gate.lock");
  const holder = (pid: number) =>
    writeFile(lockPath(), JSON.stringify({ pid, startedAt: "2026-10-20T00:00:00Z", argv: [] }));
  const regate = (o: Parameters<typeof fake>[0]) => {
    const f = fake({ outcome: "pass", receiptSha: sha("alpha2"), ...o });
    f.deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
    return f;
  };

  test("L1: a live holder: skipped, exit 2, the gate never runs; the log names the lock, pid and the clear step", async () => {
    await setup();
    const pid = otherPid();
    await holder(pid);
    const { deps, seen } = regate({
      procs: { [pid]: "bun scripts/al-runner-v3-update.ts --edge" },
    });
    const out = await updateOnce(deps, { regateAt: REGATE_COMMIT });
    expect(out).toEqual(["skipped"]);
    expect(updateExitCode(true, out)).toBe(2);
    expect(seen.gates).toEqual([]);
    expect(seen.logs.join("\n")).toContain(`${lockPath()} is held by pid ${pid}`);
    expect(seen.logs.join("\n")).toContain(`rm ${lockPath()}`);
  });

  // R1243 guard (PR-506). Red: otherPid() returns a fixed 4242 (this test then reads "pass", as CI's flaky attempt did).
  test("R1243: a live other holder is skipped even when this process's own pid is 4242 (the CI collision)", async () => {
    const real = Object.getOwnPropertyDescriptor(process, "pid");
    const realPid = process.pid;
    Object.defineProperty(process, "pid", { value: 4242, configurable: true });
    try {
      await setup();
      const pid = otherPid();
      expect(pid).not.toBe(process.pid);
      await holder(pid);
      const { deps, seen } = regate({
        procs: { [pid]: "bun scripts/al-runner-v3-update.ts --edge" },
      });
      expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["skipped"]);
      expect(seen.gates).toEqual([]);
    } finally {
      if (real !== undefined) Object.defineProperty(process, "pid", real);
      else Reflect.deleteProperty(process, "pid"); // pid was inherited: drop the forced own property
    }
    expect(process.pid).toBe(realPid); // restored
  });

  // R1243 guard (PR-506). Red: write a fake holder with a literal pid again, on one line or as the formatter wraps it.
  test("R1243: no test in this file writes a fake holder or lock with a literal pid", async () => {
    const src = await readFile(join(import.meta.dir, "al-runner-v3-update.test.ts"), "utf8");
    expect(src.match(/procs:\s*\{\s*"?\d+"?\s*:/g) ?? []).toEqual([]);
    expect(src.match(/holder\(\d+\)|\bpid:\s*\d+\s*,\s*startedAt/g) ?? []).toEqual([]);
  });

  test("L2: a dead holder AND a process with its cwd under the gate worktree: skipped, the orphan named", async () => {
    await setup();
    await holder(otherPid());
    const { deps, seen } = regate({ orphans: [777] });
    expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["skipped"]);
    expect(seen.gates).toEqual([]);
    expect(seen.logs.join("\n")).toMatch(/pid\(s\) 777 still run under/);
  });

  test("L3: a dead holder, no orphan: taken over (renamed, then linked), gated, and released", async () => {
    await setup();
    await holder(otherPid());
    const { deps, seen } = regate({});
    expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(seen.gates).toEqual([REGATE_COMMIT]);
    expect(seen.logs.join("\n")).toMatch(/took over the stale gate lock/);
    const { readdir } = await import("node:fs/promises");
    expect((await readdir(root)).filter((n) => n.startsWith(".gate.lock.stale.")).length).toBe(1);
    expect(existsSync(lockPath())).toBe(false);
  });

  test("L4: an EMPTY lock file is reported and taken over; it never blocks silently", async () => {
    await setup();
    await writeFile(lockPath(), "");
    const { deps, seen } = regate({});
    expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(seen.logs.join("\n")).toMatch(/is empty or unreadable: stale/);
  });

  test("L5: a live pid running ANOTHER program (pid reuse) is stale: gated", async () => {
    await setup();
    await holder(otherPid());
    const { deps, seen } = regate({ procs: { [otherPid()]: "/usr/bin/vim notes.txt" } });
    expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(seen.gates).toEqual([REGATE_COMMIT]);
  });

  test("L7 (M2): a holder whose pid is THIS process (pid reuse after a restart) is stale: gated", async () => {
    await setup();
    await holder(process.pid);
    const { deps, seen } = regate({
      procs: { [process.pid]: "bun scripts/al-runner-v3-update.ts --regate" },
    });
    expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(seen.gates).toEqual([REGATE_COMMIT]);
  });

  test("L6: a lock that is no longer ours is left alone at release; our own is removed", async () => {
    await setup();
    const other = JSON.stringify({ pid: otherPid(), startedAt: "x", argv: [] });
    const { deps } = regate({ onGate: () => writeFile(lockPath(), other) });
    await updateOnce(deps, { regateAt: REGATE_COMMIT });
    expect(await readFile(lockPath(), "utf8")).toBe(other);
    await setup();
    await updateOnce(regate({}).deps, { regateAt: REGATE_COMMIT });
    expect(existsSync(lockPath())).toBe(false);
  });
});

// R639 `--edge-rejudge <sha>` (plan r2 §6, r3 I4/I5, M4/M5).
linuxOnly("R639 --edge-rejudge (R1-R9)", () => {
  const EDGE = "57f1e4f98";
  const TAG = `edge-${EDGE}`;
  const OLD = "de8f43e2de8f43e2de8f43e2de8f43e2de8f43e2";
  const EDGE_VERSION = `al-runner 3.0.0-alpha.4+edge.20261022 (${EDGE})`;
  const kept = (name = `${TAG}@${OLD}`) => join(root, "failed", name);

  /** `.gated` at GATED_COMMIT (with a tarball, for M5), and the kept edge build at OLD. */
  async function setupKept(o: { bytes?: string; receiptSha?: string; name?: string } = {}) {
    await setup();
    const cur = await current();
    const g = JSON.parse(await readFile(join(cur, ".gated"), "utf8"));
    await writeFile(
      join(cur, ".gated"),
      JSON.stringify({ ...g, tarballSha256: sha("alpha2-tarball") }),
    );
    const d = kept(o.name);
    await mkdir(d, { recursive: true });
    await writeFile(join(d, "al-runner"), o.bytes ?? "edge57");
    await writeFile(
      join(d, "receipt.json"),
      JSON.stringify({
        binarySha256: o.receiptSha ?? sha("edge57"),
        outcome: "gate-fail",
        lethalCommit: OLD,
      }),
    );
    await writeFile(join(root, "edge.last-seen"), "0123abc\n");
  }
  const rj = (o: Parameters<typeof fake>[0] = {}) =>
    fake({ outcome: "gate-fail", receiptSha: sha("edge57"), version: EDGE_VERSION, ...o });

  /** Every path under failed/ and held/, with its bytes. */
  async function tree(): Promise<Record<string, string>> {
    const { readdir } = await import("node:fs/promises");
    const out: Record<string, string> = {};
    for (const top of ["failed", "held"]) {
      const base = join(root, top);
      if (!existsSync(base)) continue;
      for (const e of await readdir(base, { recursive: true, withFileTypes: true }))
        if (e.isFile()) {
          const p = join(e.parentPath, e.name);
          out[p] = await readFile(p, "utf8");
        }
    }
    return out;
  }

  test("R1: skipped with 3 other heavy jobs, under 10 GB, or a live lock: exit 2 and no gate", async () => {
    for (const o of [
      { heavy: 3 },
      { free: 9 },
      { procs: { [otherPid()]: "bun al-runner-v3-update.ts" } },
    ]) {
      await setupKept();
      await writeFile(
        join(root, ".gate.lock"),
        JSON.stringify({ pid: otherPid(), startedAt: "t" }),
      );
      const { deps, seen } = rj(o);
      const out = await edgeRejudge(deps, EDGE);
      expect(out).toBe("skipped");
      expect(updateExitCode(true, [out])).toBe(2);
      expect(seen.gates).toEqual([]);
    }
  });

  test("R861: a rejudge publishes pending rows at once, and a rejudge with none publishes nothing", async () => {
    await setupKept();
    await writeFile(
      join(root, "gated-builds.jsonl"),
      `${JSON.stringify({ id: "edge-pending" })}\n`,
    );
    const pending = rj({ outcome: "pass" });
    expect(await edgeRejudge(pending.deps, EDGE)).toBe("pass");
    expect(pending.seen.published).toEqual(["edge-pending"]);
    await setupKept();
    await rm(join(root, "gated-builds.jsonl"), { force: true });
    await rm(join(root, "gated-builds.published"), { force: true });
    const none = rj();
    expect(await edgeRejudge(none.deps, EDGE)).toBe("gate-fail");
    expect(none.seen.published).toEqual([]);
  });

  test("R2 (I5): failed/<tag>@<current commit> with NO receipt refuses by name; the gate never runs", async () => {
    await setupKept();
    await mkdir(failedAt(TAG), { recursive: true });
    const { deps, seen } = rj();
    await expect(edgeRejudge(deps, EDGE)).rejects.toThrow(
      `al-runner-v3-edge-rejudge-refused: ${TAG} already judged at ${GATED_COMMIT}; --regate to a new commit first`,
    );
    expect(seen.gates).toEqual([]);
  });

  test("R2 (I5): a rejudge receipt at this commit refuses unless it was an infra-fail", async () => {
    for (const [outcome, refused] of [
      ["held", true],
      ["infra-fail", false],
    ] as const) {
      await setupKept();
      const d = join(root, "rejudge", `${TAG}@${GATED_COMMIT}`);
      await mkdir(d, { recursive: true });
      await writeFile(
        join(d, "receipt.json"),
        JSON.stringify({ lethalCommit: GATED_COMMIT, outcome }),
      );
      const p = edgeRejudge(rj().deps, EDGE);
      if (refused) await expect(p).rejects.toThrow(/already judged/);
      else expect(await p).toBe("gate-fail");
    }
  });

  test("R3: gateOne with a kept binary and an existing failed/<tag>@<commit> is gate-fail; the gate never runs", async () => {
    await setupKept();
    await mkdir(failedAt(TAG), { recursive: true });
    const { deps, seen } = rj({ outcome: "pass" });
    const g = parseGated(await readFile(join(await current(), ".gated"), "utf8"), ".gated");
    const binary = join(kept(), "al-runner");
    expect(await gateOne(deps, TAG, g, { binary, binarySha256: sha("edge57") })).toBe("gate-fail");
    expect(seen.gates).toEqual([]);
  });

  test("R4 (I4): a kept binary whose --version commit is another build is refused", async () => {
    await setupKept();
    const { deps, seen } = rj({ version: "al-runner 3.0.0-alpha.4+edge.20261021 (7739d8132)" });
    await expect(edgeRejudge(deps, EDGE)).rejects.toThrow(
      /reports commit "7739d8132", not 57f1e4f98/,
    );
    expect(seen.gates).toEqual([]);
  });

  test("R4 (I4): a folder whose tag only starts with the tag is not a kept copy of it", async () => {
    await setupKept({ name: `${TAG}0@${OLD}` });
    await expect(edgeRejudge(rj().deps, EDGE)).rejects.toThrow(/no kept binary with a receipt/);
  });

  test("R4 (M3): a folder with NO @ that is the tag plus one character is not a kept copy of it", async () => {
    await setupKept({ name: `${TAG}X` });
    await expect(edgeRejudge(rj().deps, EDGE)).rejects.toThrow(/no kept binary with a receipt/);
  });

  test("R5: custody: a binary that is not its receipt's bytes is refused", async () => {
    await setupKept({ receiptSha: sha("other") });
    const { deps, seen } = rj();
    await expect(edgeRejudge(deps, EDGE)).rejects.toThrow(/its receipt names/);
    expect(seen.gates).toEqual([]);
  });

  test("R5: custody: two kept folders with different builds are refused", async () => {
    await setupKept();
    const h = join(root, "held", TAG);
    await mkdir(h, { recursive: true });
    await writeFile(join(h, "al-runner"), "edge57-other");
    await writeFile(
      join(h, "receipt.json"),
      JSON.stringify({ binarySha256: sha("edge57-other"), outcome: "held", lethalCommit: OLD }),
    );
    await expect(edgeRejudge(rj().deps, EDGE)).rejects.toThrow(/two different kept builds/);
  });

  test("R5 (M4): gateOne refuses when the binary's sha is not the custody-checked one", async () => {
    await setupKept();
    const { deps, seen } = rj();
    const g = parseGated(await readFile(join(await current(), ".gated"), "utf8"), ".gated");
    await expect(
      gateOne(deps, TAG, g, { binary: join(kept(), "al-runner"), binarySha256: sha("x") }),
    ).rejects.toThrow(/not the custody-checked/);
    expect(seen.gates).toEqual([]);
  });

  test("R1016: a rejudge with a sidecar builder runs its repros on a staged copy WITH the sidecar; no kept file changes and no sidecar lands there", async () => {
    await setupKept();
    const before = await tree();
    const f = rj();
    const repros: string[] = [];
    const beside: boolean[] = [];
    const deps = {
      ...f.deps,
      buildSidecar: async (_c: string, out: string) => {
        await writeFile(join(out, "AlDotNetSidecar.dll"), "dll");
        return join(out, "AlDotNetSidecar.dll");
      },
      upstreamRepros: async (candidate: string) => {
        repros.push(candidate);
        // Read at call time: the work folder is gone once gateOne returns.
        beside.push(existsSync(join(dirname(candidate), "dotnet-sidecar", "AlDotNetSidecar.dll")));
        return [];
      },
    };
    expect(await edgeRejudge(deps, EDGE)).toBe("gate-fail");
    // The gate keeps the kept binary (R6); the repros run a copy outside failed/ and held/, with its sidecar.
    expect(f.seen.envs[0]?.LETHAL_ALRUNNER_V3_PATH).toBe(join(kept(), "al-runner"));
    expect(repros.length).toBe(1);
    const r = repros[0] ?? "";
    expect(r.startsWith(join(root, "failed")) || r.startsWith(join(root, "held"))).toBe(false);
    expect(beside).toEqual([true]);
    const after = await tree();
    // A gate-fail at this commit adds its own failed/<name>@<commit>/ (by design); no sidecar lands in any kept folder.
    expect(Object.keys(after).filter((p) => p.includes("dotnet-sidecar"))).toEqual([]);
    for (const [p, bytes] of Object.entries(before)) expect(after[p]).toBe(bytes);
  });

  test("R6: the KEPT binary is gated, as a candidate, never a download", async () => {
    await setupKept();
    const { deps, seen } = rj();
    expect(await edgeRejudge(deps, EDGE)).toBe("gate-fail");
    expect(seen.downloads).toBe(0);
    expect(seen.extracts).toBe(0);
    expect(seen.envs[0]?.LETHAL_ALRUNNER_V3_PATH).toBe(join(kept(), "al-runner"));
    expect(seen.envs[0]?.LETHAL_ALRUNNER_V3_CANDIDATE).toBe("1");
    expect(seen.gates).toEqual([GATED_COMMIT]);
  });

  test("R7: for each outcome, nothing that existed under failed/ or held/ changes its bytes or goes away", async () => {
    for (const outcome of ["pass", "held", "gate-fail", "infra-fail"] as const) {
      for (const heldBefore of [false, true]) {
        await setupKept();
        if (heldBefore) {
          // A real earlier held copy (the same bytes, with its receipt), so a rewrite would show.
          const h = join(root, "held", TAG);
          await mkdir(h, { recursive: true });
          await writeFile(join(h, "note.txt"), "an earlier held");
          await writeFile(join(h, "al-runner"), "edge57");
          await writeFile(
            join(h, "receipt.json"),
            JSON.stringify({ binarySha256: sha("edge57"), outcome: "held", lethalCommit: OLD }),
          );
        }
        const before = await tree();
        expect(await edgeRejudge(rj({ outcome }).deps, EDGE)).toBe(outcome);
        const after = await tree();
        for (const [p, bytes] of Object.entries(before)) expect(after[p]).toBe(bytes);
        expect(existsSync(failedAt(TAG))).toBe(outcome === "gate-fail");
      }
    }
  });

  test("R8 (M5): a rejudge pass writes .gated with rejudgedFrom and NO inherited tarballSha256", async () => {
    await setupKept();
    expect(await edgeRejudge(rj({ outcome: "pass" }).deps, EDGE)).toBe("pass");
    const g = JSON.parse(await readFile(join(await current(), ".gated"), "utf8"));
    expect(g.rejudgedFrom).toBe(kept());
    expect("tarballSha256" in g).toBe(false);
    expect(g).toMatchObject({ version: EDGE_VERSION, lethalCommit: GATED_COMMIT });
  });

  test("R9: rejudge/<tag>@<commit>/ keeps the receipt and gate.log, edge.last-seen is untouched, the line says same or different", async () => {
    await setupKept();
    const a = rj({ gateLog: "C: refusal-row-shape = unlike-bc" });
    expect(await edgeRejudge(a.deps, EDGE)).toBe("gate-fail");
    const d = join(root, "rejudge", `${TAG}@${GATED_COMMIT}`);
    expect(existsSync(join(d, "receipt.json"))).toBe(true);
    expect(await readFile(join(d, "gate.log"), "utf8")).toContain("unlike-bc");
    expect(await readFile(join(root, "edge.last-seen"), "utf8")).toBe("0123abc\n");
    expect(a.seen.logs.join("\n")).toContain(
      `edge-rejudge ${TAG} (${sha("edge57")}) at ${GATED_COMMIT}: gate-fail; before: gate-fail@${OLD}; same`,
    );
    await setupKept();
    const b = rj({ outcome: "held" });
    await edgeRejudge(b.deps, EDGE);
    expect(b.seen.logs.join("\n")).toMatch(/: held; before: gate-fail@de8f43e2\w+; different/);
  });

  test("the argument must be a 7-40 character sha", async () => {
    await setupKept();
    for (const bad of ["57f1e4", "edge", "57F1E4F98"])
      await expect(edgeRejudge(rj().deps, bad)).rejects.toThrow(
        /al-runner-v3-edge-rejudge-refused/,
      );
  });

  test("R777: a stale .gated is re-gated at the script's commit first; on a failing re-gate the kept build is still judged there", async () => {
    const stale = { [GATED_COMMIT]: V3_GATE_LEGS.filter((l) => l !== "O1") };
    await setupKept();
    const a = rj({ legsByCommit: stale, realSha: true, seq: ["pass", "gate-fail"] });
    expect(await edgeRejudge(a.deps, EDGE)).toBe("gate-fail");
    expect(a.seen.gates).toEqual([FIXED_COMMIT, FIXED_COMMIT]);
    await setupKept();
    const before = await tree();
    const b = rj({ legsByCommit: stale, realSha: true, seq: ["gate-fail", "gate-fail"] });
    expect(await edgeRejudge(b.deps, EDGE)).toBe("gate-fail");
    expect(b.seen.gates).toEqual([FIXED_COMMIT, FIXED_COMMIT]);
    expect(b.seen.envs[1]?.LETHAL_ALRUNNER_V3_PATH).toBe(join(kept(), "al-runner"));
    const after = await tree();
    for (const [p, bytes] of Object.entries(before)) expect(after[p]).toBe(bytes);
    expect(JSON.parse(await readFile(join(await current(), ".gated"), "utf8")).lethalCommit).toBe(
      GATED_COMMIT,
    );
  });

  test("R777: a rejudge the cheap checks refuse spends no re-gate", async () => {
    await setup();
    const { deps, seen } = rj({ legsByCommit: { [GATED_COMMIT]: ["C"] } });
    await expect(edgeRejudge(deps, EDGE)).rejects.toThrow(/no kept binary/);
    expect(seen.gates).toEqual([]);
  });
});

// R777: a candidate is never judged on fewer legs than this script's V3_GATE_LEGS.
linuxOnly("R777: .gated's commit predates a leg", () => {
  const STALE = { [GATED_COMMIT]: V3_GATE_LEGS.filter((l) => l !== "O1" && l !== "N1S") };
  const gatedCommit = async () =>
    JSON.parse(await readFile(join(await current(), ".gated"), "utf8")).lethalCommit;

  test("alpha: current is re-gated at the script's commit, then the candidate is judged there", async () => {
    await setup();
    const { deps, seen } = fake({
      legsByCommit: STALE,
      realSha: true,
      outcome: "pass",
      tags: ["v3.0.0-alpha.4"],
    });
    expect(await updateOnce(deps)).toEqual(["pass"]);
    expect(seen.gates).toEqual([FIXED_COMMIT, FIXED_COMMIT]);
    expect(seen.envs[0]?.LETHAL_ALRUNNER_V3_CANDIDATE).toBeUndefined();
    expect(seen.envs[1]?.LETHAL_ALRUNNER_V3_CANDIDATE).toBe("1");
    await releaseOnlyInstalled("3.0.0-alpha.4-c893e3633");
    expect(await gatedCommit()).toBe(FIXED_COMMIT);
    expect(existsSync(join(root, "regate", `${FIXED_COMMIT}.receipt.json`))).toBe(true);
    expect(seen.logs.join("\n")).toContain(
      `alpha: stale-gated: .gated's lethalCommit ${GATED_COMMIT} predates leg(s) N1S,O1 of V3_GATE_LEGS; re-gating current at ${FIXED_COMMIT} first`,
    );
  });

  // R1258 (PR-518), PR-516's case. Red: drop the gateInputsMovedSince line from missingLegsOf.
  test("R1258 alpha: a keep-apps change since .gated re-gates current at the script's commit, the file named", async () => {
    await setup();
    const { deps, seen } = fake({
      inputsMovedAt: { [GATED_COMMIT]: ["scripts/pr363-legc-keep-apps.ts"] },
      realSha: true,
      outcome: "pass",
      tags: ["v3.0.0-alpha.4"],
    });
    expect(await updateOnce(deps)).toEqual(["pass"]);
    expect(seen.gates).toEqual([FIXED_COMMIT, FIXED_COMMIT]);
    expect(seen.envs[0]?.LETHAL_ALRUNNER_V3_CANDIDATE).toBeUndefined();
    expect(await gatedCommit()).toBe(FIXED_COMMIT);
    expect(seen.logs.join("\n")).toContain(
      `alpha: stale-gated: .gated's lethalCommit ${GATED_COMMIT} predates a change to the gate's own input(s) scripts/pr363-legc-keep-apps.ts; re-gating current at ${FIXED_COMMIT} first`,
    );
  });

  test("alpha: a failing re-gate leaves current; the candidate is still judged at the script's commit", async () => {
    await setup();
    const a = fake({ legsByCommit: STALE, realSha: true, seq: ["gate-fail", "gate-fail"] });
    expect(await updateOnce(a.deps)).toEqual(["gate-fail"]);
    expect(a.seen.gates).toEqual([FIXED_COMMIT, FIXED_COMMIT]);
    expect(await current()).toBe(join(root, "3.0.0-alpha.2-91253f2d6"));
    expect(await gatedCommit()).toBe(GATED_COMMIT);
    expect(existsSync(join(failedAt("v3.0.0-alpha.3", FIXED_COMMIT), "al-runner"))).toBe(true);
    expect(a.seen.logs.join("\n")).toContain(
      `the re-gate of current at ${FIXED_COMMIT} gave gate-fail: current stays at ${GATED_COMMIT}; the candidate is judged at ${FIXED_COMMIT}`,
    );
    await setup();
    const b = fake({ legsByCommit: STALE, realSha: true, seq: ["gate-fail", "pass"] });
    expect(await updateOnce(b.deps)).toEqual(["pass"]);
    await releaseOnlyInstalled(ALPHA3_DIR);
    expect(await gatedCommit()).toBe(GATED_COMMIT);
  });

  test("the script's commit cannot serve (lacks the legs, off origin/master, or not newer): nothing is gated", async () => {
    const cases: [Parameters<typeof fake>[0], string][] = [
      [{ legsByCommit: { ...STALE, [FIXED_COMMIT]: STALE[GATED_COMMIT] ?? [] } }, "lacks them too"],
      [{ legsByCommit: STALE, ancestor: () => false }, "is not on origin/master"],
      [{ legsByCommit: STALE, ancestor: () => true }, "is not newer than .gated's"],
    ];
    for (const [o, why] of cases) {
      await setup();
      const { deps, seen } = fake({ ...o, outcome: "pass" });
      expect(await updateOnce(deps)).toEqual(["skipped"]);
      expect(seen.gates).toEqual([]);
      expect(seen.logs.join("\n")).toContain(`this script's commit ${FIXED_COMMIT} ${why}`);
    }
  });

  test("not stale: a receipt missing a leg the gated commit itself has is still infra-fail, with no re-gate", async () => {
    await setup();
    const legs = Object.fromEntries(V3_GATE_LEGS.filter((l) => l !== "T").map((l) => [l, "pass"]));
    const { deps, seen } = fake({ outcome: "pass", legs, tags: ["v3.0.0-alpha.3"] });
    expect(await updateOnce(deps)).toEqual(["infra-fail"]);
    expect(seen.gates).toEqual([GATED_COMMIT]);
    expect(seen.logs.join("\n")).not.toContain("stale-gated");
  });

  test("edge: re-gated first, then gated; when the script's commit cannot serve, skipped and edge.last-seen left alone", async () => {
    const edgeDeps = (o: Parameters<typeof fake>[0]) => {
      const f = fake(o);
      return { ...f, deps: { ...f.deps, edgeCommit: async () => "c893e3633" } };
    };
    await setup();
    const a = edgeDeps({ legsByCommit: STALE, realSha: true, outcome: "pass" });
    expect(await edgeOnce(a.deps)).toBe("pass");
    expect(a.seen.gates).toEqual([FIXED_COMMIT, FIXED_COMMIT]);
    await setup();
    const b = edgeDeps({ legsByCommit: STALE, ancestor: () => false, outcome: "pass" });
    expect(await edgeOnce(b.deps)).toBe("skipped");
    expect(b.seen.gates).toEqual([]);
    expect(existsSync(join(root, "edge.last-seen"))).toBe(false);
  });
});

describe("R777: parseGateLegs", () => {
  test("reads the real gate module's V3_GATE_LEGS; a module without it throws", async () => {
    const src = await readFile(
      join(import.meta.dir, "../packages/runner/itest/al-runner-v3-gate.ts"),
      "utf8",
    );
    expect(parseGateLegs(src)).toEqual([...V3_GATE_LEGS]);
    expect(
      parseGateLegs('export const V3_GATE_LEGS = [\n  "C", // a [note] "K"\n  "T",\n] as const;'),
    ).toEqual(["C", "T"]);
    expect(() => parseGateLegs("export const OTHER = [];")).toThrow(/V3_GATE_LEGS/);
  });

  test("the real git reads: HEAD's legs are V3_GATE_LEGS, HEAD is a full sha and its own ancestor", async () => {
    const d = realDeps(join(tmpdir(), "lethal-r777-unused"));
    const head = await d.selfCommit();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(await d.legsAt(head)).toEqual([...V3_GATE_LEGS]);
    expect(await d.isAncestor(head, head)).toBe(true);
  });
});

// R813/R814: edge moves `current`; a release only joins the manifest; a mechanical pin.
linuxOnly("R814: the two tracks", () => {
  const ROOT_PIN = "alpha.12-d4bc8d3a5";
  const REL = "v3.0.0-alpha.3";
  const TAGS = ["edge", REL, "v3.0.0-alpha.2"];
  /** `current` as a mechanical build: its `.gated` names the hand pin. */
  async function setupPinned(): Promise<void> {
    await setup();
    const f = join(await current(), ".gated");
    const g = JSON.parse(await readFile(f, "utf8"));
    await writeFile(f, JSON.stringify({ ...g, readingsFrom: ROOT_PIN }));
  }
  const gatedOf = async (dir: string) =>
    JSON.parse(await readFile(join(root, dir, ".gated"), "utf8"));
  const ledger = async () =>
    existsSync(join(root, "gated-builds.jsonl"))
      ? (await readFile(join(root, "gated-builds.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
      : [];
  const pinnedPass = { outcome: "pass", pinApplied: ROOT_PIN } as const;

  // R1484 (PR-935): a known upstream pair. The edge build is c893e3633 (edgeOf).
  const PRESENT = "a1".repeat(20);
  const FIX = "b2".repeat(20);
  const pairOf = (o: { fixedBy?: string | null; acks?: readonly string[] } = {}): KnownPair => ({
    id: "10882",
    present: PRESENT,
    fixedBy: o.fixedBy ?? null,
    issue: "https://example.invalid/10882",
    caveat: "c",
    acks: (o.acks ?? []).map((build) => ({ build, check: "k", date: "d", ruledBy: "r" })),
  });
  /** `commitOrder` with only the listed pair commits in the build; every other compare reads ahead. */
  const inBuild =
    (has: readonly string[]) =>
    (base: string): CommitOrder =>
      base === PRESENT || base === FIX ? (has.includes(base) ? "ahead" : "behind") : "ahead";
  const HOLD_LINE =
    "known pair 10882: not acknowledged for c893e3633: current not moved, no row; a person decides (R1484)";

  // Red: drop the hold in gateOne (T1), or match an ack for any build (T3).
  test("R1484 T1/T3: exposed, and no ack for THIS build: held in held/edge, current unchanged, no row", async () => {
    for (const acks of [[], ["deadbee00"]]) {
      await setupPinned();
      const before = await current();
      const { deps, seen } = edgeOf({
        ...pinnedPass,
        tags: ["edge"],
        knownPairs: [pairOf({ acks })],
        orderOf: inBuild([PRESENT]),
      });
      expect(await edgeOnce(deps)).toBe("held");
      expect(await current()).toBe(before);
      expect(await ledger()).toEqual([]);
      expect(existsSync(join(root, "held", "edge-c893e3633", "al-runner"))).toBe(true);
      expect(seen.logs.join("\n")).toContain(HOLD_LINE);
    }
  });

  // Red: drop the fact from `withPairFacts` (the pass path).
  test("R1484 T2: exposed with an ack for this build: current moves; .gated and the row carry the fact", async () => {
    await setupPinned();
    const { deps } = edgeOf({
      ...pinnedPass,
      tags: ["edge"],
      knownPairs: [pairOf({ acks: ["c893e3633"] })],
      orderOf: inBuild([PRESENT]),
    });
    expect(await edgeOnce(deps)).toBe("pass");
    expect(await current()).toBe(join(root, EDGE_DIR));
    expect((await gatedOf(EDGE_DIR)).warnFacts?.["known-pair:10882"]).toBe("acknowledged");
    const [row] = await ledger();
    expect(row.warnFacts?.["known-pair:10882"]).toBe("acknowledged");
  });

  // Red: drop the `fixedBy` skip (T4) or the `present` check (T5) in knownPairState.
  test("R1484 T4/T5: not exposed when the fix is in the build, or `present` is not: moves, and no fact", async () => {
    for (const [pair, has] of [
      [pairOf({ fixedBy: FIX }), [PRESENT, FIX]],
      [pairOf(), []],
    ] as const) {
      await setupPinned();
      const { deps } = edgeOf({
        ...pinnedPass,
        tags: ["edge"],
        knownPairs: [pair],
        orderOf: inBuild(has),
      });
      expect(await edgeOnce(deps)).toBe("pass");
      expect(await current()).toBe(join(root, EDGE_DIR));
      expect((await gatedOf(EDGE_DIR)).warnFacts?.["known-pair:10882"]).toBeUndefined();
    }
  });

  test("R1484 T6: a compare error while reading the pairs is infra-fail; current stays", async () => {
    await setupPinned();
    const before = await current();
    const { deps } = edgeOf({
      ...pinnedPass,
      tags: ["edge"],
      knownPairs: [pairOf()],
      orderOf: (base) => {
        if (base === PRESENT) throw new Error("compare down");
        return "ahead";
      },
    });
    expect(await edgeOnce(deps)).toBe("infra-fail");
    expect(await current()).toBe(before);
  });

  // MUST 2. Red: let a plain daily promote a held build, or skip the ack on the rejudge path.
  test("R1484 T9: held, then the ack, then --edge-rejudge: current moves with the fact; no daily promotes it before", async () => {
    await setupPinned();
    const before = await current();
    const held = edgeOf({
      ...pinnedPass,
      tags: ["edge"],
      knownPairs: [pairOf()],
      orderOf: inBuild([PRESENT]),
    });
    expect(await edgeOnce(held.deps)).toBe("held");
    expect(await edgeOnce(held.deps)).not.toBe("pass");
    expect(await current()).toBe(before);
    // The ack lands as a new master commit; the daily's regate of `current` moves its .gated there (R639: a rejudge
    // never re-judges at the commit that judged it).
    const gf = join(before, ".gated");
    await writeFile(
      gf,
      JSON.stringify({ ...JSON.parse(await readFile(gf, "utf8")), lethalCommit: REGATE_COMMIT }),
    );
    const acked = edgeOf({
      ...pinnedPass,
      tags: ["edge"],
      knownPairs: [pairOf({ acks: ["c893e3633"] })],
      orderOf: inBuild([PRESENT]),
    });
    expect(await edgeRejudge(acked.deps, "c893e3633")).toBe("pass");
    expect(await current()).toBe(join(root, EDGE_DIR));
    expect((await gatedOf(EDGE_DIR)).warnFacts?.["known-pair:10882"]).toBe("acknowledged");
  });

  // Rule 8. Red: return held on a regate too, or drop the fact on that path.
  test("R1484 T10: a --regate of an exposed, unacked current writes `unacknowledged` into its .gated and says so", async () => {
    await setupPinned();
    const cur = await current();
    const { deps, seen } = fake({
      ...pinnedPass,
      receiptSha: sha("alpha2"),
      knownPairs: [pairOf()],
      orderOf: inBuild([PRESENT]),
    });
    deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
    expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(await current()).toBe(cur);
    const g = JSON.parse(await readFile(join(cur, ".gated"), "utf8"));
    expect(g.warnFacts?.["known-pair:10882"]).toBe("unacknowledged");
    expect(seen.logs.join("\n")).toContain(
      "91253f2d6 is exposed and not acknowledged: written into current's .gated as unacknowledged",
    );
  });

  test("daily: edge first and it moves current; the release then passes and does NOT move it", async () => {
    await setupPinned();
    const { deps, seen } = edgeOf({ ...pinnedPass, tags: TAGS });
    expect(await dailyOnce(deps)).toEqual({ edge: "pass", releases: ["pass"] });
    expect(seen.tagsGated).toEqual(["edge-c893e3633", REL]);
    expect(await current()).toBe(join(root, EDGE_DIR));
    expect((await ledger()).map((r) => r.track)).toEqual(["edge", "release"]);
    expect(seen.published).toEqual(["edge-c893e3633", "alpha.3-c893e3633"]);
  });

  test("PR-117: a qualifying receipt writes batchFacts into the ledger row too; a non-qualifying one writes none", async () => {
    const ALL = Object.fromEntries(V3_CAPABILITY_FACTS.map((n) => [n, "matches"]));
    await setupPinned();
    const yes = fake({
      ...pinnedPass,
      batchFacts: ALL,
      dbmBatched: true,
      legs: { ...legsFor("pass"), DBM: "pass" },
    });
    expect(await updateOnce(yes.deps)).toEqual(["pass"]);
    const [r] = await ledger();
    expect(r.batchFacts).toEqual(ALL);
    await rm(join(root, "gated-builds.jsonl"), { force: true });
    await setupPinned();
    const no = fake({
      ...pinnedPass,
      batchFacts: ALL,
      dbmBatched: false,
      legs: { ...legsFor("pass"), DBM: "pass" },
    });
    expect(await updateOnce(no.deps)).toEqual(["pass"]);
    const [r2] = await ledger();
    expect("batchFacts" in r2).toBe(false);
  });

  test("daily: a release gate-fail or held leaves current and the manifest alone", async () => {
    for (const bad of ["gate-fail", "held"] as const) {
      await setupPinned();
      const { deps, seen } = edgeOf({
        pinApplied: ROOT_PIN,
        tags: TAGS,
        byTag: { "edge-c893e3633": "pass", [REL]: bad },
      });
      expect(await dailyOnce(deps)).toEqual({ edge: "pass", releases: [bad] });
      expect(await current()).toBe(join(root, EDGE_DIR));
      expect((await ledger()).map((r) => r.id)).toEqual(["edge-c893e3633"]);
      expect(seen.published).toEqual(["edge-c893e3633"]);
    }
  });

  test("a release never moves current, even with no edge run at all", async () => {
    await setupPinned();
    const { deps } = fake({ ...pinnedPass, tags: TAGS });
    expect(await updateOnce(deps)).toEqual(["pass"]);
    await releaseOnlyInstalled(ALPHA3_DIR);
    const [r] = await ledger();
    expect(r).toMatchObject({ track: "release", tag: REL, id: "alpha.3-c893e3633" });
  });

  describe("PR-584: a gate run the suspend log shows suspended, or cannot vouch for, is VOID", () => {
    const SUSPENDED: SleepVerdict = {
      verdict: "suspended",
      overlaps: [
        {
          suspended: "2026-12-02T07:03:00Z",
          resumed: "2026-12-02T07:40:00Z",
          seconds: 2220,
          kind: "suspend",
        },
      ],
    };
    // Every infra count under <root>/infra, whatever the build's name: a VOID run must leave each at 0 or absent.
    const bumpedCounts = async (): Promise<string[]> => {
      const dir = join(root, "infra");
      if (!existsSync(dir)) return [];
      const out: string[] = [];
      for (const f of (await readdir(dir)).filter((n) => n.endsWith(".count")))
        if (Number(await readFile(join(dir, f), "utf8")) !== 0) out.push(f);
      return out;
    };

    test("a PASS across a logged suspend is not scored: no install, no ledger row, no infra count, edge retried", async () => {
      await setupPinned();
      const { deps, seen } = edgeOf({ ...pinnedPass, tags: TAGS, sleep: SUSPENDED });
      expect(await edgeOnce(deps)).toBe("infra-fail");
      expect(await current()).toBe(join(root, ALPHA2_DIR));
      expect(await ledger()).toEqual([]);
      expect(seen.published).toEqual([]);
      expect(seen.logs.some((l) => l.includes("suspend log: SUSPENDED during this run"))).toBe(
        true,
      );
      expect(
        seen.logs.some(
          (l) =>
            l.includes("VOID (the receipt said pass") &&
            l.includes("the gate run overlapped a server1 suspend, so it is not scored"),
        ),
      ).toBe(true);
      // Review M8: no bare outcome line: a grep for "at <commit>: pass" never finds a voided pass.
      expect(seen.logs.some((l) => / at \S+: pass: /.test(l))).toBe(false);
      expect(await bumpedCounts()).toEqual([]);
      // The edge commit is not recorded as seen, so the next run gates it again.
      expect(existsSync(join(root, "edge.last-seen"))).toBe(false);
    });

    test("a gate-fail with an unknown log is VOID too: no failed/ copy, no infra count", async () => {
      await setupPinned();
      const { deps, seen } = fake({
        outcome: "gate-fail",
        tags: TAGS,
        sleep: { verdict: "unknown", why: "a 900 s gap with no suspend line" },
      });
      expect(await updateOnce(deps)).toEqual(["infra-fail"]);
      expect(existsSync(failedAt(REL))).toBe(false);
      expect(await bumpedCounts()).toEqual([]);
      expect(
        seen.logs.some(
          (l) =>
            l.includes("VOID (the receipt said gate-fail") &&
            l.includes("is not covered by the suspend log, so it is not scored"),
        ),
      ).toBe(true);
    });

    test("review S2: three VOIDs in a row for one build log a line for the orchestrator; a scored run resets it", async () => {
      await setupPinned();
      const unknown: SleepVerdict = { verdict: "unknown", why: "no line since 07:00Z" };
      for (let i = 1; i <= 3; i++) {
        const { deps, seen } = fake({ ...pinnedPass, tags: TAGS, sleep: unknown });
        expect(await updateOnce(deps)).toEqual(["infra-fail"]);
        const escalated = seen.logs.some((l) =>
          l.includes("VOID gate runs in a row (the suspend log)"),
        );
        expect(escalated, `run ${i}`).toBe(i >= 3);
      }
      expect(await readFile(join(root, "void", `${REL}.count`), "utf8")).toBe("3");
      // A run the log vouches for resets the count.
      const { deps } = fake({ ...pinnedPass, tags: TAGS, sleep: { verdict: "clean" } });
      expect(await updateOnce(deps)).toEqual(["pass"]);
      expect(await readFile(join(root, "void", `${REL}.count`), "utf8")).toBe("0");
    });

    test("a malformed log cannot vouch either: VOID, and the log line says why", async () => {
      await setupPinned();
      const { deps, seen } = fake({ ...pinnedPass, tags: TAGS, sleep: "throw" });
      expect(await updateOnce(deps)).toEqual(["infra-fail"]);
      expect(
        seen.logs.some((l) => l.includes("the log is unreadable") && l.includes("unknown shape")),
      ).toBe(true);
    });

    test("a clean log changes nothing: the pass is scored as before", async () => {
      await setupPinned();
      const { deps, seen } = fake({ ...pinnedPass, tags: TAGS, sleep: { verdict: "clean" } });
      expect(await updateOnce(deps)).toEqual(["pass"]);
      await releaseOnlyInstalled(ALPHA3_DIR);
      expect(seen.logs.some((l) => l.includes("suspend log: clean"))).toBe(true);
    });
  });

  test("order: ahead and identical move current; behind and diverged do not gate at all", async () => {
    for (const order of ["ahead", "identical"] as const) {
      await setupPinned();
      expect(await edgeOnce(edgeOf({ ...pinnedPass, order }).deps)).toBe("pass");
      expect(await current()).toBe(join(root, EDGE_DIR));
    }
    for (const order of ["behind", "diverged"] as const) {
      await setupPinned();
      const { deps, seen } = edgeOf({ ...pinnedPass, order });
      expect(await edgeOnce(deps)).toBe("skipped");
      expect(seen.gates).toEqual([]);
      expect(await current()).toBe(join(root, ALPHA2_DIR));
      expect(existsSync(join(root, "edge.last-seen"))).toBe(false);
      expect(seen.logs.join("\n")).toContain("current never moves backwards");
    }
  });

  test("order: a compare that fails is infra-fail, never ahead", async () => {
    await setupPinned();
    const { deps, seen } = edgeOf({ ...pinnedPass, orderThrows: true });
    expect(await edgeOnce(deps)).toBe("infra-fail");
    expect(seen.gates).toEqual([]);
    expect(await current()).toBe(join(root, ALPHA2_DIR));
  });

  test("a release is never order-checked: it cannot move current", async () => {
    await setupPinned();
    const { deps } = fake({ ...pinnedPass, order: "behind", tags: TAGS });
    expect(await updateOnce(deps)).toEqual(["pass"]);
  });

  test("the pin: a candidate is judged by current's root, with K; no pin, no env", async () => {
    await setupPinned();
    const a = edgeOf(pinnedPass);
    await edgeOnce(a.deps);
    expect(a.seen.envs[0]?.LETHAL_V3_PIN_FROM).toBe(ROOT_PIN);
    expect(a.seen.envs[0]?.LETHAL_ITEST_V3_K_ON_CANDIDATE).toBe("1");
    await setup();
    const b = edgeOf({ outcome: "pass" });
    await edgeOnce(b.deps);
    expect(b.seen.envs[0]?.LETHAL_V3_PIN_FROM).toBeUndefined();
  });

  test("the pin: --regate sets neither env, and carries a mechanical build's readingsFrom", async () => {
    await setupPinned();
    const { deps, seen } = fake({ outcome: "pass", receiptSha: sha("alpha2") });
    expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(seen.envs[0]?.LETHAL_V3_PIN_FROM).toBeUndefined();
    expect(seen.envs[0]?.LETHAL_ITEST_V3_K_ON_CANDIDATE).toBeUndefined();
    expect((await gatedOf(ALPHA2_DIR)).readingsFrom).toBe(ROOT_PIN);
  });

  test("a pass writes readingsFrom and a ledger row with the hand pin's digest; a held row writes neither", async () => {
    await setupPinned();
    await edgeOnce(edgeOf(pinnedPass).deps);
    expect((await gatedOf(EDGE_DIR)).readingsFrom).toBe(ROOT_PIN);
    const hand = V3_BUILD_PINS.find((p) => p.id === ROOT_PIN);
    const [r] = await ledger();
    expect(r.readingsFrom).toBe(ROOT_PIN);
    expect(hand !== undefined && r.readingsDigest === v3ReadingsDigest(hand)).toBe(true);
    await setupPinned();
    await edgeOnce(edgeOf({ outcome: "held", pinApplied: ROOT_PIN }).deps);
    expect(await ledger()).toEqual([]);
    expect(await current()).toBe(join(root, ALPHA2_DIR));
  });

  test("R1150 (PR-238): a pass that applied a pin this checkout does not know is infra-fail: no .gated, no ledger row, current stays", async () => {
    await setupPinned();
    const { deps, seen } = edgeOf({ outcome: "pass", pinApplied: "edge-0000gone0" });
    expect(await edgeOnce(deps)).toBe("infra-fail");
    expect(await ledger()).toEqual([]);
    expect(await current()).toBe(join(root, ALPHA2_DIR));
    expect(existsSync(join(root, EDGE_DIR, ".gated"))).toBe(false);
    expect(seen.logs.join("\n")).toMatch(
      /the gate applied pin edge-0000gone0, which this checkout does not have/,
    );
  });

  test("R1150 (PR-238): a HELD gate that applied an unknown pin stays held (only a pass is stopped)", async () => {
    await setupPinned();
    expect(await edgeOnce(edgeOf({ outcome: "held", pinApplied: "edge-0000gone0" }).deps)).toBe(
      "held",
    );
    expect(await current()).toBe(join(root, ALPHA2_DIR));
  });

  test("R886: a pass builds the sidecar beside the binary and records its file and sha in .gated and the row", async () => {
    await setupPinned();
    const f = edgeOf(pinnedPass);
    const asked: string[] = [];
    // R1016: the repros run a binary with its sidecar beside it, built once, before the gate; the gate runs the original
    // binary with none (its frozen figures were measured without one).
    const beside = (p: string) =>
      existsSync(join(dirname(p), "dotnet-sidecar", "AlDotNetSidecar.dll"));
    const atGate: boolean[] = [];
    const repros: boolean[] = [];
    const deps = {
      ...f.deps,
      buildSidecar: async (commit: string, out: string) => {
        asked.push(commit);
        await writeFile(join(out, "AlDotNetSidecar.dll"), "dll");
        return join(out, "AlDotNetSidecar.dll");
      },
      runGate: async (
        c: string,
        env: Readonly<Record<string, string>>,
        log: (l: string) => Promise<void>,
      ) => {
        atGate.push(beside(env.LETHAL_ALRUNNER_V3_PATH ?? ""));
        return f.deps.runGate(c, env, log);
      },
      upstreamRepros: async (candidate: string) => {
        repros.push(beside(candidate));
        return [];
      },
    };
    expect(await edgeOnce(deps)).toBe("pass");
    expect(asked).toEqual(["c893e3633"]);
    expect(atGate).toEqual([false]);
    expect(repros).toEqual([true]);
    const want = { file: "dotnet-sidecar/AlDotNetSidecar.dll", sha256: sha("dll") };
    expect((await gatedOf(EDGE_DIR)).dotnetSidecar).toEqual(want);
    const [r] = await ledger();
    expect(r.dotnetSidecarSha256).toBe(want.sha256);
    expect(existsSync(join(root, EDGE_DIR, want.file))).toBe(true);
  });

  test("R886: a sidecar that fails to build still gates: current moves, the note is in .gated and the row", async () => {
    await setupPinned();
    const f = edgeOf(pinnedPass);
    let tries = 0;
    const repros: boolean[] = [];
    const deps = {
      ...f.deps,
      buildSidecar: async (_c: string, out: string) => {
        tries++;
        // A half-built folder must not stay where al-runner would find it.
        await writeFile(join(out, "partial.dll"), "half");
        throw new Error("dotnet publish: exit 1");
      },
      upstreamRepros: async (candidate: string) => {
        repros.push(existsSync(join(dirname(candidate), "dotnet-sidecar")));
        return [];
      },
    };
    expect(await edgeOnce(deps)).toBe("pass");
    expect(await current()).toBe(join(root, EDGE_DIR));
    const g = await gatedOf(EDGE_DIR);
    expect(g.dotnetSidecar).toBeUndefined();
    expect(g.dotnetSidecarNote).toContain("dotnet publish: exit 1");
    const [r] = await ledger();
    expect(r.dotnetSidecarNote).toContain("dotnet publish: exit 1");
    expect(r.dotnetSidecarSha256).toBeUndefined();
    expect(f.seen.logs.join("\n")).toContain("the build still gates");
    // R1016: the build was tried once, the gate still ran, and the repros saw no sidecar folder (the half-built one is gone).
    expect(tries).toBe(1);
    expect(f.seen.gates.length).toBe(1);
    expect(repros).toEqual([false]);
    expect(existsSync(join(root, EDGE_DIR, "dotnet-sidecar"))).toBe(false);
  });

  // PR-676 (R1327 step 1): leg SC. Red: drop the legSidecar call in gateOne (nothing is recorded), or run it on the
  // sidecar-free gate binary (`ran` sees no sidecar beside it).
  const POLICY_SHA = "21bf09015b108bbdcf6dba89b1a365a56ad7b32d";
  const sidecarBuilt = async (_c: string, out: string) => {
    await writeFile(join(out, "AlDotNetSidecar.dll"), "dll");
    return join(out, "AlDotNetSidecar.dll");
  };
  test("PR-676: a candidate's pass runs leg SC on its staged copy WITH its sidecar and records it in .gated and the row", async () => {
    await setupPinned();
    const f = edgeOf(pinnedPass);
    const ran: boolean[] = [];
    const deps = {
      ...f.deps,
      buildSidecar: sidecarBuilt,
      sidecarFact: async (binary: string) => {
        ran.push(existsSync(join(dirname(binary), "dotnet-sidecar", "AlDotNetSidecar.dll")));
        return { verdict: "matches", measured: "policy.txt blob abc", policyBlobSha: POLICY_SHA };
      },
    };
    expect(await edgeOnce(deps)).toBe("pass");
    expect(ran).toEqual([true]);
    const g = await gatedOf(EDGE_DIR);
    expect(g.sidecarFacts).toEqual({ "entry-no-cross-sidecar-static": "matches" });
    expect(g.sidecarPolicySha).toBe(POLICY_SHA);
    const [r] = await ledger();
    expect(r.sidecarFacts).toEqual({ "entry-no-cross-sidecar-static": "matches" });
    expect(r.sidecarPolicySha).toBe(POLICY_SHA);
    expect(f.seen.logs.join("\n")).toContain(
      "leg SC entry-no-cross-sidecar-static matches: policy.txt blob abc",
    );
  });

  // Red: let a missing sidecar fall through to sidecarFact on the plain binary (it would read the sidecar-less build).
  test("PR-676: no sidecar staged: leg SC records unmeasurable without running", async () => {
    await setupPinned();
    const f = edgeOf(pinnedPass);
    let calls = 0;
    const deps = {
      ...f.deps,
      buildSidecar: async () => {
        throw new Error("dotnet publish: exit 1");
      },
      sidecarFact: async () => {
        calls++;
        return { verdict: "matches", measured: "" };
      },
    };
    expect(await edgeOnce(deps)).toBe("pass");
    expect(calls).toBe(0);
    expect((await gatedOf(EDGE_DIR)).sidecarFacts).toEqual({
      "entry-no-cross-sidecar-static": "unmeasurable",
    });
    expect(f.seen.logs.join("\n")).toContain("leg SC unmeasurable: no .NET sidecar");
  });

  // Red: let the throw escape legSidecar (the pass becomes an error), or record the answer as given.
  test("PR-676: a leg SC that throws or answers no verdict records unmeasurable; the pass stands", async () => {
    for (const sidecarFact of [
      async () => {
        throw new Error("bun: exit 1");
      },
      async () => ({ verdict: "maybe", measured: "" }),
    ]) {
      await rm(root, { recursive: true, force: true });
      await setupPinned();
      const f = edgeOf(pinnedPass);
      expect(await edgeOnce({ ...f.deps, buildSidecar: sidecarBuilt, sidecarFact })).toBe("pass");
      expect(await current()).toBe(join(root, EDGE_DIR));
      expect((await gatedOf(EDGE_DIR)).sidecarFacts).toEqual({
        "entry-no-cross-sidecar-static": "unmeasurable",
      });
    }
  });

  // Red: run leg SC before the outcome check (it would run, and log, on a failed gate).
  test("PR-676: a gate that does not pass runs no leg SC", async () => {
    await setupPinned();
    const legs = { ...legsFor("pass"), K: "gate-fail" } as Record<string, string>;
    let calls = 0;
    const f = edgeOf({ ...pinnedPass, legs });
    const deps = {
      ...f.deps,
      buildSidecar: sidecarBuilt,
      sidecarFact: async () => {
        calls++;
        return { verdict: "matches", measured: "" };
      },
    };
    expect(await edgeOnce(deps)).toBe("gate-fail");
    expect(calls).toBe(0);
  });

  // PR-679 (R1327 step 2): leg ED. The fact comes from this gate's own receipt and nowhere else.
  // Red: drop the echoDropFacts write in gateOne (a pass records none), or make receiptEchoDropFacts always answer.
  describe("PR-679: leg ED's fact echo-drop-leg", () => {
    const ED_FACT = { "echo-drop-leg": "matches" };
    const receiptFile = async (legs: unknown, extra: object = { edMeasured: true }) => {
      await mkdir(root, { recursive: true });
      const p = join(root, "ed-receipt.json");
      await writeFile(p, JSON.stringify({ legs, ...extra }));
      return p;
    };

    test("a candidate's pass whose receipt has legs.ED pass records the fact in .gated and the row", async () => {
      await setupPinned();
      const f = edgeOf({
        ...pinnedPass,
        legs: { ...legsFor("pass"), ED: "pass" },
        edMeasured: true,
      });
      expect(await edgeOnce(f.deps)).toBe("pass");
      expect((await gatedOf(EDGE_DIR)).echoDropFacts).toEqual(ED_FACT);
      const [r] = await ledger();
      expect(r.echoDropFacts).toEqual(ED_FACT);
    });

    test("an ED that did not pass, or no ED leg, records none (and the gate is no pass)", async () => {
      for (const ed of ["gate-fail", "held", "skipped", undefined] as const) {
        await rm(root, { recursive: true, force: true });
        await setupPinned();
        const { ED: _ed, ...rest } = legsFor("pass");
        const legs = ed === undefined ? rest : { ...rest, ED: ed };
        const f = edgeOf({ ...pinnedPass, legs });
        const out = await edgeOnce(f.deps);
        expect(out).not.toBe("pass");
        expect(await current()).toBe(join(root, ALPHA2_DIR));
        expect(await ledger()).toEqual([]);
      }
    });

    test("receiptEchoDropFacts: only legs.ED === pass answers; anything else, an unreadable receipt included, answers none", async () => {
      expect(await receiptEchoDropFacts(await receiptFile({ ED: "pass" }))).toEqual(ED_FACT);
      for (const legs of [{ ED: "gate-fail" }, { ED: "held" }, { ED: true }, {}, null, undefined])
        expect(await receiptEchoDropFacts(await receiptFile(legs))).toBeUndefined();
      expect(await receiptEchoDropFacts(join(root, "no-such-receipt.json"))).toBeUndefined();
    });

    // Review S2. Red: drop `&& r.edMeasured === true` in receiptEchoDropFacts.
    test("a 'not applicable' ED (legs.ED pass, no edMeasured) records none, and the pass still passes", async () => {
      await setupPinned();
      for (const extra of [{}, { edMeasured: false }, { edMeasured: "true" }, { edMeasured: null }])
        expect(
          await receiptEchoDropFacts(await receiptFile({ ED: "pass" }, extra)),
        ).toBeUndefined();
      const f = edgeOf({ ...pinnedPass, legs: { ...legsFor("pass"), ED: "pass" } });
      expect(await edgeOnce(f.deps)).toBe("pass");
      expect((await gatedOf(EDGE_DIR)).echoDropFacts).toBeUndefined();
      const [r] = await ledger();
      expect(r.echoDropFacts).toBeUndefined();
    });

    // Red: spread the old .gated's echoDropFacts into the new record.
    test("a --regate never inherits the old .gated's echoDropFacts: it records this gate's reading only", async () => {
      await setup();
      const gatedFile = join(await current(), ".gated");
      const old = JSON.parse(await readFile(gatedFile, "utf8"));
      await writeFile(
        gatedFile,
        JSON.stringify({
          ...old,
          echoDropFacts: { "echo-drop-leg": "unmeasurable", "stale-fact": "matches" },
        }),
      );
      const { deps } = fake({
        outcome: "pass",
        receiptSha: sha("alpha2"),
        legs: { ...legsFor("pass"), ED: "pass" },
        edMeasured: true,
      });
      deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
      const g = JSON.parse(await readFile(gatedFile, "utf8"));
      expect(g.echoDropFacts).toEqual(ED_FACT);
    });

    test("a --regate whose gate did not pass ED does not move the record", async () => {
      await setup();
      const gatedFile = join(await current(), ".gated");
      const old = JSON.parse(await readFile(gatedFile, "utf8"));
      await writeFile(gatedFile, JSON.stringify({ ...old, echoDropFacts: ED_FACT }));
      const { ED: _ed, ...rest } = legsFor("pass");
      const { deps } = fake({ outcome: "pass", receiptSha: sha("alpha2"), legs: rest });
      deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      const out = await updateOnce(deps, { regateAt: REGATE_COMMIT });
      const g = JSON.parse(await readFile(gatedFile, "utf8"));
      // no ED pass is no pass: the record is not moved (and so not carried over under a new commit)
      expect(out[0]).not.toBe("pass");
      expect(g.lethalCommit).toBe(old.lethalCommit);
      expect(g.echoDropFacts).toEqual(ED_FACT);
    });
  });

  // PR-680: leg EM's keys. Red: drop the legEchoMode call in gateOne (nothing recorded), accept an entry without
  // `measured: true` or a non-`matches` one, skip a sha compare, or skip the delete of the output file.
  describe("PR-680: leg EM's keys echo-drop:*", () => {
    const BIN_SHA = sha("the-binary");
    const SC_SHA = sha("the-sidecar");
    const entry = (fact: string, verdict: string, measured: boolean) => ({
      fact,
      verdict,
      detail: "d",
      measured,
    });
    const ALL_MATCH = [
      entry("echo-drop:sidecar+timeout-stop", "matches", true),
      entry("echo-drop:sidecar+stop", "matches", true),
    ];
    // The gate config's echo-mode entry: one real folder under the test's root (the gate compares realpaths).
    const ASM_HASH = sha("the-listing");
    const asmDirs = async (): Promise<string[]> => {
      const { realpath } = await import("node:fs/promises");
      await mkdir(join(root, "asm"), { recursive: true });
      return [await realpath(join(root, "asm"))];
    };
    const echoConfig = async () => ({
      assemblyDirs: await asmDirs(),
      probeType: { assembly: "Probe.Assembly", type: "Probe.Type" },
    });
    const logsOf = (withConfig = true) => {
      const logs: string[] = [];
      return {
        logs,
        deps: (run: (binary: string, outFile: string, c: unknown) => Promise<void>): UpdateDeps =>
          ({
            log: async (s: string) => {
              logs.push(s);
            },
            now: () => "t",
            echoModeFacts: run,
            ...(withConfig ? { echoModeConfig: echoConfig } : {}),
          }) as unknown as UpdateDeps,
      };
    };
    const on = (outFile: string) => ({
      binary: "/b/al-runner",
      binarySha256: BIN_SHA,
      sidecarSha256: SC_SHA,
      outFile,
    });
    const writeOut = async (outFile: string, over: Record<string, unknown> = {}) =>
      writeFile(
        outFile,
        JSON.stringify({
          binarySha256: BIN_SHA,
          sidecarSha256: SC_SHA,
          assemblyDirs: await asmDirs(),
          assemblyHash: ASM_HASH,
          assemblyFiles: 2,
          requests: 600,
          pool: 4,
          facts: ALL_MATCH,
          ...over,
        }),
      );

    test("a key is taken only from an entry with measured: true AND matches", async () => {
      await mkdir(root, { recursive: true });
      const out = join(root, "em.json");
      const { logs, deps } = logsOf();
      const got = await legEchoMode(
        deps(() =>
          writeOut(out, {
            facts: [
              entry("echo-drop:sidecar+timeout-stop", "matches", true),
              entry("echo-drop:sidecar+stop", "diverged", true),
            ],
          }),
        ),
        "t",
        on(out),
      );
      expect(got).toEqual({
        facts: { "echo-drop:sidecar+timeout-stop": "matches" },
        sidecarSha: SC_SHA,
        assemblyDirs: await asmDirs(),
        assemblyHash: ASM_HASH,
        assemblyFiles: 2,
        requests: 600,
        pool: 4,
      });
      expect(logs.join("\n")).toContain("echo-drop:sidecar+stop diverged");
      // both: both kept
      const all = await legEchoMode(
        deps(() => writeOut(out)),
        "t",
        on(out),
      );
      expect(Object.keys(all?.facts ?? {}).sort()).toEqual([
        "echo-drop:sidecar+stop",
        "echo-drop:sidecar+timeout-stop",
      ]);
      // not measured to its end: nothing, not even the sha
      expect(
        await legEchoMode(
          deps(() =>
            writeOut(out, {
              facts: [
                entry("echo-drop:sidecar+timeout-stop", "matches", false),
                entry("echo-drop:sidecar+stop", "matches", false),
              ],
            }),
          ),
          "t",
          on(out),
        ),
      ).toBeUndefined();
    });

    // Red: drop the folder-list compare in legEchoMode.
    test("an output whose assembly folder list is not the gate config's is refused by name, with no keys", async () => {
      await mkdir(root, { recursive: true });
      const out = join(root, "em.json");
      const { logs, deps } = logsOf();
      expect(
        await legEchoMode(
          deps(() => writeOut(out, { assemblyDirs: ["/some/other/folder"] })),
          "t",
          on(out),
        ),
      ).toBeUndefined();
      expect(logs.join("\n")).toContain("LEG EM REFUSED: it measured the assembly folders");
      expect(
        await legEchoMode(
          deps(() => writeOut(out, { assemblyDirs: [] })),
          "t",
          on(out),
        ),
      ).toBeUndefined();
    });

    // Review m2. Red: sort the config's folders before comparing them with the output's.
    test("the output's folders must be the config's in the config's ORDER, each realpath'd", async () => {
      await mkdir(root, { recursive: true });
      const { realpath } = await import("node:fs/promises");
      await mkdir(join(root, "zb"), { recursive: true });
      await mkdir(join(root, "za"), { recursive: true });
      const zb = await realpath(join(root, "zb"));
      const za = await realpath(join(root, "za"));
      const out = join(root, "em.json");
      const { logs, deps } = logsOf();
      const cfg = async () => ({
        assemblyDirs: [join(root, "zb"), join(root, "za")], // zb first: not sorted
        probeType: { assembly: "Probe.Assembly", type: "Probe.Type" },
      });
      const withCfg = (run: () => Promise<void>) =>
        ({ ...deps(run), echoModeConfig: cfg }) as unknown as UpdateDeps;
      const ok = await legEchoMode(
        withCfg(() => writeOut(out, { assemblyDirs: [zb, za] })),
        "t",
        on(out),
      );
      expect(ok?.assemblyDirs).toEqual([zb, za]);
      const sorted = await legEchoMode(
        withCfg(() => writeOut(out, { assemblyDirs: [za, zb] })),
        "t",
        on(out),
      );
      expect(sorted).toBeUndefined();
      expect(logs.join("\n")).toContain("LEG EM REFUSED: it measured the assembly folders");
    });

    // Orchestrator request. Red: log nothing, log only a present file, or log the path without the sha256.
    test("the log names the echo-mode config file's path and the sha256 of its contents, and says missing when it is not there", async () => {
      await mkdir(root, { recursive: true });
      const d = realDeps(root);
      const file = join(root, ECHO_MODE_CONFIG_FILE);
      const out = join(root, "em.json");
      // missing
      await rm(file, { force: true });
      expect(await d.echoModeConfigSource?.()).toEqual({ path: file, sha256: "missing" });
      const miss = logsOf(false);
      await legEchoMode(
        {
          ...miss.deps(async () => {}),
          ...(d.echoModeConfigSource !== undefined
            ? { echoModeConfigSource: d.echoModeConfigSource }
            : {}),
        } as UpdateDeps,
        "t",
        on(out),
      );
      expect(miss.logs.join("\n")).toContain(`leg EM config file ${file} sha256 missing`);
      // present
      const text = JSON.stringify({
        assemblyDirs: await asmDirs(),
        probeType: { assembly: "Probe.Assembly", type: "Probe.Type" },
      });
      await writeFile(file, text);
      const want = createHash("sha256").update(text).digest("hex");
      expect(await d.echoModeConfigSource?.()).toEqual({ path: file, sha256: want });
      const there = logsOf(false);
      await legEchoMode(
        {
          ...there.deps(async () => {}),
          ...(d.echoModeConfigSource !== undefined
            ? { echoModeConfigSource: d.echoModeConfigSource }
            : {}),
        } as UpdateDeps,
        "t",
        on(out),
      );
      expect(there.logs.join("\n")).toContain(`leg EM config file ${file} sha256 ${want}`);
    });

    // Review 8c. Red: drop a folder flag, change their order, or leave out the probe type flags.
    test("realDeps' leg EM child gets one --assembly-dir per folder in the config's order, then the probe type", async () => {
      await mkdir(root, { recursive: true });
      const argvs: string[][] = [];
      const d = realDeps(root, {
        gateWorktree: join(root, "gw"),
        run: async (argv: string[]) => {
          argvs.push(argv);
          return "";
        },
      });
      await d.echoModeFacts?.("/b/al-runner", "/o/em.json", {
        assemblyDirs: ["/zz/second", "/aa/first"],
        probeType: { assembly: "Probe.Assembly", type: "Probe.Ns.Type" },
      });
      expect(argvs).toHaveLength(1);
      const argv = argvs[0] ?? [];
      expect(argv.slice(0, 3)).toEqual(["timeout", String(ECHO_MODE_TIMEOUT_S), "bun"]);
      expect(argv.slice(3)).toEqual([
        join(root, "gw", "scripts", "al-runner-v3-echo-mode-facts.ts"),
        "--bin",
        "/b/al-runner",
        "--out",
        "/o/em.json",
        "--assembly-dir",
        "/zz/second",
        "--assembly-dir",
        "/aa/first",
        "--probe-assembly",
        "Probe.Assembly",
        "--probe-type",
        "Probe.Ns.Type",
      ]);
    });

    // Red: fall back to zero folders when the entry is missing, or start the child anyway.
    test("a gate with no echo-mode entry (or an empty one) runs nothing: both keys unmeasurable, no daemon, nothing recorded", async () => {
      await mkdir(root, { recursive: true });
      const out = join(root, "em.json");
      let calls = 0;
      const run = async () => {
        calls++;
      };
      const { logs, deps } = logsOf(false);
      expect(await legEchoMode(deps(run), "t", on(out))).toBeUndefined();
      const withEmpty = {
        ...deps(run),
        echoModeConfig: async () => ({ assemblyDirs: [], probeType: { assembly: "A", type: "T" } }),
      } as unknown as UpdateDeps;
      expect(await legEchoMode(withEmpty, "t", on(out))).toBeUndefined();
      expect(calls).toBe(0);
      expect(logs.join("\n")).toContain("no assembly folders configured");
    });

    test("a stale output file is deleted first and never read", async () => {
      await mkdir(root, { recursive: true });
      const out = join(root, "em.json");
      await writeOut(out);
      const { logs, deps } = logsOf();
      expect(
        await legEchoMode(
          deps(async () => undefined),
          "t",
          on(out),
        ),
      ).toBeUndefined();
      expect(existsSync(out)).toBe(false);
      expect(logs.join("\n")).toContain("LEG EM FAILED");
    });

    test("another binary's output and another sidecar's output are refused by name, with no keys", async () => {
      await mkdir(root, { recursive: true });
      const out = join(root, "em.json");
      const { logs, deps } = logsOf();
      expect(
        await legEchoMode(
          deps(() => writeOut(out, { binarySha256: sha("other") })),
          "t",
          on(out),
        ),
      ).toBeUndefined();
      expect(logs.join("\n")).toContain("LEG EM REFUSED: its output names binary sha256");
      expect(
        await legEchoMode(
          deps(() => writeOut(out, { sidecarSha256: sha("other") })),
          "t",
          on(out),
        ),
      ).toBeUndefined();
      expect(logs.join("\n")).toContain("LEG EM REFUSED: it measured sidecar sha256");
    });

    test("no echoModeFacts dep runs nothing; no sidecar runs nothing and says so", async () => {
      const { logs } = logsOf();
      expect(
        await legEchoMode(
          { log: async () => undefined, now: () => "t" } as unknown as UpdateDeps,
          "t",
          {
            note: "n",
          },
        ),
      ).toBeUndefined();
      let calls = 0;
      const { deps } = logsOf();
      const d = deps(async () => {
        calls++;
      });
      const d2 = { ...d, log: async (s: string) => void logs.push(s) } as UpdateDeps;
      expect(await legEchoMode(d2, "t", { note: "sidecar build failed" })).toBeUndefined();
      expect(calls).toBe(0);
      expect(logs.join("\n")).toContain("leg EM not run: no .NET sidecar (sidecar build failed)");
    });

    test("mergeEchoDropFacts: ED's key and EM's keys, each alone or together", () => {
      const ed = { "echo-drop-leg": "matches" };
      const em = { "echo-drop:sidecar": "matches" };
      expect(mergeEchoDropFacts(undefined, undefined)).toBeUndefined();
      expect(mergeEchoDropFacts(ed, undefined)).toEqual(ed);
      expect(mergeEchoDropFacts(undefined, em)).toEqual(em);
      expect(mergeEchoDropFacts(ed, em)).toEqual({ ...ed, ...em });
    });

    /** The dep a real gate would run: names the binary's and the sidecar's own sha256 from disk. */
    const realish =
      (facts: unknown[], over: Record<string, unknown> = {}) =>
      async (binary: string, outFile: string) => {
        const h = async (p: string) => sha((await readFile(p)).toString());
        await writeFile(
          outFile,
          JSON.stringify({
            binarySha256: await h(binary),
            sidecarSha256: await h(join(dirname(binary), "dotnet-sidecar", "AlDotNetSidecar.dll")),
            assemblyDirs: await asmDirs(),
            assemblyHash: ASM_HASH,
            assemblyFiles: 2,
            requests: 600,
            pool: 4,
            facts,
            ...over,
          }),
        );
      };
    /** A gate's deps with the echo-mode entry the gate config would hold. */
    const withEm = <T extends UpdateDeps>(d: T, extra: Record<string, unknown>): T =>
      ({ ...d, echoModeConfig: echoConfig, ...extra }) as T;

    describe("R1577: `current` moves only when legs SC and EM matched", () => {
      const SC = "entry-no-cross-sidecar-static";
      const sc = (verdict: string) => async () => ({ verdict, measured: "m" });
      const good = {
        readingsDecide: true,
        buildSidecar: sidecarBuilt,
        sidecarFact: sc("matches"),
        echoModeFacts: realish(ALL_MATCH),
      };
      const run = async (extra: Record<string, unknown>, o: Parameters<typeof fake>[0] = {}) => {
        await rm(root, { recursive: true, force: true });
        resetEmNotMeasured();
        resetMustRead();
        await setupPinned();
        const before = await current();
        const f = edgeOf({ ...pinnedPass, ...o });
        const out = await edgeOnce(withEm(f.deps, { ...good, ...extra }));
        return { out, moved: (await current()) !== before, logs: f.seen.logs.join("\n") };
      };

      test("both match: it moves, and the block says there is nothing to read of them", async () => {
        const r = await run({});
        expect([r.out, r.moved]).toEqual(["pass", true]);
        expect(mustReadText()).toContain(`ok leg SC ${SC}: matches`);
        expect(mustReadText()).toContain("ok leg EM echo-drop:sidecar+stop: matches");
      });

      // Red, one at a time: drop the hold in gateOne; take the readings after `.gated`; let `judgeReadings` pass a missing key.
      const LOST: readonly (readonly [string, Record<string, unknown>, string])[] = [
        ["SC unmeasurable", { sidecarFact: sc("unmeasurable") }, `leg SC ${SC}: unmeasurable`],
        ["SC diverged", { sidecarFact: sc("diverged") }, `leg SC ${SC}: diverged`],
        ["SC not wired", { sidecarFact: undefined }, `leg SC ${SC}: not run`],
        ["EM not wired", { echoModeFacts: undefined }, "echo-drop:sidecar+stop: not measured"],
        ["EM without config", { echoModeConfig: undefined }, "skipped (no echo-mode config"],
        [
          "one EM key lost",
          {
            echoModeFacts: realish([
              entry("echo-drop:sidecar+timeout-stop", "matches", true),
              entry("echo-drop:sidecar+stop", "unmeasurable", false),
            ]),
          },
          "leg EM echo-drop:sidecar+stop: not measured as matching",
        ],
        [
          "no sidecar",
          {
            buildSidecar: async () => {
              throw new Error("publish failed");
            },
          },
          `leg SC ${SC}: unmeasurable`,
        ],
        ["no sidecar builder", { buildSidecar: undefined }, `leg SC ${SC}: unmeasurable`],
      ];
      test.each(LOST)("%s: held, `current` stays, no .gated, no row", async (_n, extra, why) => {
        const r = await run(extra);
        expect([r.out, r.moved]).toEqual(["held", false]);
        expect(existsSync(join(root, EDGE_DIR))).toBe(false);
        expect(await ledger()).toEqual([]);
        expect(existsSync(join(root, "held", "edge-c893e3633", "al-runner"))).toBe(true);
        expect(r.logs).toContain("READING LOST (R1577)");
        expect(mustReadText()).toStartWith("MUST READ: the lines marked !!");
        expect(mustReadText()).toContain(why);
      });

      // Red: drop either half of `couldNotRun`, or say it for a reading the leg itself gave.
      test("a leg that could not run is said to be maybe a passing fault, with the way out; a bad reading is not", async () => {
        const fails = async () => {
          throw new Error("exit 124");
        };
        for (const [extra, why] of [
          [{ sidecarFact: fails }, "leg SC: it failed: Error: exit 124"],
          [{ echoModeFacts: fails }, "leg EM: failed"],
          [{ buildSidecar: fails }, "leg SC: no .NET sidecar"],
        ] as const) {
          expect((await run(extra)).out).toBe("held");
          expect(mustReadText()).toContain("!! COULD NOT RUN, which may be a passing fault");
          expect(mustReadText()).toContain(why);
          expect(mustReadText()).toContain(
            "`--regate <newer master commit>`, then `--edge-rejudge`",
          );
        }
        expect((await run({ sidecarFact: sc("unmeasurable") })).out).toBe("held");
        expect(mustReadText()).not.toContain("COULD NOT RUN");
      });

      // Red: compare with "matches" only, or drop the `was` half.
      test("SC diverged passes only when current's own record reads diverged", () => {
        const em = { facts: Object.fromEntries(ECHO_MODE_FACTS.map((k) => [k, "matches"])) };
        const bad = (now: string, was: string | undefined) =>
          judgeReadings({ sc: { facts: { [SC]: now } }, em: em as never, emWhy: undefined }, {
            sidecarFacts: was === undefined ? undefined : { [SC]: was },
          } as never).some((x) => x.bad);
        expect(bad("diverged", "diverged")).toBe(false);
        expect(bad("diverged", "matches")).toBe(true);
        expect(bad("diverged", undefined)).toBe(true);
        expect(bad("unmeasurable", "unmeasurable")).toBe(true);
      });

      // Red: take the readings below the known-pair hold or the held branch.
      test("a build held by a leg, or by a known pair, still shows both readings; a gate-fail runs neither", async () => {
        for (const o of [
          { outcome: "held" as const },
          { knownPairs: [pairOf()], orderOf: inBuild([PRESENT]) },
        ]) {
          const r = await run({}, o);
          expect([r.out, r.moved]).toEqual(["held", false]);
          expect(mustReadText()).toContain(`ok leg SC ${SC}: matches`);
          expect(mustReadText()).toContain("ok leg EM echo-drop:sidecar+stop: matches");
        }
        const r = await run({}, { outcome: "gate-fail" });
        expect(r.out).toBe("gate-fail");
        expect(r.logs).not.toContain("leg SC");
        expect(mustReadText()).toContain("!! legs SC and EM: not run");
      });

      // Red: drop the sha comparison after `keepStagedSidecar`.
      test("the sidecar kept beside the build is not the one SC and EM ran with: held", async () => {
        const r = await run({
          sidecarFact: async (binary: string) => {
            await writeFile(join(dirname(binary), "dotnet-sidecar", "AlDotNetSidecar.dll"), "new");
            return { verdict: "matches", measured: "m" };
          },
          echoModeFacts: realish(ALL_MATCH, { sidecarSha256: sha("dll") }),
        });
        expect([r.out, r.moved]).toEqual(["held", false]);
        expect(existsSync(join(root, EDGE_DIR))).toBe(false); // Red: leave the half-written folder
        expect(await ledger()).toEqual([]);
        expect(r.logs).toContain("but legs SC and EM ran with");
      });

      // Red: hold a re-gate too (there is nothing to move back to), or stay silent about it.
      test("a re-gate of `current` that lost SC still passes, and the block says so", async () => {
        await rm(root, { recursive: true, force: true });
        resetEmNotMeasured();
        resetMustRead();
        await setup();
        const f = fake({ outcome: "pass", receiptSha: sha("alpha2") });
        f.deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
        const deps = withEm(f.deps, { ...good, sidecarFact: sc("unmeasurable") });
        expect(await updateOnce(deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
        expect(mustReadText()).toContain(`!! leg SC ${SC}: unmeasurable`);
      });

      // Red: leave `readingsDecide` out of realDeps, or set it false.
      test("the real dependencies let the readings decide", () => {
        expect(realDeps(root).readingsDecide).toBe(true);
      });

      // Red: use the regate log without reading its receipt's binary; read it after the gate wrote over it.
      test("the log comparison: current's own last log, the new warning in full, the file kept; no log is said by name", async () => {
        const gateLog = "warning: every DotNet call of this run will be refused\nwarm-up 6\n";
        await run({}, { gateLog });
        expect(mustReadText()).toContain("!! gate log: NOT COMPARED: no gate log of current's own");

        await rm(root, { recursive: true, force: true });
        resetMustRead();
        await setupPinned();
        const cur = JSON.parse(await readFile(join(await current(), ".gated"), "utf8"));
        await mkdir(join(root, "regate"), { recursive: true });
        const at = join(root, "regate", `${cur.lethalCommit}.`);
        await writeFile(`${at}gate.log`, "warm-up 7\nof another build\n");
        await writeFile(`${at}receipt.json`, JSON.stringify({ binarySha256: "0".repeat(64) }));
        await writeFile(join(await current(), "gate.log"), "warm-up 7\n");
        await writeFile(
          join(await current(), "receipt.json"),
          JSON.stringify({ binarySha256: cur.binarySha256 }),
        );
        const f = edgeOf({ ...pinnedPass, gateLog });
        expect(await edgeOnce(withEm(f.deps, good))).toBe("pass");
        const text = mustReadText();
        expect(text).toContain(
          "!! new al-runner warning: warning: every DotNet call of this run will be refused",
        );
        const file = join(root, EDGE_DIR, "log-differences.txt");
        expect(text).toContain(`ok other log differences: 3 line(s), ${file}`);
        expect((await readFile(file, "utf8")).trim().split("\n")).toEqual(
          [
            "- 1\twarm-up 7",
            "+ 1\twarm-up 6",
            "+ 1\twarning: every DotNet call of this run will be refused",
          ].sort((a, b) => ((a.split("\t")[1] ?? "") < (b.split("\t")[1] ?? "") ? -1 : 1)),
        );
      });

      // Red: compare only the top level, or list `dir`.
      // Red also: drop the `matches` comparison.
      test("lost fields are named, the keys inside a field and a lost `matches` too", () => {
        const was = {
          dir: "/x",
          tarballSha256: "t",
          dotnetSidecarNote: "n",
          sidecarFacts: { [SC]: "matches" },
          echoDropFacts: { a: "matches", b: "matches" },
          batchFacts: { c: "matches", d: "diverged" },
        };
        const now = { echoDropFacts: { a: "matches" }, batchFacts: { c: "diverged", d: "gone" } };
        expect(lostFields(was as never, now as never)).toEqual([
          "dotnetSidecarNote",
          "sidecarFacts",
          "echoDropFacts.b",
          "batchFacts.c (matches, now diverged)",
        ]);
      });

      // Red: leave `read.end` unset on the deferral, or drop the `troubles.push` of the failed download.
      test("a pass that did not move `current`, and a failed download, are both things to read", async () => {
        const r = await run({}, { inUse: true });
        expect([r.out, r.moved]).toEqual(["pass", false]);
        expect(mustReadText()).toContain("!! passed, but `current` NOT moved: it is in use");

        const d = await run({
          download: async () => {
            throw new Error("HTTP 502");
          },
        });
        expect(d.out).toBe("infra-fail");
        expect(mustReadText()).toStartWith("MUST READ: the lines marked !!");
        expect(mustReadText()).toContain("the download failed: Error: HTTP 502");
      });
    });

    test("a candidate's pass runs leg EM on its binary and records the keys, ED's key and the sidecar sha in .gated and the row", async () => {
      await setupPinned();
      const f = edgeOf({
        ...pinnedPass,
        legs: { ...legsFor("pass"), ED: "pass" },
        edMeasured: true,
      });
      const deps = withEm(f.deps, {
        buildSidecar: sidecarBuilt,
        echoModeFacts: realish(ALL_MATCH),
      });
      expect(await edgeOnce(deps)).toBe("pass");
      const want = {
        "echo-drop-leg": "matches",
        "echo-drop:sidecar+timeout-stop": "matches",
        "echo-drop:sidecar+stop": "matches",
      };
      const dirs = await asmDirs();
      const g = await gatedOf(EDGE_DIR);
      expect(g.echoDropFacts).toEqual(want);
      expect(g.echoDropSidecarSha).toBe(sha("dll"));
      // the folders and the depth the keys were measured under go with them (the consumer matches both)
      expect([
        g.echoDropAssemblyDirs,
        g.echoDropAssemblyHash,
        g.echoDropAssemblyFiles,
        g.echoDropRequests,
      ]).toEqual([dirs, ASM_HASH, 2, 600]);
      const [r] = await ledger();
      expect(r.echoDropFacts).toEqual(want);
      expect(r.echoDropSidecarSha).toBe(sha("dll"));
      expect([r.echoDropAssemblyHash, r.echoDropAssemblyFiles, r.echoDropRequests]).toEqual([
        ASM_HASH,
        2,
        600,
      ]);
      // S1. Red: spread the path fields (echoModeRecordFields, emSource) into the ledger row again: a machine path is
      // committed to a public repo. The row keeps the list only as its sha.
      expect(r.echoDropAssemblyDirs).toBeUndefined();
      expect(r.echoDropConfigPath).toBeUndefined();
      const strings: string[] = [];
      const walk = (v: unknown): void => {
        if (typeof v === "string") strings.push(v);
        else if (Array.isArray(v)) for (const x of v) walk(x);
        else if (v !== null && typeof v === "object") for (const x of Object.values(v)) walk(x);
      };
      walk(r);
      expect(strings.length).toBeGreaterThan(5);
      for (const s of strings) {
        expect(s.startsWith("/"), s).toBe(false);
        expect(/^[A-Za-z]:[\\/]/.test(s), s).toBe(false);
      }
      // Red: leave the sha out of the row, or hash the list another way (one per line, joined with "\n").
      const listSha = createHash("sha256").update(dirs.join("\n")).digest("hex");
      expect(r.echoDropAssemblyDirsSha).toBe(listSha);
      expect(g.echoDropAssemblyDirsSha).toBe(listSha);
      // Red: leave echoDropPool out of echoModeRecordFields (or off the ledger row): the provenance would be lost.
      expect([g.echoDropPool, r.echoDropPool]).toEqual([4, 4]);
    });

    test("the folder-list sha keeps the config ORDER and joins with a newline (several folders)", () => {
      // Red: sort the list before hashing, or join with "," (one folder cannot tell either apart).
      const dirs = ["/z/later", "/a/first"];
      expect(assemblyDirsSha(dirs)).toBe(sha("/z/later\n/a/first"));
      expect(assemblyDirsSha(dirs)).not.toBe(assemblyDirsSha(["/a/first", "/z/later"]));
      expect(assemblyDirsSha(dirs)).not.toBe(sha("/z/later,/a/first"));
    });

    test("a leg EM that throws, or names another sidecar, records nothing and the pass stands", async () => {
      for (const echoModeFacts of [
        async () => {
          throw new Error("timeout: exit 124");
        },
        realish(ALL_MATCH, { sidecarSha256: sha("other") }),
        realish(ALL_MATCH, { assemblyDirs: ["/not/the/configured/folder"] }),
      ]) {
        await rm(root, { recursive: true, force: true });
        await setupPinned();
        const f = edgeOf(pinnedPass);
        expect(await edgeOnce(withEm(f.deps, { buildSidecar: sidecarBuilt, echoModeFacts }))).toBe(
          "pass",
        );
        const g = await gatedOf(EDGE_DIR);
        expect(g.echoDropFacts).toBeUndefined();
        expect(g.echoDropSidecarSha).toBeUndefined();
        expect(g.echoDropAssemblyDirs).toBeUndefined();
      }
    });

    test("a gate with no echo-mode entry records no echo-drop:* key, and the pass stands", async () => {
      await setupPinned();
      const f = edgeOf(pinnedPass);
      let calls = 0;
      const deps = {
        ...f.deps,
        buildSidecar: sidecarBuilt,
        echoModeFacts: async () => {
          calls++;
        },
      };
      expect(await edgeOnce(deps)).toBe("pass");
      expect(calls).toBe(0);
      const g = await gatedOf(EDGE_DIR);
      expect(g.echoDropSidecarSha).toBeUndefined();
      expect(g.echoDropAssemblyDirs).toBeUndefined();
    });

    // R1371 (PR-718): a skipped EM may not read as a full pass. Red: drop `not(...)` on the no-config exit (nothing
    // noted), drop the status from the record, the not-a-full-pass line or the pass line's suffix, or the final suffix.
    test("a skipped leg EM shows in the record, a line of its own, the pass line and the final line", async () => {
      resetEmNotMeasured();
      await setupPinned();
      const f = edgeOf(pinnedPass);
      const deps = { ...f.deps, buildSidecar: sidecarBuilt, echoModeFacts: async () => {} };
      expect(await edgeOnce(deps)).toBe("pass");
      const why = `skipped (no echo-mode config: ${ECHO_MODE_CONFIG_FILE} is missing or empty)`;
      const tag = [...f.seen.logs.join("\n").matchAll(/ (\S+): EM: /g)].map((m) => m[1])[0];
      expect(tag).toBeDefined();
      expect(emNotMeasuredOf(tag ?? "")).toBe(why);
      expect((await gatedOf(EDGE_DIR)).echoModeStatus).toBe(why);
      const logs = f.seen.logs.join("\n");
      expect(logs).toContain(`EM: ${why}: not a full pass`);
      expect(logs).toMatch(
        new RegExp(`current -> .*\\(a line for R586\\); EM: ${why.replace(/[()]/g, "\\$&")}`),
      );
      expect(emFinalSuffix()).toBe(`; EM: ${why} on ${tag}`);
      resetEmNotMeasured();
    });

    // R1371: the other direction. Red: note every leg EM, or keep an earlier note for a tag whose EM then measured.
    test("a leg EM that records keys leaves no status, no suffix and no not-a-full-pass line", async () => {
      resetEmNotMeasured();
      await setupPinned();
      const f = edgeOf({
        ...pinnedPass,
        legs: { ...legsFor("pass"), ED: "pass" },
        edMeasured: true,
      });
      const deps = withEm(f.deps, {
        buildSidecar: sidecarBuilt,
        echoModeFacts: realish(ALL_MATCH),
      });
      expect(await edgeOnce(deps)).toBe("pass");
      expect((await gatedOf(EDGE_DIR)).echoModeStatus).toBeUndefined();
      expect(f.seen.logs.join("\n")).not.toContain("not a full pass");
      expect(emFinalSuffix()).toBe("");
    });

    // R1371: each kind of shortfall is named. Red: note any of them as a skip of another kind, or not at all.
    test("leg EM names why it measured nothing: no sidecar, refused, failed, no matching key", async () => {
      resetEmNotMeasured();
      const { deps } = logsOf();
      const out = join(root, "em.json");
      await mkdir(root, { recursive: true });
      await legEchoMode(
        deps(async () => {}),
        "a",
        { note: "n" },
      );
      await legEchoMode(
        deps(() => writeOut(out, { binarySha256: sha("other") })),
        "b",
        on(out),
      );
      await legEchoMode(
        deps(async () => undefined),
        "c",
        on(out),
      );
      await legEchoMode(
        // both facts (the parser refuses a missing one), neither measured as matching
        deps(() =>
          writeOut(out, {
            facts: [
              entry("echo-drop:sidecar+timeout-stop", "diverged", true),
              entry("echo-drop:sidecar+stop", "matches", false),
            ],
          }),
        ),
        "d",
        on(out),
      );
      await legEchoMode(
        deps(() => writeOut(out)),
        "e",
        on(out),
      );
      expect(["a", "b", "c", "d", "e"].map(emNotMeasuredOf)).toEqual([
        "skipped (no .NET sidecar)",
        "refused (its output names another binary)",
        "failed (nothing recorded)",
        "ran, but no key was measured as matching (nothing recorded)",
        undefined,
      ]);
      // a later EM on the same tag that measures clears the earlier note
      await legEchoMode(
        deps(() => writeOut(out)),
        "a",
        on(out),
      );
      expect(emNotMeasuredOf("a")).toBeUndefined();
      resetEmNotMeasured();
    });

    // The config file leg EM read goes into .gated and the row whenever leg EM RAN, whatever its outcome.
    // Red: write the two fields only when leg EM recorded keys (the throwing run and the no-config run would lose them),
    // or drop them from the ledger row.
    test("a leg EM that ran records the config file's path and sha256, present or missing, with or without keys", async () => {
      const file = join(root, ECHO_MODE_CONFIG_FILE);
      const want = sha("the-config-text");
      // present, and leg EM fails: no keys, yet the file it read is named
      await setupPinned();
      const f1 = edgeOf(pinnedPass);
      const present = withEm(f1.deps, {
        buildSidecar: sidecarBuilt,
        echoModeConfigSource: async () => ({ path: file, sha256: want }),
        echoModeFacts: async () => {
          throw new Error("timeout: exit 124");
        },
      });
      expect(await edgeOnce(present)).toBe("pass");
      const g1 = await gatedOf(EDGE_DIR);
      expect(g1.echoDropFacts).toBeUndefined();
      expect([g1.echoDropConfigPath, g1.echoDropConfigSha]).toEqual([file, want]);
      const [r1] = await ledger();
      // S1: the committed row names no path, only the sha (the path stays in .gated)
      expect(r1.echoDropConfigPath).toBeUndefined();
      expect(r1.echoDropConfigSha).toBe(want);
      // missing: the no-config exit still says what it looked for
      await rm(root, { recursive: true, force: true });
      await setupPinned();
      const f2 = edgeOf(pinnedPass);
      const missing = {
        ...f2.deps,
        buildSidecar: sidecarBuilt,
        echoModeConfigSource: async () => ({ path: file, sha256: "missing" }),
        echoModeFacts: async () => {},
      };
      expect(await edgeOnce(missing)).toBe("pass");
      const g2 = await gatedOf(EDGE_DIR);
      expect([g2.echoDropConfigPath, g2.echoDropConfigSha]).toEqual([file, "missing"]);
      expect(g2.echoDropSidecarSha).toBeUndefined();
      const [r2] = await ledger();
      // S1: the committed row names no path, only the sha
      expect(r2.echoDropConfigPath).toBeUndefined();
      expect(r2.echoDropConfigSha).toBe("missing");
    });

    // Red: spread the old .gated's two fields into a re-gate's record.
    test("a --regate replaces the old config path and sha256, and a leg EM that did not run leaves none", async () => {
      await setup();
      const gatedFile = join(await current(), ".gated");
      const old = JSON.parse(await readFile(gatedFile, "utf8"));
      await writeFile(
        gatedFile,
        JSON.stringify({
          ...old,
          echoDropConfigPath: "/old/echo-mode.config.json",
          echoDropConfigSha: sha("old-config"),
        }),
      );
      const file = join(root, ECHO_MODE_CONFIG_FILE);
      const { deps } = fake({ outcome: "pass", receiptSha: sha("alpha2") });
      deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      const regated = withEm(deps, {
        buildSidecar: sidecarBuilt,
        echoModeConfigSource: async () => ({ path: file, sha256: "missing" }),
        echoModeFacts: realish(ALL_MATCH),
      });
      expect(await updateOnce(regated, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
      const g = JSON.parse(await readFile(gatedFile, "utf8"));
      expect([g.echoDropConfigPath, g.echoDropConfigSha]).toEqual([file, "missing"]);
      const { deps: d2 } = fake({ outcome: "pass", receiptSha: sha("alpha2") });
      d2.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      expect(
        await updateOnce({ ...d2, buildSidecar: sidecarBuilt }, { regateAt: REGATE_COMMIT }),
      ).toEqual(["pass"]);
      const g2 = JSON.parse(await readFile(gatedFile, "utf8"));
      expect(g2.echoDropConfigPath).toBeUndefined();
      expect(g2.echoDropConfigSha).toBeUndefined();
    });

    // R1371 (PR-718): the carry rule. Red: never carry (the second regate starts a daemon), carry without comparing EM's
    // code sha (the third regate keeps the old keys with no daemon), or write no echoDropCodeSha (nothing ever carries).
    test("a --regate with the same binary, sidecar, config, folders and EM code carries EM's keys with no daemon; new EM code re-runs it", async () => {
      await setup();
      const gatedFile = join(await current(), ".gated");
      const file = join(root, ECHO_MODE_CONFIG_FILE);
      let calls = 0;
      // the folders' real fingerprint, as the real leg EM records it (the carry compares it: PR-718 review #1)
      await writeFile(join((await asmDirs())[0] ?? "", "A.dll"), "a");
      const fp = await assemblyFingerprint(await asmDirs());
      const counted = async (binary: string, outFile: string) => {
        calls++;
        await realish(ALL_MATCH, { assemblyHash: fp.hash, assemblyFiles: fp.files })(
          binary,
          outFile,
        );
      };
      const regate = async (code: string) => {
        const { deps, seen } = fake({ outcome: "pass", receiptSha: sha("alpha2") });
        deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
        const d = withEm(deps, {
          buildSidecar: sidecarBuilt,
          echoModeConfigSource: async () => ({ path: file, sha256: sha("the-config") }),
          echoModeFacts: counted,
          emCodeSha: async () => code,
        });
        resetMustRead();
        expect(await updateOnce(d, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
        return {
          g: JSON.parse(await readFile(gatedFile, "utf8")),
          logs: seen.logs.join("\n"),
          block: mustReadText(),
        };
      };
      // R1586. Red: leave `emFrom` out of takeReadings' result, or set it when EM was measured.
      const carriedText =
        "matches (carried from the record of 2026-10-21T00:00:00Z, not measured again)";
      const keys = {
        "echo-drop:sidecar+timeout-stop": "matches",
        "echo-drop:sidecar+stop": "matches",
      };
      const first = await regate(sha("code-1"));
      expect(calls).toBe(1);
      expect(first.g.echoDropFacts).toMatchObject(keys);
      expect(first.g.echoDropCodeSha).toBe(sha("code-1"));
      const second = await regate(sha("code-1"));
      expect(calls).toBe(1);
      expect(second.logs).toContain("leg EM carried from the record gated at");
      for (const k of Object.keys(keys)) {
        expect(first.block).toContain(`ok leg EM ${k}: matches (current's record`);
        expect(second.block).toContain(`ok leg EM ${k}: ${carriedText} (current's record`);
      }
      expect(second.g.echoDropFacts).toMatchObject(keys);
      expect(second.g.echoDropSidecarSha).toBe(first.g.echoDropSidecarSha);
      expect(second.g.echoDropAssemblyDirsSha).toBe(first.g.echoDropAssemblyDirsSha);
      expect(second.g.echoDropCodeSha).toBe(sha("code-1"));
      expect(second.g.echoModeStatus).toBeUndefined();
      const third = await regate(sha("code-2"));
      expect(calls).toBe(2);
      expect(third.logs).not.toContain("leg EM carried");
      expect(third.block).not.toContain("carried");
      expect(third.g.echoDropCodeSha).toBe(sha("code-2"));
      // new DLL bytes at the same folder path, same size, later mtime: EM runs again
      const dll = join((await asmDirs())[0] ?? "", "A.dll");
      await writeFile(dll, "b");
      const { utimes } = await import("node:fs/promises");
      await utimes(dll, new Date(), new Date(Date.now() + 60_000));
      await regate(sha("code-2"));
      expect(calls).toBe(3);
    });

    // R1371: each carry-key input, one at a time. Red: drop any one compare in carryEchoMode.
    test("carryEchoMode carries only when every input equals the record's", async () => {
      resetEmNotMeasured();
      const dirs = await asmDirs();
      await writeFile(join(dirs[0] ?? "", "A.dll"), "a");
      const fp = await assemblyFingerprint(dirs);
      const base = {
        binarySha256: sha("bin"),
        echoDropFacts: { "echo-drop-leg": "matches", "echo-drop:sidecar": "matches" },
        echoDropSidecarSha: sha("sc"),
        echoDropConfigSha: sha("cfg"),
        echoDropCodeSha: sha("code"),
        echoDropAssemblyDirs: dirs,
        echoDropAssemblyDirsSha: assemblyDirsSha(dirs),
        echoDropAssemblyHash: fp.hash,
        echoDropAssemblyFiles: fp.files,
        echoDropRequests: 600,
        echoDropPool: 4,
        gatedAt: "g",
      } as unknown as GatedBuild;
      const { deps } = logsOf();
      const d = {
        ...deps(async () => {}),
        echoModeConfigSource: async () => ({ path: "/x", sha256: sha("cfg") }),
      } as UpdateDeps;
      const on = { binarySha256: sha("bin"), sidecarSha256: sha("sc"), codeSha: sha("code") };
      const got = await carryEchoMode(d, "t", base, on);
      // only EM's own keys are carried (ED's key is leg ED's, measured fresh every pass)
      expect(got?.facts).toEqual({ "echo-drop:sidecar": "matches" });
      expect(got?.requests).toBe(600);
      const other = sha("other");
      const differs: [
        string,
        GatedBuild,
        typeof on | (Omit<typeof on, "codeSha"> & { codeSha: undefined }),
        UpdateDeps,
      ][] = [
        ["binary", base, { ...on, binarySha256: other }, d],
        ["sidecar", base, { ...on, sidecarSha256: other }, d],
        ["code", base, { ...on, codeSha: other }, d],
        ["code unknown", base, { ...on, codeSha: undefined }, d],
        [
          "config",
          base,
          on,
          { ...d, echoModeConfigSource: async () => ({ path: "/x", sha256: other }) },
        ],
        [
          "config missing",
          base,
          on,
          { ...d, echoModeConfigSource: async () => ({ path: "/x", sha256: "missing" }) },
        ],
        ["folders", { ...base, echoDropAssemblyDirsSha: other } as GatedBuild, on, d],
        ["folder contents", { ...base, echoDropAssemblyHash: other } as GatedBuild, on, d],
        [
          "folder file count",
          { ...base, echoDropAssemblyFiles: fp.files + 1 } as GatedBuild,
          on,
          d,
        ],
        [
          "no EM key",
          { ...base, echoDropFacts: { "echo-drop-leg": "matches" } } as unknown as GatedBuild,
          on,
          d,
        ],
        [
          "no code sha recorded",
          { ...base, echoDropCodeSha: undefined } as unknown as GatedBuild,
          on,
          d,
        ],
      ];
      for (const [what, g, o, dd] of differs)
        expect([what, await carryEchoMode(dd, "t", g, o)]).toEqual([what, undefined]);
    });

    // R1371: what the code sha covers. Red: leave a file out of the hash loop, hash only one of the two checkouts, or
    // leave out the worktree's fact list (PR-718 review #2).
    test("emCodeSha moves when any EM code file changes in the worktree OR this checkout, or the worktree's fact list does", async () => {
      const made: string[] = [];
      const checkout = async (facts?: readonly string[]) => {
        const repo = await mkdtemp(join(tmpdir(), "lethal-r1371-code-"));
        made.push(repo);
        for (const f of EM_CODE_FILES) {
          await mkdir(dirname(join(repo, f)), { recursive: true });
          await writeFile(join(repo, f), `// ${f}\n`);
        }
        if (facts !== undefined) {
          const pins = join(repo, "packages/runner/src/al-runner-v3-pins.ts");
          await mkdir(dirname(pins), { recursive: true });
          await writeFile(pins, `export const ECHO_MODE_FACTS = ${JSON.stringify(facts)};\n`);
        }
        return repo;
      };
      try {
        const two = ["echo-drop:sidecar", "echo-drop:sidecar+stop"];
        const wt = await checkout(two);
        const self = await checkout();
        const a = await emCodeSha(wt, self);
        expect(await emCodeSha(wt, self)).toBe(a);
        for (const root of [wt, self])
          for (const f of EM_CODE_FILES) {
            await writeFile(join(root, f), `// ${f} changed\n`);
            expect([root, f, await emCodeSha(wt, self)]).not.toEqual([root, f, a]);
            await writeFile(join(root, f), `// ${f}\n`);
          }
        expect(await emCodeSha(wt, self)).toBe(a);
        // the same files, another fact list in the worktree (a fresh folder: an imported module is cached by path)
        expect(await emCodeSha(await checkout(two), self)).toBe(a);
        expect(await emCodeSha(await checkout(["echo-drop:sidecar"]), self)).not.toBe(a);
        // a worktree whose pins export no fact list: refused, so the carry (which catches) runs EM
        const none = await checkout();
        await writeFile(
          join(none, "packages/runner/src/al-runner-v3-pins.ts"),
          "export const X = 1;\n",
        );
        await expect(emCodeSha(none, self)).rejects.toThrow("exports no ECHO_MODE_FACTS");
      } finally {
        for (const d of made) await rm(d, { recursive: true, force: true });
      }
    });

    // R1371: the file list keeps up with EM's imports, followed import by import (PR-718 review #3). Red: add a repo
    // import to a listed file without listing it, or check only the two EM files' own imports.
    test("every repo import of every EM code file is in EM_CODE_FILES or EM_CODE_EXEMPT", async () => {
      const repo = dirname(import.meta.dir);
      const listed = new Set([...EM_CODE_FILES, ...Object.keys(EM_CODE_EXEMPT)]);
      // the walk's reach: al-runner-rows.ts is imported only by listed files, never by the two EM files themselves
      expect(EM_CODE_FILES).toContain("packages/runner/src/al-runner-rows.ts");
      // the ruling (option b): the backend is hashed, and only it goes unwalked; an unwalked file must be hashed
      expect(EM_CODE_FILES).toContain("packages/runner/src/al-runner-v3-backend.ts");
      expect(Object.keys(EM_CODE_UNWALKED)).toEqual([
        "packages/runner/src/al-runner-v3-backend.ts",
      ]);
      for (const f of EM_CODE_FILES) {
        if (f in EM_CODE_UNWALKED) continue;
        const src = await readFile(join(repo, f), "utf8");
        for (const m of src.matchAll(/from "([^"]+)"/g)) {
          const spec = m[1] ?? "";
          if (spec.startsWith("node:")) continue;
          const target = spec.startsWith(".")
            ? relative(repo, resolve(dirname(join(repo, f)), spec)).replace(/(\.ts)?$/, ".ts")
            : spec;
          expect([f, spec, listed.has(target)]).toEqual([f, spec, true]);
        }
      }
    });

    // Red: log nothing of the evidence, log more than its first 500 chars, or copy it into the record or the row.
    test("the log prints the first 500 chars of each unmeasurable key's evidence; .gated and the ledger row carry none", async () => {
      const long = `EVIDENCE-HEAD ${"y".repeat(600)} EVIDENCE-TAIL`;
      const withEvidence = [
        { ...entry("echo-drop:sidecar+timeout-stop", "unmeasurable", false), evidence: long },
        { ...entry("echo-drop:sidecar+stop", "unmeasurable", false), evidence: long },
      ];
      // the leg alone: the log line
      await mkdir(root, { recursive: true });
      const out = join(root, "em.json");
      const { logs, deps } = logsOf();
      expect(
        await legEchoMode(
          deps(() => writeOut(out, { facts: withEvidence })),
          "t",
          on(out),
        ),
      ).toBeUndefined();
      const lines = logs.filter((l) => l.includes("evidence: EVIDENCE-HEAD"));
      expect(lines).toHaveLength(2);
      for (const l of lines) {
        expect(l).toContain(long.slice(0, 500));
        expect(l).not.toContain(long.slice(0, 501));
        expect(l).not.toContain("EVIDENCE-TAIL");
      }
      // Red (gap 6): log only unmeasurable keys' evidence (a diverged key's rows would never reach the log).
      const divLog = logsOf();
      await legEchoMode(
        divLog.deps(() =>
          writeOut(out, {
            facts: [
              { ...entry("echo-drop:sidecar+timeout-stop", "diverged", true), evidence: long },
              entry("echo-drop:sidecar+stop", "matches", true),
            ],
          }),
        ),
        "t",
        on(out),
      );
      const divLines = divLog.logs.filter((l) =>
        l.includes("echo-drop:sidecar+timeout-stop evidence: EVIDENCE-HEAD"),
      );
      expect(divLines).toHaveLength(1);
      expect(divLines[0]).toContain(long.slice(0, 500));
      expect(divLines[0]).not.toContain(long.slice(0, 501));
      // a whole gate whose leg EM carries evidence on one key and records the other: no evidence in either record
      await rm(root, { recursive: true, force: true });
      await setupPinned();
      const f = edgeOf(pinnedPass);
      const gate = withEm(f.deps, {
        buildSidecar: sidecarBuilt,
        echoModeFacts: realish([
          { ...entry("echo-drop:sidecar+timeout-stop", "unmeasurable", false), evidence: long },
          entry("echo-drop:sidecar+stop", "matches", true),
        ]),
      });
      expect(await edgeOnce(gate)).toBe("pass");
      const g = await gatedOf(EDGE_DIR);
      expect(g.echoDropFacts).toEqual({ "echo-drop:sidecar+stop": "matches" });
      expect(JSON.stringify(g)).not.toContain("EVIDENCE-HEAD");
      expect(JSON.stringify(g)).not.toContain("evidence");
      const [r] = await ledger();
      expect(JSON.stringify(r)).not.toContain("EVIDENCE-HEAD");
      expect(JSON.stringify(r)).not.toContain("evidence");
    });

    // Red: drop `!ran ||` in echoModeSourceFields (a gate whose leg EM did not run would still name a config file).
    test("with no sidecar built and both leg EM deps wired, no config path or sha256 is recorded", async () => {
      await setupPinned();
      const f = edgeOf(pinnedPass);
      let calls = 0;
      const deps = withEm(f.deps, {
        buildSidecar: async () => {
          throw new Error("dotnet publish: exit 1");
        },
        echoModeConfigSource: async () => ({
          path: join(root, ECHO_MODE_CONFIG_FILE),
          sha256: sha("config"),
        }),
        echoModeFacts: async () => {
          calls++;
        },
      });
      expect(await edgeOnce(deps)).toBe("pass");
      expect(calls).toBe(0);
      const g = await gatedOf(EDGE_DIR);
      expect(g.echoDropConfigPath).toBeUndefined();
      expect(g.echoDropConfigSha).toBeUndefined();
      const [r] = await ledger();
      expect(r.echoDropConfigPath).toBeUndefined();
      expect(r.echoDropConfigSha).toBeUndefined();
    });

    test("with no sidecar built, leg EM does not run", async () => {
      await setupPinned();
      const f = edgeOf(pinnedPass);
      let calls = 0;
      const deps = withEm(f.deps, {
        buildSidecar: async () => {
          throw new Error("dotnet publish: exit 1");
        },
        echoModeFacts: async () => {
          calls++;
        },
      });
      expect(await edgeOnce(deps)).toBe("pass");
      expect(calls).toBe(0);
      expect((await gatedOf(EDGE_DIR)).echoDropFacts).toBeUndefined();
    });

    test("a gate that does not pass runs no leg EM", async () => {
      await setupPinned();
      let calls = 0;
      const f = edgeOf({
        ...pinnedPass,
        legs: { ...legsFor("pass"), K: "gate-fail" } as Record<string, string>,
      });
      const deps = withEm(f.deps, {
        buildSidecar: sidecarBuilt,
        echoModeFacts: async () => {
          calls++;
        },
      });
      expect(await edgeOnce(deps)).toBe("gate-fail");
      expect(calls).toBe(0);
    });

    // Red: spread the old .gated's echoDropFacts or echoDropSidecarSha into a re-gate's record.
    test("a --regate replaces the old keys and the old sidecar sha with this gate's", async () => {
      await setup();
      const gatedFile = join(await current(), ".gated");
      const old = JSON.parse(await readFile(gatedFile, "utf8"));
      await writeFile(
        gatedFile,
        JSON.stringify({
          ...old,
          echoDropFacts: { "echo-drop:sidecar": "matches", "echo-drop:sidecar+stop": "matches" },
          echoDropSidecarSha: sha("old-sidecar"),
          echoDropAssemblyDirs: ["/old/folder"],
          echoDropAssemblyHash: sha("old-listing"),
          echoDropAssemblyFiles: 9,
          echoDropRequests: 40,
          echoDropPool: 9,
        }),
      );
      const { deps } = fake({ outcome: "pass", receiptSha: sha("alpha2") });
      deps.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      const regated = withEm(deps, {
        buildSidecar: sidecarBuilt,
        // a file names exactly the two facts: one that did not match is present but not recorded
        echoModeFacts: realish([
          entry("echo-drop:sidecar+timeout-stop", "diverged", true),
          entry("echo-drop:sidecar+stop", "matches", true),
        ]),
      });
      expect(await updateOnce(regated, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
      const g = JSON.parse(await readFile(gatedFile, "utf8"));
      expect(g.echoDropFacts).toEqual({ "echo-drop:sidecar+stop": "matches" });
      expect(g.echoDropSidecarSha).toBe(sha("dll"));
      expect(g.echoDropAssemblyDirs).toEqual(await asmDirs());
      expect(g.echoDropAssemblyHash).toBe(ASM_HASH);
      expect(g.echoDropRequests).toBe(600);
      // Red: spread the old .gated's echoDropPool (9) into a re-gate's record instead of this run's.
      expect(g.echoDropPool).toBe(4);
      // and a re-gate whose leg EM records nothing leaves none of the old ones
      const { deps: d2 } = fake({ outcome: "pass", receiptSha: sha("alpha2") });
      d2.versionOf = async () => "alrunner 3.0.0-alpha.2 (91253f2d6)";
      expect(
        await updateOnce({ ...d2, buildSidecar: sidecarBuilt }, { regateAt: REGATE_COMMIT }),
      ).toEqual(["pass"]);
      const g2 = JSON.parse(await readFile(gatedFile, "utf8"));
      expect(g2.echoDropFacts).toBeUndefined();
      expect(g2.echoDropSidecarSha).toBeUndefined();
      expect(g2.echoDropAssemblyDirs).toBeUndefined();
      expect(g2.echoDropAssemblyHash).toBeUndefined();
      expect(g2.echoDropAssemblyFiles).toBeUndefined();
      expect(g2.echoDropRequests).toBeUndefined();
      expect(g2.echoDropPool).toBeUndefined();
    });
  });

  test("R886: no buildSidecar dep, no sidecar fields at all", async () => {
    await setupPinned();
    expect(await edgeOnce(edgeOf(pinnedPass).deps)).toBe("pass");
    const g = await gatedOf(EDGE_DIR);
    expect(g.dotnetSidecar).toBeUndefined();
    expect(g.dotnetSidecarNote).toBeUndefined();
  });

  test("a pass that applied no pin, asked for one, is infra-fail: current stays, no row", async () => {
    await setupPinned();
    const { deps, seen } = edgeOf({ outcome: "pass" });
    expect(await edgeOnce(deps)).toBe("infra-fail");
    expect(await current()).toBe(join(root, ALPHA2_DIR));
    expect(await ledger()).toEqual([]);
    expect(seen.logs.join("\n")).toContain("applied no pin");
  });

  test("K that ran and failed is a verdict: gate-fail lands in failed/, held in held/, and edge is seen", async () => {
    await setupPinned();
    const legs = { ...legsFor("pass"), K: "gate-fail" } as Record<string, string>;
    expect(await edgeOnce(edgeOf({ ...pinnedPass, legs }).deps)).toBe("gate-fail");
    expect(await current()).toBe(join(root, ALPHA2_DIR));
    expect(existsSync(failedAt("edge-c893e3633"))).toBe(true);
    expect(existsSync(join(root, "edge.last-seen"))).toBe(true);
    await setupPinned();
    const held = { ...legsFor("pass"), K: "held" } as Record<string, string>;
    expect(await edgeOnce(edgeOf({ ...pinnedPass, legs: held }).deps)).toBe("held");
    expect(existsSync(join(root, "held", "edge-c893e3633"))).toBe(true);
  });

  test("a gate that judged by another version of the pin is infra-fail: no row, current stays", async () => {
    await setupPinned();
    const { deps, seen } = edgeOf({ ...pinnedPass, pinDigest: sha("an older pin") });
    expect(await edgeOnce(deps)).toBe("infra-fail");
    expect(await current()).toBe(join(root, ALPHA2_DIR));
    expect(await ledger()).toEqual([]);
    expect(seen.logs.join("\n")).toContain("re-gate current first");
  });

  test("a pin file that moved since .gated's commit re-gates current first", async () => {
    await setupPinned();
    const { deps, seen } = edgeOf({
      ...pinnedPass,
      inputsMovedAt: { [GATED_COMMIT]: ["packages/runner/src/al-runner-v3-pins.ts"] },
      realSha: true,
    });
    expect(await edgeOnce(deps)).toBe("pass");
    expect(seen.gates).toEqual([FIXED_COMMIT, FIXED_COMMIT]);
    expect(seen.logs.join("\n")).toContain("al-runner-v3-pins.ts");
  });

  test("daily: edge throwing does not stop the release track or the rows of what passed", async () => {
    await setupPinned();
    const f = fake({ ...pinnedPass, tags: TAGS });
    const deps = {
      ...f.deps,
      edgeCommit: async () => {
        throw new Error("gh is down");
      },
    };
    expect(await dailyOnce(deps)).toEqual({ edge: "infra-fail", releases: ["pass"] });
    expect(f.seen.published).toEqual(["alpha.3-c893e3633"]);
    expect(f.seen.logs.join("\n")).toContain("the edge track failed");
  });

  test("PR-59: the fixed scan runs once per daily run and its lines are logged", async () => {
    await setupPinned();
    const f = fake({ ...pinnedPass, tags: TAGS });
    let calls = 0;
    const deps = {
      ...f.deps,
      edgeCommit: async () => "c893e3633",
      fixedScan: async () => {
        calls++;
        return ["#1 t | fixed-in-current"];
      },
    };
    expect(await dailyOnce(deps)).toEqual({ edge: "pass", releases: ["pass"] });
    expect(calls).toBe(1);
    expect(f.seen.logs.join("\n")).toContain("upstream-fixed-scan: #1 t | fixed-in-current");
  });

  test("PR-59: the fixed scan runs outside the gate lock, and on a day the gate skips for memory", async () => {
    await setupPinned();
    const f = fake({ ...pinnedPass, tags: TAGS, mem: { refuse: true, message: "no memory" } });
    let calls = 0;
    let lockHeld: boolean | undefined;
    const deps = {
      ...f.deps,
      edgeCommit: async () => "c893e3633",
      fixedScan: async () => {
        calls++;
        lockHeld = existsSync(join(root, ".gate.lock"));
        return [];
      },
    };
    expect(await dailyOnce(deps)).toEqual({ edge: "skipped", releases: [] });
    expect(calls).toBe(1);
    expect(lockHeld).toBe(false);
    expect(f.seen.published).toEqual([]);
  });

  test("PR-59: a throwing fixed scan changes no outcome and is logged", async () => {
    await setupPinned();
    const f = fake({ ...pinnedPass, tags: TAGS });
    const deps = {
      ...f.deps,
      edgeCommit: async () => "c893e3633",
      fixedScan: async () => {
        throw new Error("gh is down");
      },
    };
    expect(await dailyOnce(deps)).toEqual({ edge: "pass", releases: ["pass"] });
    expect(f.seen.published).toEqual(["edge-c893e3633", "alpha.3-c893e3633"]);
    expect(f.seen.logs.join("\n")).toContain(
      "upstream-fixed-scan: THE SCAN DID NOT RUN, a line for the orchestrator: Error: gh is down",
    );
  });

  test("the ledger: a torn line is logged and skipped; a repeated id goes once", async () => {
    await setupPinned();
    const r = JSON.stringify({ id: "edge-x", track: "edge" });
    await writeFile(join(root, "gated-builds.jsonl"), `${r}\n{"id":"to\n${r}\n`);
    const { deps, seen } = edgeOf({ tags: ["edge"] });
    await publishPending(deps);
    expect(seen.published).toEqual(["edge-x"]);
    expect(seen.logs.join("\n")).toContain("an unreadable line skipped");
  });

  // R1483 (R1469, R1208). Red: drop `.map(shippedRow)` in publishPending, or the delete in shippedRow.
  test("R1483: shippedRow drops only the login-replay fact; every other field and fact is kept", () => {
    const base = {
      id: "edge-x",
      track: "edge",
      version: "v",
      binarySha256: "s",
    } as unknown as GatedBuildEntry;
    const both = {
      ...base,
      batchFacts: { "login-replay": "matches", "batch-lane-hint-only": "matches" },
    };
    expect(shippedRow(both)).toEqual({
      ...base,
      batchFacts: { "batch-lane-hint-only": "matches" },
    });
    expect(shippedRow({ ...base, batchFacts: { "login-replay": "diverged" } })).toEqual(base);
    expect(shippedRow(base)).toBe(base);
    const other = { ...base, batchFacts: { "stop-groups": "matches" } };
    expect(shippedRow(other)).toBe(other);
    expect(both.batchFacts["login-replay"]).toBe("matches"); // the ledger's own row is not changed
  });

  test("R1483: shipped rows never carry login-replay: a pending row with it goes to publishEntries without it", async () => {
    await setupPinned();
    const row = {
      id: "edge-x",
      track: "edge",
      batchFacts: { "login-replay": "matches", "batch-no-cross-row": "matches" },
    };
    await writeFile(join(root, "gated-builds.jsonl"), `${JSON.stringify(row)}\n`);
    const shipped: GatedBuildEntry[] = [];
    const { deps } = edgeOf({
      tags: ["edge"],
      publish: async (e) => {
        shipped.push(...e);
        return { published: e.map((x) => x.id), refused: [] };
      },
    });
    await publishPending(deps);
    expect(shipped.map((e) => e.batchFacts)).toEqual([{ "batch-no-cross-row": "matches" }]);
    expect(await readFile(join(root, "gated-builds.jsonl"), "utf8")).toContain(
      '"login-replay":"matches"',
    );
  });

  test("a candidate's pass with K not passed is infra-fail", async () => {
    for (const K of ["skipped (candidate build)", undefined]) {
      await setupPinned();
      const legs = { ...legsFor("pass"), K } as Record<string, string>;
      const { deps } = edgeOf({ ...pinnedPass, legs });
      expect(await edgeOnce(deps)).toBe("infra-fail");
      expect(await current()).toBe(join(root, ALPHA2_DIR));
    }
  });

  test("a gate commit that ignores the pin is re-gated first, never judged unpinned", async () => {
    await setupPinned();
    const { deps, seen } = edgeOf({
      ...pinnedPass,
      noPinFromAt: [GATED_COMMIT],
      realSha: true,
    });
    expect(await edgeOnce(deps)).toBe("pass");
    expect(seen.gates).toEqual([FIXED_COMMIT, FIXED_COMMIT]);
    expect(seen.logs.join("\n")).toContain("LETHAL_V3_PIN_FROM");
  });

  test("publish: each id once, so a row a person recalled is not put back; a refused row stays pending", async () => {
    await setupPinned();
    const pushed: string[][] = [];
    const a = edgeOf({
      ...pinnedPass,
      tags: ["edge"],
      publish: async (e) => {
        pushed.push(e.map((x) => x.id));
        return { published: e.map((x) => x.id), refused: [] };
      },
    });
    await dailyOnce(a.deps);
    await publishPending(a.deps);
    expect(pushed).toEqual([["edge-c893e3633"]]);

    await setupPinned();
    let calls = 0;
    const b = edgeOf({
      ...pinnedPass,
      publish: async (e) => {
        calls++;
        return { published: [], refused: e.map((x) => ({ id: x.id, why: "no such pin" })) };
      },
    });
    await dailyOnce(b.deps);
    await publishPending(b.deps);
    expect(calls).toBe(2);
    expect(b.seen.logs.join("\n")).toContain("REFUSED: no such pin");
  });

  test("publish: a failure is logged and does not stop current moving; the next run retries", async () => {
    await setupPinned();
    let fail = true;
    const { deps, seen } = edgeOf({
      ...pinnedPass,
      tags: ["edge"],
      publish: async (e) => {
        if (fail) throw new Error("rejected");
        return { published: e.map((x) => x.id), refused: [] };
      },
    });
    await dailyOnce(deps);
    expect(await current()).toBe(join(root, EDGE_DIR));
    expect(seen.logs.join("\n")).toContain("next run retries");
    fail = false;
    await publishPending(deps);
    expect(await readFile(join(root, "gated-builds.published"), "utf8")).toBe("edge-c893e3633\n");
  });

  test("R1208: red reader tests are logged as a REFUSAL a person decides, never as a retry", async () => {
    await setupPinned();
    const { deps, seen } = edgeOf({
      ...pinnedPass,
      tags: ["edge"],
      publish: async (e) => {
        throw new GatedBuildsReaderTestsError(
          e.map((x) => x.id),
          "(fail) PR-256 rule 7 > pin",
        );
      },
    });
    await dailyOnce(deps);
    const log = seen.logs.join("\n");
    expect(log).toContain("gated-builds rows REFUSED: gated-builds publish refused (R1208)");
    expect(log).toContain("(fail) PR-256 rule 7 > pin; a person decides");
    expect(log).not.toContain("next run retries");
  });

  test("release candidates count the ledger too: a passed release is not re-gated", async () => {
    await setupPinned();
    const first = fake({ ...pinnedPass, tags: TAGS });
    await updateOnce(first.deps);
    const again = fake({ ...pinnedPass, tags: TAGS });
    expect(await updateOnce(again.deps)).toEqual([]);
    expect(again.seen.gates).toEqual([]);
  });

  test("heavy limits are read before each release gate, not once", async () => {
    await setupPinned();
    const { deps, seen } = fake({
      pinApplied: ROOT_PIN,
      outcome: "gate-fail",
      tags: ["v3.0.0-alpha.4", REL],
    });
    let n = 0;
    deps.heavyJobs = async () => (n++ === 0 ? 0 : 3);
    expect(await updateOnce(deps)).toEqual(["gate-fail", "skipped"]);
    expect(seen.gates).toHaveLength(1);
  });

  test("a v3 tag the script cannot read is logged, not silently dropped", async () => {
    await setupPinned();
    const { deps, seen } = fake({ ...pinnedPass, tags: ["v3.0.0-beta.1", "v3.0.0-alpha.2"] });
    expect(await updateOnce(deps)).toEqual([]);
    expect(seen.logs.join("\n")).toContain("v3.0.0-beta.1: a release tag this script cannot read");
  });
});

// PR-255: `--main <binary>` gates a local build of an upstream main commit as an edge candidate.
linuxOnly("R1586: the way back", () => {
  const ROOT_PIN = "alpha.12-d4bc8d3a5";
  const OLD = "edge-aaaaaaaaa-aaaaaaaaa";
  const OLDER = "edge-bbbbbbbbb-bbbbbbbbb";
  const NOW = "3.0.0-alpha.2-91253f2d6"; // `current` after setup()
  const word = { reason: "wrong answers", answer: "q-20261231T092601-0a847202" };
  const V: Record<string, string> = {
    alpha2: "alrunner 3.0.0-alpha.2 (91253f2d6)",
    old: "al-runner 3.0.0-alpha.18+edge.20261228 (aaaaaaaaa)",
    older: "al-runner 3.0.0-alpha.18+edge.20261220 (bbbbbbbbb)",
    alpha3: "al-runner 3.0.0-alpha.3 (c893e3633)",
    mainbin: "al-runner 3.0.0-alpha.14+main.20261120 (9835579c6)",
  };
  /** `current` and two older gated builds, `old` with a sidecar. */
  const world = async (o: Parameters<typeof fake>[0] = {}) => {
    await setup();
    resetMustRead();
    for (const [dir, bytes] of [
      [OLD, "old"],
      [OLDER, "older"],
    ] as const) {
      await mkdir(join(root, dir, "dotnet-sidecar"), { recursive: true });
      await writeFile(join(root, dir, "al-runner"), bytes);
      await writeFile(join(root, dir, "dotnet-sidecar", "S.dll"), "dll");
      await writeFile(
        join(root, dir, ".gated"),
        JSON.stringify({
          version: V[bytes],
          binarySha256: sha(bytes),
          lethalCommit: GATED_COMMIT,
          gatedAt: "2026-12-28T00:00:00Z",
          readingsFrom: ROOT_PIN,
          dotnetSidecar: { file: "dotnet-sidecar/S.dll", sha256: sha("dll") },
          sidecarFacts: { "entry-no-cross-sidecar-static": "matches" },
        }),
      );
    }
    const f = fake({ outcome: "pass", pinApplied: ROOT_PIN, realSha: true, order: "behind", ...o });
    const deps = {
      ...f.deps,
      versionOf: async (b: string) => V[await readFile(b, "utf8")] ?? "unknown",
      edgeCommit: async () => "c893e3633",
    };
    /** The deps a candidate's gate sees: upstream says it is ahead. */
    const ahead = { ...deps, commitOrder: async (): Promise<CommitOrder> => "ahead" };
    return {
      deps,
      ahead,
      logs: () => f.seen.logs.join("\n"),
      gates: () => f.seen.gates.length,
    };
  };
  const marks = async () =>
    existsSync(join(root, "left-builds.jsonl"))
      ? await readFile(join(root, "left-builds.jsonl"), "utf8")
      : "";
  const at = (dir: string) => join(root, dir);

  test("--back moves the link, marks the build that was left, and says what the older record holds", async () => {
    const w = await world();
    await goBack(w.deps, { ...word, folder: OLD });
    expect(await current()).toBe(at(OLD));
    expect(
      (await marks())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ).toEqual([
      {
        version: V.alpha2,
        left: "91253f2d6",
        binarySha256: sha("alpha2"),
        to: OLD,
        ...word,
        at: "2026-10-21T00:00:00Z",
      },
    ]);
    for (const text of [w.logs(), mustReadText()]) {
      expect(text).toContain(`moved BACK from ${at(NOW)} to ${at(OLD)} (wrong answers; q-2026`);
      expect(text).toContain(`last gated at LethAL ${GATED_COMMIT} on 2026-12-28`);
      expect(text).toContain("SC matches, EM echo-drop:sidecar+timeout-stop not recorded");
    }
    expect(mustReadText()).toStartWith("MUST READ: the lines marked !!");
    expect(existsSync(join(root, ".gate.lock"))).toBe(false);
  });

  // Red: drop the check each row names.
  const REFUSED: readonly (readonly [
    string,
    string,
    Parameters<typeof fake>[0],
    () => Promise<unknown>,
    string,
  ])[] = [
    ["a path", "../x", {}, async () => {}, "is not the name of a build folder"],
    ["the link itself", "current", {}, async () => {}, "is not an installed build"],
    ["not installed", "edge-ccccccccc-ccccccccc", {}, async () => {}, "is not an installed build"],
    ["current already", NOW, {}, async () => {}, "already"],
    ["no record", OLD, {}, () => rm(at(`${OLD}/.gated`)), "passed no gate"],
    ["a broken record", OLD, {}, () => writeFile(at(`${OLD}/.gated`), "{}"), "has no version"],
    [
      "another binary",
      OLD,
      {},
      () => writeFile(at(`${OLD}/al-runner`), "older"),
      `has sha256 ${sha("older")}`,
    ],
    [
      "another version line",
      OLD,
      {},
      async () => {
        const g = JSON.parse(await readFile(at(`${OLD}/.gated`), "utf8"));
        await writeFile(at(`${OLD}/.gated`), JSON.stringify({ ...g, version: V.older }));
      },
      'reports "al-runner 3.0.0-alpha.18+edge.20261228 (aaaaaaaaa)"',
    ],
    [
      "a changed sidecar",
      OLD,
      {},
      () => writeFile(at(`${OLD}/dotnet-sidecar/S.dll`), "new"),
      `S.dll has sha256 ${sha("new")}`,
    ],
    [
      "a missing sidecar",
      OLD,
      {},
      () => rm(at(`${OLD}/dotnet-sidecar/S.dll`)),
      "S.dll has sha256 missing",
    ],
    ["a newer build", OLD, { order: "ahead" }, async () => {}, "is ahead, not behind"],
    ["a build on another line", OLD, { order: "diverged" }, async () => {}, "is diverged"],
    ["GitHub not reached", OLD, { orderThrows: true }, async () => {}, "alRunnerV3.path"],
    ["in use", OLD, { inUse: true }, async () => {}, "`current` is in use"],
    [
      "broken marks",
      OLD,
      {},
      () => writeFile(at("left-builds.jsonl"), "{}\n"),
      "neither a left build",
    ],
  ];
  test.each(REFUSED)("--back refuses %s; nothing changes", async (_n, folder, o, spoil, why) => {
    const w = await world(o);
    await spoil();
    const before = await marks();
    await expect(goBack(w.deps, { ...word, folder })).rejects.toThrow(why);
    expect(await current()).toBe(at(NOW));
    expect(await marks()).toBe(before);
    expect(existsSync(join(root, ".gate.lock"))).toBe(false);
  });

  // Red: do not take the lock.
  test("--back and --forward-again refuse while a gate holds the lock", async () => {
    const w = await world();
    await writeFile(join(root, ".gate.lock"), JSON.stringify({ pid: otherPid(), startedAt: "x" }));
    const deps = { ...w.deps, procCmdline: async () => "bun scripts/al-runner-v3-update.ts" };
    await expect(goBack(deps, { ...word, folder: OLD })).rejects.toThrow("the gate lock is held");
    await expect(forwardAgain(deps, { ...word, commit: "91253f2d6" })).rejects.toThrow("lock");
    expect(await current()).toBe(at(NOW));
  });

  // Red: move the link before the mark is written; or write a second mark on the second start.
  test("stopped between the mark and the move: it stays marked, and the same command finishes", async () => {
    const w = await world();
    await goBack(w.deps, { ...word, folder: OLD });
    const one = await marks();
    await rm(join(root, "current"));
    await symlink(at(NOW), join(root, "current"));
    await goBack(w.deps, { ...word, folder: OLD });
    expect(await current()).toBe(at(OLD));
    expect(await marks()).toBe(one);

    const u = await world();
    await mkdir(at("left-builds.jsonl.tmp")); // the list can be read, the mark cannot be written
    await expect(goBack(u.deps, { ...word, folder: OLD })).rejects.toThrow("EISDIR");
    expect(await current()).toBe(at(NOW));
    expect(await marks()).toBe("");
  });

  // Red: read `current`'s own `.gated` in goBack.
  test("--back works when the record of the build that is left is broken", async () => {
    const w = await world();
    await writeFile(at(`${NOW}/.gated`), '{"version":');
    await goBack(w.deps, { ...word, folder: OLD });
    expect(await current()).toBe(at(OLD));
    expect((await openMarks(root)).map((m) => m.left)).toEqual(["91253f2d6"]);
  });

  // Red: drop the check in updateLocked.
  test("a release waits without a gate while a mark is open, and is named; after the close it is gated once", async () => {
    const w = await world({ tags: ["v3.0.0-alpha.3"] });
    await goBack(w.deps, { ...word, folder: OLD });
    resetMustRead();
    for (const _day of [1, 2]) expect(await updateOnce(w.ahead)).toEqual(["skipped"]);
    expect(w.gates()).toBe(0);
    expect(existsSync(at("gated-builds.jsonl"))).toBe(false);
    for (const text of [w.logs(), mustReadText()]) {
      expect(text).toContain("release v3.0.0-alpha.3 WAITS and was not gated: 91253f2d6 was left");
      expect(text).toContain(
        "`--forward-again <commit>` for each; the next daily run then looks at it",
      );
    }
    await forwardAgain(w.deps, { ...word, commit: "91253f2d6" });
    expect(await updateOnce(w.ahead)).toEqual(["pass"]);
    expect(w.gates()).toBe(1);
    expect(await current()).toBe(at(OLD));
  });

  // Red: publish without a look at the marks.
  test("a row that was not published before --back stays here until the mark is closed", async () => {
    const sent: string[] = [];
    let network = false;
    const w = await world({
      publish: async (e) => {
        if (!network) throw new Error("no network");
        sent.push(...e.map((x) => x.id));
        return { published: e.map((x) => x.id), refused: [] };
      },
    });
    expect(await edgeOnce(w.ahead)).toBe("pass");
    expect(w.logs()).toContain("gated-builds publish failed, next run retries: Error: no network");
    network = true;
    await goBack(w.deps, { ...word, folder: OLD });
    resetMustRead();
    await publishPending(w.deps);
    expect(sent).toEqual([]);
    expect(mustReadText()).toContain(
      "!! gated-builds row(s) edge-c893e3633 NOT published: c893e3633",
    );
    await forwardAgain(w.deps, { ...word, commit: "c893e3633" });
    await publishPending(w.deps);
    expect(sent).toEqual(["edge-c893e3633"]);
  });

  // Red: hold only a build that would move `current`.
  test("a rejudge of a build that is behind `current` is held too: its pass would write a row", async () => {
    const w = await world();
    await goBack(w.deps, { ...word, folder: OLD });
    expect(await edgeOnce(w.ahead)).toBe("held");
    expect(await updateOnce(w.deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(await edgeRejudge(w.deps, "c893e3633")).toBe("held"); // w.deps: upstream says "behind"
    expect(existsSync(at("gated-builds.jsonl"))).toBe(false);
  });

  // Red: append without the check of the last newline.
  test("a list repaired by hand without its last newline still takes the next line", async () => {
    const w = await world();
    await goBack(w.deps, { ...word, folder: OLD });
    await writeFile(at("left-builds.jsonl"), (await marks()).trimEnd());
    await forwardAgain(w.deps, { ...word, commit: "91253f2d6" });
    expect(await openMarks(root)).toEqual([]);
    expect((await marks()).trim().split("\n").length).toBe(2);
  });

  // Red: say it with no release waiting.
  test("with no new release, an open mark says nothing about releases", async () => {
    const w = await world({ tags: ["v3.0.0-alpha.2"] });
    await goBack(w.deps, { ...word, folder: OLD });
    expect(await updateOnce(w.ahead)).toEqual([]);
    expect(w.logs()).not.toContain("WAITS");
  });

  // Red: drop the hold in gateOne, or read the marks only for the edge.
  test("while the mark is open, edge, daily, --main and a rejudge are gated and held; after --forward-again a rejudge moves", async () => {
    const w = await world();
    await goBack(w.deps, { ...word, folder: OLD });
    resetMustRead();
    expect(await edgeOnce(w.ahead)).toBe("held");
    expect(existsSync(at("held/edge-c893e3633/al-runner"))).toBe(true);
    expect(w.logs()).toContain(
      "HELD by the marks of `--back`: current not moved, no .gated, no row",
    );
    expect(mustReadText()).toContain(
      "!! it passed and is HELD, `current` stays: 91253f2d6 was left",
    );
    await rm(at("edge.last-seen"));
    expect((await dailyOnce({ ...w.ahead, listReleases: async () => [] })).edge).toBe("held");
    await mkdir(at("build"));
    await writeFile(at("build/al-runner"), "mainbin");
    expect(await mainOnce(w.ahead, at("build/al-runner"))).toBe("held");

    // The way out as the hold line prints it.
    const regated = async (regateAt: string) =>
      expect(await updateOnce(w.deps, { regateAt })).toEqual(["pass"]);
    await regated(FIXED_COMMIT);
    expect(await edgeRejudge(w.ahead, "c893e3633")).toBe("held");
    expect(await current()).toBe(at(OLD));
    expect(existsSync(at("gated-builds.jsonl"))).toBe(false);

    await forwardAgain(w.deps, { ...word, commit: "91253f2d6" });
    expect(await current()).toBe(at(OLD));
    await regated(REGATE_COMMIT);
    expect(await edgeRejudge(w.ahead, "c893e3633")).toBe("pass");
    expect(await current()).toBe(at(EDGE_DIR));
  });

  // Red: hold the re-gate of `current` too.
  test("a re-gate of the older build itself is not held by the mark", async () => {
    const w = await world();
    await goBack(w.deps, { ...word, folder: OLD });
    expect(await updateOnce(w.deps, { regateAt: REGATE_COMMIT })).toEqual(["pass"]);
    expect(await current()).toBe(at(OLD));
  });

  // Red: let one close end every mark, or move when only the newest is closed.
  test("back twice: --forward-again closes the one it names; nothing moves until none is open", async () => {
    const w = await world();
    await goBack(w.deps, { ...word, folder: OLD });
    await goBack(w.deps, { ...word, folder: OLDER });
    expect((await openMarks(root)).map((m) => m.left)).toEqual(["91253f2d6", "aaaaaaaaa"]);
    await expect(forwardAgain(w.deps, { ...word, commit: "bbbbbbbbb" })).rejects.toThrow(
      'no open mark for "bbbbbbbbb"; open: 91253f2d6, aaaaaaaaa',
    );
    await forwardAgain(w.deps, { ...word, commit: "aaaaaaaaa" });
    expect(await edgeOnce(w.ahead)).toBe("held");
    await forwardAgain(w.deps, { ...word, commit: "91253f2d6" });
    await rm(at("edge.last-seen"));
    expect(await edgeOnce(w.ahead)).toBe("pass");
    expect(await current()).toBe(at(EDGE_DIR));
  });

  // Red: read a broken list as "no mark".
  test("a broken list of marks holds every build", async () => {
    for (const bad of [
      "not json\n",
      "{}\n",
      '{"closes":"abc","reason":"r","answer":"a","at":"t"}\n',
    ]) {
      const w = await world();
      await writeFile(at("left-builds.jsonl"), bad);
      expect(await edgeOnce(w.ahead)).toBe("held");
      expect(await current()).toBe(at(NOW));
      expect(mustReadText()).toContain("the list of left builds is unreadable");
    }
  });
});

linuxOnly("PR-255: --main", () => {
  const ROOT_PIN = "alpha.12-d4bc8d3a5";
  const MAIN_V = "al-runner 3.0.0-alpha.14+main.20261120 (9835579c6)";
  const MAIN_DIR = "main-9835579c6";
  const OLD_EDGE = "edge-4ebfe7913-4ebfe7913";
  const OLD_GATED = JSON.stringify({
    version: "al-runner 3.0.0-alpha.14+edge.20261115 (4ebfe7913)",
    binarySha256: sha("edgebin"),
    lethalCommit: GATED_COMMIT,
    readingsFrom: ROOT_PIN,
  });
  /** `current` is an edge build with a hand pin; the main binary sits outside the build folders. */
  async function setupEdge(): Promise<string> {
    await setup();
    const dir = join(root, OLD_EDGE);
    await mkdir(dir);
    await writeFile(join(dir, "al-runner"), "edgebin");
    await writeFile(join(dir, ".gated"), OLD_GATED);
    await rm(join(root, "current"));
    await symlink(dir, join(root, "current"));
    const bin = join(root, "build", "al-runner");
    await mkdir(dirname(bin));
    await writeFile(bin, "mainbin");
    return bin;
  }
  /** Every path under `root` with its bytes (a link: its target). */
  async function tree(dir = root): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) out[p] = `-> ${await readlink(p)}`;
      else if (e.isDirectory()) Object.assign(out, await tree(p));
      else out[p] = await readFile(p, "utf8");
    }
    return out;
  }
  const ledger = async () =>
    existsSync(join(root, "gated-builds.jsonl"))
      ? (await readFile(join(root, "gated-builds.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
      : [];
  const mainFake = (o: Parameters<typeof fake>[0] = {}) =>
    fake({ outcome: "pass", pinApplied: ROOT_PIN, realSha: true, version: MAIN_V, ...o });

  test("refusals: an edge, a release, a main line with no commit or a short date are refused by name; nothing written, no gate", async () => {
    for (const version of [
      "al-runner 3.0.0-alpha.14+edge.20261120 (9835579c6)",
      "al-runner 3.0.0-alpha.14 (abc1234)",
      "al-runner 3.0.0-alpha.14+main.20261120",
      "al-runner 3.0.0-alpha.14+main.2026112 (9835579c6)",
    ]) {
      const bin = await setupEdge();
      const before = await tree();
      const { deps, seen } = mainFake({ version });
      await expect(mainOnce(deps, bin), version).rejects.toThrow(
        /al-runner-v3-main-refused: .*not an upstream main build/,
      );
      expect(seen.gates).toEqual([]);
      expect(await tree()).toEqual(before);
    }
  });

  // Red: hold only on the edge path.
  test("R1577: a --main build without SC and EM is held too", async () => {
    const bin = await setupEdge();
    const before = await current();
    expect(await mainOnce({ ...mainFake().deps, readingsDecide: true }, bin)).toBe("held");
    expect(await current()).toBe(before);
    expect(existsSync(join(root, MAIN_DIR))).toBe(false);
    expect(await ledger()).toEqual([]);
  });

  test("a pass writes main-<commit>/, a ledger row main-<commit> on track main, moves current forward; the old edge folder is byte-identical", async () => {
    const bin = await setupEdge();
    const oldEdge = await tree(join(root, OLD_EDGE));
    const { deps, seen } = mainFake();
    const order: string[] = [];
    deps.commitOrder = async (b, h) => {
      order.push(`${b}..${h}`);
      return "ahead";
    };
    expect(await mainOnce(deps, bin)).toBe("pass");
    expect(order).toEqual(["4ebfe7913..9835579c6"]);
    expect(seen.gates).toEqual([GATED_COMMIT]);
    expect(seen.envs[0]?.LETHAL_V3_PIN_FROM).toBe(ROOT_PIN);
    expect(await readFile(join(root, MAIN_DIR, "al-runner"), "utf8")).toBe("mainbin");
    const g = JSON.parse(await readFile(join(root, MAIN_DIR, ".gated"), "utf8"));
    expect(g).toMatchObject({
      version: MAIN_V,
      binarySha256: sha("mainbin"),
      readingsFrom: ROOT_PIN,
    });
    const [r, ...more] = await ledger();
    expect(more).toEqual([]);
    expect(r).toMatchObject({ id: MAIN_DIR, track: "main", version: MAIN_V });
    expect("tag" in r).toBe(false);
    expect(seen.published).toEqual([MAIN_DIR]);
    expect(await current()).toBe(join(root, MAIN_DIR));
    expect(await tree(join(root, OLD_EDGE))).toEqual(oldEdge);
    expect(await readFile(join(root, OLD_EDGE, ".gated"), "utf8")).toBe(OLD_GATED);
    expect(existsSync(join(root, "rejudge"))).toBe(false);
  });

  test("review HIGH, the real shape: a pass on the build's OWN hand pin (root plus o1.partnerLoginRefusal) writes that pin into .gated and the ledger row, with that pin's digest", async () => {
    const bin = await setupEdge();
    const candPin = pr236CandidatePin(ROOT_PIN, MAIN_V, sha("mainbin"), { id: "main-cand" });
    const m = mainFake({ pinApplied: candPin.id, pinDigest: v3ReadingsDigest(candPin) });
    const deps = { ...m.deps, handPin: pinLookup(candPin) };
    expect(await mainOnce(deps, bin)).toBe("pass");
    const g = JSON.parse(await readFile(join(root, MAIN_DIR, ".gated"), "utf8"));
    expect(g.readingsFrom).toBe("main-cand");
    const [r, ...more] = await ledger();
    expect(more).toEqual([]);
    expect(r).toMatchObject({
      id: MAIN_DIR,
      track: "main",
      readingsFrom: "main-cand",
      readingsDigest: v3ReadingsDigest(candPin),
    });
    expect(r.readingsDigest).not.toBe(digestOfPin(ROOT_PIN));
    expect(await current()).toBe(join(root, MAIN_DIR));
  });

  test("review MED: a second --main of a commit that has passed (its folder exists) is refused by name; nothing written, no gate", async () => {
    const bin = await setupEdge();
    await mkdir(join(root, MAIN_DIR));
    await writeFile(join(root, MAIN_DIR, "al-runner"), "mainbin");
    const before = await tree();
    const { deps, seen } = mainFake();
    await expect(mainOnce(deps, bin)).rejects.toThrow(
      /al-runner-v3-main-refused: .*main-9835579c6 exists: main 9835579c6 has passed already/,
    );
    expect(seen.gates).toEqual([]);
    expect(await tree()).toEqual(before);
  });

  test("behind or diverged: no gate, no folder, no row, current stays", async () => {
    for (const order of ["behind", "diverged"] as const) {
      const bin = await setupEdge();
      const { deps, seen } = mainFake({ order });
      expect(await mainOnce(deps, bin)).toBe("not-ahead");
      expect(seen.gates).toEqual([]);
      expect(existsSync(join(root, MAIN_DIR))).toBe(false);
      expect(await ledger()).toEqual([]);
      expect(await current()).toBe(join(root, OLD_EDGE));
      expect(seen.logs.join("\n")).toContain("current never moves backwards");
    }
  });

  test("in use: the pass is installed and its row written, current is deferred", async () => {
    const bin = await setupEdge();
    const { deps, seen } = mainFake({ inUse: true });
    expect(await mainOnce(deps, bin)).toBe("pass");
    expect(existsSync(join(root, MAIN_DIR, ".gated"))).toBe(true);
    expect((await ledger()).map((r) => r.id)).toEqual([MAIN_DIR]);
    expect(await current()).toBe(join(root, OLD_EDGE));
    expect(seen.logs.join("\n")).toContain("deferred: in use");
  });

  test("a gate-fail goes to failed/main-<commit>@<commit>, a held to held/main-<commit>; current stays", async () => {
    let bin = await setupEdge();
    expect(await mainOnce(mainFake({ outcome: "gate-fail" }).deps, bin)).toBe("gate-fail");
    expect(existsSync(join(failedAt(MAIN_DIR), "al-runner"))).toBe(true);
    expect(await current()).toBe(join(root, OLD_EDGE));
    bin = await setupEdge();
    expect(await mainOnce(mainFake({ outcome: "held" }).deps, bin)).toBe("held");
    expect(existsSync(join(root, "held", MAIN_DIR, "al-runner"))).toBe(true);
    expect(await current()).toBe(join(root, OLD_EDGE));
  });

  test("after a main current, edge (behind it) and the daily run never move current or gate a main build", async () => {
    const bin = await setupEdge();
    expect(await mainOnce(mainFake().deps, bin)).toBe("pass");
    const order: string[] = [];
    const version = "al-runner 3.0.0-alpha.13+edge.20261118 (4ebfe7913)";
    const e = edgeOf({ outcome: "pass", pinApplied: ROOT_PIN, version }, "4ebfe7913");
    e.deps.commitOrder = async (b, h) => {
      order.push(`${b}..${h}`);
      return "behind";
    };
    expect(await edgeOnce(e.deps)).toBe("skipped");
    const d = edgeOf(
      { outcome: "pass", pinApplied: ROOT_PIN, version, tags: ["edge", "v3.0.0-alpha.2"] },
      "4ebfe7913",
    );
    d.deps.commitOrder = e.deps.commitOrder;
    expect(await dailyOnce(d.deps)).toEqual({ edge: "skipped", releases: [] });
    expect(order[0]?.startsWith("9835579c6..")).toBe(true);
    expect([...e.seen.gates, ...d.seen.gates]).toEqual([]);
    expect(await current()).toBe(join(root, MAIN_DIR));
  });

  test("custody: bytes that change after the sha was taken are refused at the gate; nothing installed", async () => {
    const bin = await setupEdge();
    const { deps, seen } = mainFake();
    deps.heavyJobs = async () => {
      await writeFile(bin, "swapped");
      return 0;
    };
    await expect(mainOnce(deps, bin)).rejects.toThrow(/not the custody-checked/);
    expect(seen.gates).toEqual([]);
    expect(existsSync(join(root, MAIN_DIR))).toBe(false);
    expect(await current()).toBe(join(root, OLD_EDGE));
  });

  test("the lock: a held .gate.lock skips the run, gates nothing", async () => {
    const bin = await setupEdge();
    await writeFile(join(root, ".gate.lock"), JSON.stringify({ pid: otherPid(), startedAt: "t" }));
    const { deps, seen } = mainFake({
      procs: { [otherPid()]: "bun scripts/al-runner-v3-update.ts" },
    });
    expect(await mainOnce(deps, bin)).toBe("skipped");
    expect(seen.gates).toEqual([]);
  });
});

describe("R814: publishToMaster, on real git repositories", () => {
  /** Master's hand pins, as `--pin-digests` reports them. */
  const digestsOf = async () => ({ "root-pin": sha("d") });
  /** R1208: master's reader tests, green. */
  const readerTestsOf = async () => {};
  const row = (id: string, from = "root-pin") => ({
    id,
    track: "edge",
    version: `al-runner 3.0.0 (${id})`,
    binarySha256: sha(id),
    readingsFrom: from,
    readingsDigest: sha("d"),
    lethalCommit: "a".repeat(40),
    gatedAt: "2026-11-05T00:00:00Z",
  });
  const git = (cwd: string, ...a: string[]) => {
    const r = Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  let top = "";
  afterEach(async () => {
    if (top !== "") await rm(top, { recursive: true, force: true });
    top = "";
  });
  /** A bare origin with master, the data file and a pin file; a clone; and the worktree path. */
  async function repos() {
    top = await mkdtemp(join(tmpdir(), "lethal-r814-git-"));
    const origin = join(top, "origin.git");
    const clone = join(top, "clone");
    git(top, "init", "-q", "--bare", "-b", "master", origin);
    git(top, "clone", "-q", origin, clone);
    git(clone, "config", "user.email", "t@example.invalid");
    git(clone, "config", "user.name", "t");
    await mkdir(dirname(join(clone, GATED_BUILDS_FILE)), { recursive: true });
    await writeFile(join(clone, GATED_BUILDS_FILE), "[]\n");
    await writeFile(
      join(clone, "packages/runner/src/al-runner-v3-pins.ts"),
      '  {\n    id: "root-pin",\n  },\n',
    );
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "init");
    git(clone, "branch", "-M", "master");
    git(clone, "push", "-q", "origin", "master");
    return { origin, clone, worktree: join(top, "pins") };
  }
  const onMaster = (clone: string) => {
    git(clone, "fetch", "-q", "origin");
    return JSON.parse(git(clone, "show", `origin/master:${GATED_BUILDS_FILE}`)).map(
      (e: { id: string }) => e.id,
    );
  };

  test("adds the row in one [skip ci] commit touching only the file; a second run adds nothing", async () => {
    const { clone, worktree } = await repos();
    const e = row("b") as unknown as GatedBuildEntry;
    const o = { repo: clone, worktree, digestsOf, readerTestsOf };
    expect(await publishToMaster([e], o)).toEqual({ published: ["b"], refused: [] });
    expect(onMaster(clone)).toEqual(["b"]);
    expect(git(clone, "log", "-1", "--format=%s", "origin/master")).toContain("[skip ci]");
    expect(git(clone, "show", "--name-only", "--format=", "origin/master")).toBe(GATED_BUILDS_FILE);
    const head = git(clone, "rev-parse", "origin/master");
    expect(await publishToMaster([e], o)).toEqual({ published: ["b"], refused: [] });
    git(clone, "fetch", "-q", "origin");
    expect(git(clone, "rev-parse", "origin/master")).toBe(head);
  });

  test("a row whose hand pin is not on MASTER is refused alone; the good row still lands, sorted", async () => {
    const { clone, worktree } = await repos();
    const bad = row("a", "unmerged-pin") as unknown as GatedBuildEntry;
    const good = row("b") as unknown as GatedBuildEntry;
    const r = await publishToMaster([bad, good], {
      repo: clone,
      worktree,
      digestsOf,
      readerTestsOf,
    });
    expect(r.published).toEqual(["b"]);
    expect(r.refused.map((x) => x.id)).toEqual(["a"]);
    expect(r.refused[0]?.why).toContain("is no hand pin");
    expect(onMaster(clone)).toEqual(["b"]);
  });

  test("a row gated by a pin that differs on master is refused alone, so master's test stays green", async () => {
    const { clone, worktree } = await repos();
    const stale = {
      ...row("a"),
      readingsDigest: sha("an older pin"),
    } as unknown as GatedBuildEntry;
    const good = row("b") as unknown as GatedBuildEntry;
    const r = await publishToMaster([stale, good], {
      repo: clone,
      worktree,
      digestsOf,
      readerTestsOf,
    });
    expect(r.published).toEqual(["b"]);
    expect(r.refused[0]?.why).toContain("is not the pin a was gated by");
    expect(onMaster(clone)).toEqual(["b"]);
  });

  test("--pin-digests prints every hand pin's digest, this checkout's", () => {
    const p = Bun.spawnSync(["bun", "scripts/al-runner-v3-update.ts", "--pin-digests"], {
      cwd: dirname(import.meta.dir),
      stdout: "pipe",
    });
    expect(p.exitCode).toBe(0);
    expect(JSON.parse(p.stdout.toString())).toEqual(pinDigests());
  });

  /** Origin refuses a push while its counter is under `rejects`; the file holds the tries seen. */
  async function rejectPushes(origin: string, rejects: number): Promise<string> {
    const count = join(top, "pushes");
    await writeFile(count, "0");
    const hook = join(origin, "hooks", "pre-receive");
    await writeFile(
      hook,
      `#!/bin/sh\nn=$(cat "${count}")\necho $((n + 1)) > "${count}"\n[ "$n" -ge ${rejects} ]\n`,
    );
    await chmod(hook, 0o755);
    return count;
  }

  test("a rejected push fetches again and retries, and the row lands", async () => {
    const { origin, clone, worktree } = await repos();
    const count = await rejectPushes(origin, 2);
    const r = await publishToMaster([row("b") as unknown as GatedBuildEntry], {
      repo: clone,
      worktree,
      digestsOf,
      readerTestsOf,
    });
    expect(r.published).toEqual(["b"]);
    expect(onMaster(clone)).toEqual(["b"]);
    expect((await readFile(count, "utf8")).trim()).toBe("3");
  });

  test("three rejected pushes throw, so the next run retries; nothing lands", async () => {
    const { origin, clone, worktree } = await repos();
    const count = await rejectPushes(origin, 99);
    await expect(
      publishToMaster([row("b") as unknown as GatedBuildEntry], {
        repo: clone,
        worktree,
        digestsOf,
        readerTestsOf,
      }),
    ).rejects.toThrow();
    expect((await readFile(count, "utf8")).trim()).toBe("3");
    expect(onMaster(clone)).toEqual([]);
  });

  test("a lane's commit already on master is built on, never overwritten", async () => {
    const { clone, worktree } = await repos();
    await publishToMaster([row("b") as unknown as GatedBuildEntry], {
      repo: clone,
      worktree,
      digestsOf,
      readerTestsOf,
    });
    const other = join(top, "other");
    git(top, "clone", "-q", join(top, "origin.git"), other);
    git(other, "config", "user.email", "t@example.invalid");
    git(other, "config", "user.name", "t");
    await writeFile(join(other, "lane.txt"), "a lane's commit");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "lane");
    git(other, "push", "-q", "origin", "HEAD:master");
    const laneHead = git(other, "rev-parse", "HEAD");
    await publishToMaster([row("c") as unknown as GatedBuildEntry], {
      repo: clone,
      worktree,
      digestsOf,
      readerTestsOf,
    });
    git(clone, "fetch", "-q", "origin");
    expect(git(clone, "merge-base", "--is-ancestor", laneHead, "origin/master")).toBe("");
    expect(onMaster(clone)).toEqual(["b", "c"]);
  });

  test("R1208: the reader tests run on the worktree WITH the new row, before any commit", async () => {
    const { clone, worktree } = await repos();
    const seen: { ids: string[]; head: string }[] = [];
    await publishToMaster([row("b") as unknown as GatedBuildEntry], {
      repo: clone,
      worktree,
      digestsOf,
      readerTestsOf: async (w) => {
        const ids = JSON.parse(await readFile(join(w, GATED_BUILDS_FILE), "utf8")).map(
          (e: { id: string }) => e.id,
        );
        seen.push({ ids, head: git(w, "log", "-1", "--format=%s") });
      },
    });
    expect(seen).toEqual([{ ids: ["b"], head: "init" }]);
    expect(onMaster(clone)).toEqual(["b"]);
  });

  test("R1208: a red reader test refuses by name; nothing is committed or pushed, and no retry runs", async () => {
    const { clone, worktree } = await repos();
    let runs = 0;
    const planted = row("planted") as unknown as GatedBuildEntry;
    const err = await publishToMaster([planted], {
      repo: clone,
      worktree,
      digestsOf,
      readerTestsOf: async () => {
        runs++;
        throw new ReaderTestsRedError("(fail) PR-256 rule 7 > pr256 pin");
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatedBuildsReaderTestsError);
    expect(String(err)).toContain("row(s) planted");
    expect(String(err)).toContain("(fail) PR-256 rule 7 > pr256 pin");
    expect(runs).toBe(1);
    expect(onMaster(clone)).toEqual([]);
    expect(git(worktree, "log", "-1", "--format=%s")).toBe("init");
  });

  test("R1208: a setup failure (not a red test) propagates as itself, never blamed on the row; nothing pushed", async () => {
    const { clone, worktree } = await repos();
    const err = await publishToMaster([row("b") as unknown as GatedBuildEntry], {
      repo: clone,
      worktree,
      digestsOf,
      readerTestsOf: async () => {
        throw new Error("bun scripts/build-native-parser.ts: exit 1: LLVM_BIN not set");
      },
    }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(GatedBuildsReaderTestsError);
    expect(String(err)).toBe("Error: bun scripts/build-native-parser.ts: exit 1: LLVM_BIN not set");
    expect(onMaster(clone)).toEqual([]);
  });

  test("R1208: no reader run when every row is already on master (nothing to commit)", async () => {
    const { clone, worktree } = await repos();
    const e = row("b") as unknown as GatedBuildEntry;
    await publishToMaster([e], { repo: clone, worktree, digestsOf, readerTestsOf });
    let runs = 0;
    const r = await publishToMaster([e], {
      repo: clone,
      worktree,
      digestsOf,
      readerTestsOf: async () => {
        runs++;
      },
    });
    expect(r).toEqual({ published: ["b"], refused: [] });
    expect(runs).toBe(0);
  });
});

describe("R814: pinFromAt", () => {
  test("the literal it looks for is in the pin module", async () => {
    const src = await readFile(
      join(import.meta.dir, "../packages/runner/src/al-runner-v3-pin.ts"),
      "utf8",
    );
    expect(src).toContain('export const V3_PIN_FROM_ENV = "LETHAL_V3_PIN_FROM"');
  });
});

// PR-236: hand pins for one candidate's exact bytes, made from a real root pin. They reach `gateOne` and `readReceipt`
// only through the `handPin` seam (`pinLookup`), never by changing the shared pin table other tests read.
const PR236_REFUSAL = {
  text: "refused after OnAfterLogin",
  issue: "#8239",
  evidence: "PR-236 test",
};
function pr236RootPin(id: string): V3BuildPin {
  const p = handV3Pin(id);
  if (p === undefined || p.o1 === undefined) throw new Error(`no root pin ${id} with o1`);
  return p;
}
/** The root pin's readings, the candidate's version and bytes, plus o1.partnerLoginRefusal. */
function pr236CandidatePin(
  rootId: string,
  version: string,
  binarySha256: string,
  over: Partial<V3BuildPin> = {},
): V3BuildPin {
  const r = pr236RootPin(rootId);
  const o1 = r.o1 ?? { cdoWorkDate: "", issue: "", evidence: "" };
  return {
    ...r,
    id: "pr236-cand",
    version,
    binarySha256,
    o1: { ...o1, partnerLoginRefusal: PR236_REFUSAL },
    ...over,
  };
}
/** The real pin table plus `p`, as a `UpdateDeps.handPin`; the table itself is never touched. */
const pinLookup =
  (p: V3BuildPin) =>
  (id: string): V3BuildPin | undefined =>
    id === p.id ? p : handV3Pin(id);

describe("PR-236: privatePinRefusal", () => {
  const ROOT = "alpha.12-d4bc8d3a5";
  const V = "al-runner 3.0.0-alpha.3 (c893e3633)";
  const S = sha("alpha3");
  const cand = (over: Partial<V3BuildPin> = {}) => pr236CandidatePin(ROOT, V, S, over);
  const refusal = (p: V3BuildPin | undefined, id = "pr236-cand") =>
    privatePinRefusal(id, p, pr236RootPin(ROOT), V, S);

  test("the root's readings plus o1.partnerLoginRefusal, for the candidate's exact bytes: accepted", () => {
    expect(refusal(cand())).toBeUndefined();
  });
  test("key order alone is no difference (o1's keys written in reverse)", () => {
    const o1 = cand().o1;
    if (o1 === undefined) throw new Error("the candidate pin has no o1");
    const reversed = Object.fromEntries(Object.entries(o1).reverse()) as NonNullable<
      V3BuildPin["o1"]
    >;
    expect(Object.keys(reversed)).toEqual(Object.keys(o1).reverse());
    expect(refusal(cand({ o1: reversed }))).toBeUndefined();
  });
  test("one other reading changed (legT's total): refused", () => {
    const r = pr236RootPin(ROOT);
    expect(refusal(cand({ legT: { ...r.legT, total: r.legT.total + 1 } }))).toMatch(
      /readings, less o1\.partnerLoginRefusal, differ from alpha\.12-d4bc8d3a5's/,
    );
  });
  test("canonical at EVERY level: a key-order difference two levels down (legT.counts) passes; a value difference there refuses", () => {
    const r = pr236RootPin(ROOT);
    const counts = r.legT.counts;
    const reversed = Object.fromEntries(Object.entries(counts).reverse()) as typeof counts;
    expect(Object.keys(reversed)).toEqual(Object.keys(counts).reverse());
    expect(Object.keys(reversed).length).toBeGreaterThan(1);
    expect(refusal(cand({ legT: { ...r.legT, counts: reversed } }))).toBeUndefined();
    expect(
      refusal(cand({ legT: { ...r.legT, counts: { ...counts, killed: counts.killed + 1 } } })),
    ).toMatch(/differ from/);
  });
  test("a field missing compared with the root (xb): refused", () => {
    const { xb: _xb, ...rest } = cand();
    expect(refusal(rest as V3BuildPin)).toMatch(/differ from/);
  });
  test("another binary's sha256, or another version: refused", () => {
    expect(refusal(cand({ binarySha256: sha("other") }))).toMatch(/not the candidate's/);
    expect(refusal(cand({ version: "al-runner 3.0.0-alpha.4 (c893e3633)" }))).toMatch(
      /not the candidate's/,
    );
  });
  test("no o1.partnerLoginRefusal (the root's o1 as it is, another id): refused", () => {
    const rootO1 = pr236RootPin(ROOT).o1;
    if (rootO1 === undefined) throw new Error("the root pin has no o1");
    expect(refusal(cand({ o1: rootO1 }))).toMatch(/carries no o1\.partnerLoginRefusal/);
  });
  test("no pin applied, or a pin this checkout does not have: refused", () => {
    expect(privatePinRefusal(undefined, undefined, pr236RootPin(ROOT), V, S)).toBe(
      "no pin applied",
    );
    expect(refusal(undefined, "nope")).toMatch(/no hand pin nope/);
  });
  test("no root pin to compare with: refused", () => {
    expect(privatePinRefusal("pr236-cand", cand(), undefined, V, S)).toMatch(/no root pin/);
  });
});

// PR-635 amendment 5: the real table entry (main-10dd50ecb against main-ef9f6a222), and each condition failing alone.
describe("PR-635 amendment 5: privatePinRefusal with a pre-committed pin delta", () => {
  const ID = "main-10dd50ecb";
  const pin = handV3Pin(ID);
  const root = handV3Pin("main-ef9f6a222");
  const entry = PRIVATE_PIN_DELTAS[ID];
  if (pin === undefined || root === undefined || entry === undefined)
    throw new Error("pin, root or delta missing");
  const PINNED =
    "C: pinned: refusal-cascade = gone (https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/10150)";
  const refusal = (
    p: V3BuildPin = pin,
    d: Partial<{ entry: PrivatePinDelta; ancestor: boolean; receiptLines: string[] }> = {},
  ) =>
    privatePinRefusal(ID, p, root, pin.version, pin.binarySha256, {
      entry,
      ancestor: true,
      receiptLines: ["C: pinned: sleep-is-noop = gone (as BC)", PINNED],
      ...d,
    });

  test("the s4 receipt's shape: pre-committed, an ancestor, read as pinned, the root otherwise: accepted", () => {
    expect(refusal()).toBeUndefined();
  });
  test("without the delta it is refused as before (the s4 infra-fail text)", () => {
    expect(privatePinRefusal(ID, pin, root, pin.version, pin.binarySha256)).toBe(
      `pin ${ID} carries no o1.partnerLoginRefusal`,
    );
  });
  test("a pre-commitment that is not an ancestor of the run's commit: refused", () => {
    expect(refusal(pin, { ancestor: false })).toMatch(/is not an ancestor of the run's commit/);
  });
  test("the listed fact not read as pinned by this receipt (absent, or a pin-mismatch line): refused", () => {
    expect(refusal(pin, { receiptLines: [] })).toMatch(/refusal-cascade not read as pinned/);
    expect(
      refusal(pin, { receiptLines: ["C: pin-mismatch: refusal-cascade: pinned gone, read gone"] }),
    ).toMatch(/not read as pinned/);
  });
  test("an extra reading the entry does not list (legT, or another leg C fact): refused", () => {
    expect(refusal({ ...pin, legT: { ...pin.legT, total: pin.legT.total + 1 } })).toMatch(
      /less its pre-committed leg C reading\(s\) refusal-cascade, differ from main-ef9f6a222's/,
    );
    const other = pin.legC["refusal-cascade"];
    if (other === undefined) throw new Error("no refusal-cascade");
    expect(refusal({ ...pin, legC: { ...pin.legC, "sleep-is-noop": other } })).toMatch(
      /differ from/,
    );
  });
  test("a delta against another root: refused", () => {
    expect(refusal(pin, { entry: { ...entry, root: "main-ccd0f823d" } })).toMatch(
      /delta is against main-ccd0f823d, not main-ef9f6a222/,
    );
  });
  test("PR-236's partner-login pin is still accepted, delta or not", () => {
    const ROOT = "alpha.12-d4bc8d3a5";
    const V = "al-runner 3.0.0-alpha.3 (c893e3633)";
    const S = sha("alpha3");
    const c = pr236CandidatePin(ROOT, V, S);
    expect(privatePinRefusal(c.id, c, pr236RootPin(ROOT), V, S)).toBeUndefined();
    expect(
      privatePinRefusal(c.id, c, pr236RootPin(ROOT), V, S, {
        entry,
        ancestor: false,
        receiptLines: [],
      }),
    ).toBeUndefined();
  });
});

// R859: `--refresh-rows`, with fakes. A row is replaced only on its own gate's pass.
linuxOnly("R859: refreshRows", () => {
  const PIN = "edge-d72d3197d";
  const row = (c: string, over: Record<string, unknown> = {}) => ({
    id: `edge-${c}`,
    track: "edge",
    version: `al-runner 3.0.0-alpha.13+edge.20261106 (${c})`,
    binarySha256: sha(`bin-${c}`),
    readingsFrom: PIN,
    readingsDigest: "0".repeat(64),
    lethalCommit: GATED_COMMIT,
    gatedAt: "2026-11-06T07:56:28.135Z",
    ...over,
  });
  /** A root with `current`, two kept binaries and a manifest of two rows (A and B). */
  async function world(over: Record<string, unknown> = {}, keep = ["aaaaaaaaa", "bbbbbbbbb"]) {
    await setup();
    for (const c of keep) {
      await mkdir(join(root, `edge-${c}-${c}`), { recursive: true });
      await writeFile(join(root, `edge-${c}-${c}`, "al-runner"), `bin-${c}`);
    }
    const manifestPath = join(root, "manifest.json");
    await writeFile(
      manifestPath,
      `${JSON.stringify([row("aaaaaaaaa", over), row("bbbbbbbbb")], null, 2)}\n`,
    );
    return manifestPath;
  }
  const mk = (manifestPath: string, o: Parameters<typeof fake>[0] = {}, dirty = false) => {
    const f = fake({ outcome: "pass", realSha: true, pinApplied: PIN, ...o });
    return { ...f, deps: { ...f.deps, manifestPath, isDirty: async () => dirty } };
  };
  const untouched = async (path: string, before: string) => {
    expect(await readFile(path, "utf8")).toBe(before);
    for (const d of ["failed", "held", "gated-builds.published", "gated-builds.jsonl"])
      expect(existsSync(join(root, d))).toBe(false);
    expect(await current()).toBe(join(root, ALPHA2_DIR));
  };

  test("PR-236: a NON-private refresh whose pass applied a candidate pin (the root's readings plus o1.partnerLoginRefusal) stays infra-fail, with the old message", async () => {
    const p = await world();
    const before = await readFile(p, "utf8");
    const V = "al-runner 3.0.0-alpha.3 (c893e3633)";
    const candPin = pr236CandidatePin(PIN, V, sha("bin-aaaaaaaaa"));
    const m = mk(p, { pinApplied: candPin.id, pinDigest: v3ReadingsDigest(candPin) });
    const deps = { ...m.deps, handPin: pinLookup(candPin) };
    expect(await refreshRows(deps, ["edge-aaaaaaaaa"])).toEqual(["infra-fail"]);
    const log = m.seen.logs.join("\n");
    expect(log).toMatch(/infra-fail: a pass that applied pin pr236-cand, not edge-d72d3197d$/m);
    expect(log).not.toMatch(/PR-236/);
    expect(await readFile(p, "utf8")).toBe(before);
  });

  // Red: keep sidecarFacts in refreshRows' strip-list destructure (the old reading would survive under a new lethalCommit).
  test("PR-676: a refresh drops the old row's sidecarFacts and runs no leg SC", async () => {
    const p = await world({ sidecarFacts: { "entry-no-cross-sidecar-static": "matches" } });
    let calls = 0;
    const { deps } = mk(p);
    const withSc = {
      ...deps,
      sidecarFact: async () => {
        calls++;
        return { verdict: "matches", measured: "" };
      },
    };
    expect(await refreshRows(withSc, ["edge-aaaaaaaaa"])).toEqual(["pass"]);
    const [a] = JSON.parse(await readFile(p, "utf8"));
    expect("sidecarFacts" in a).toBe(false);
    expect(calls).toBe(0);
  });

  // PR-679. Red: keep echoDropFacts in refreshRows' strip-list destructure (the old reading would survive under a new lethalCommit).
  describe("PR-679: a refresh", () => {
    test("drops the old row's echoDropFacts, even when its receipt passes ED, and runs no leg ED", async () => {
      const p = await world({ echoDropFacts: { "echo-drop-leg": "matches" } });
      const { deps } = mk(p, { legs: { ...legsFor("pass"), ED: "pass" }, edMeasured: true });
      expect(await refreshRows(deps, ["edge-aaaaaaaaa"])).toEqual(["pass"]);
      const [a] = JSON.parse(await readFile(p, "utf8"));
      expect("echoDropFacts" in a).toBe(false);
    });

    // PR-680. Red: keep echoDropSidecarSha or one of the folder fields in the strip-list destructure.
    test("PR-680: drops the old row's echo-drop:* keys, echoDropSidecarSha and the folder fields, and runs no leg EM", async () => {
      const p = await world({
        echoDropFacts: { "echo-drop-leg": "matches", "echo-drop:sidecar": "matches" },
        echoDropSidecarSha: sha("sidecar"),
        echoDropAssemblyDirsSha: sha("dirs"),
        echoDropAssemblyHash: sha("listing"),
        echoDropAssemblyFiles: 3,
        echoDropRequests: 600,
        echoDropPool: 4,
        echoDropConfigSha: sha("config"),
      });
      let calls = 0;
      const { deps } = mk(p, { legs: { ...legsFor("pass"), ED: "pass" }, edMeasured: true });
      const withEm = {
        ...deps,
        echoModeFacts: async () => {
          calls++;
        },
      };
      expect(await refreshRows(withEm, ["edge-aaaaaaaaa"])).toEqual(["pass"]);
      const [a] = JSON.parse(await readFile(p, "utf8"));
      expect("echoDropFacts" in a).toBe(false);
      expect("echoDropSidecarSha" in a).toBe(false);
      for (const k of [
        "echoDropAssemblyDirsSha", // Red: keep the dirs sha in the strip-list destructure
        "echoDropAssemblyHash",
        "echoDropAssemblyFiles",
        "echoDropRequests",
        "echoDropPool", // Red: keep echoDropPool in the strip-list destructure
        "echoDropConfigSha", // Red: keep the config sha in the strip-list destructure
      ])
        expect(k in a).toBe(false);
      expect(calls).toBe(0);
    });
  });

  test("PR-117 (M-1): a refresh drops the old row's batchFacts when its receipt does not qualify, and writes this gate's when it does", async () => {
    const OLD = Object.fromEntries(V3_CAPABILITY_FACTS.map((n) => [n, "matches"]));
    const NEW = { ...OLD, "batch-lane-hint-only": "unmeasurable" };
    const p = await world({ batchFacts: OLD });
    const { deps } = mk(p, {
      ancestor: () => false,
      batchFacts: NEW,
      dbmBatched: false,
      legs: { ...legsFor("pass"), DBM: "pass" },
    });
    expect(await refreshRows(deps, ["edge-aaaaaaaaa"])).toEqual(["pass"]);
    const [a] = JSON.parse(await readFile(p, "utf8"));
    expect("batchFacts" in a).toBe(false);
    const p2 = await world({ batchFacts: OLD });
    const q = mk(p2, {
      ancestor: () => false,
      batchFacts: NEW,
      dbmBatched: true,
      legs: { ...legsFor("pass"), DBM: "pass" },
    });
    expect(await refreshRows(q.deps, ["edge-aaaaaaaaa"])).toEqual(["pass"]);
    const [a2] = JSON.parse(await readFile(p2, "utf8"));
    expect(a2.batchFacts).toEqual(NEW);
  });

  // R1483. Red: return the refreshed row without `shippedRow`.
  test("R1483: a refresh whose gate wrote login-replay ships the row without it; other facts stay", async () => {
    const OLD = Object.fromEntries(V3_CAPABILITY_FACTS.map((n) => [n, "matches"]));
    const p = await world({ batchFacts: OLD });
    const q = mk(p, {
      ancestor: () => false,
      batchFacts: { ...OLD, "login-replay": "matches" },
      dbmBatched: true,
      legs: { ...legsFor("pass"), DBM: "pass" },
    });
    expect(await refreshRows(q.deps, ["edge-aaaaaaaaa"])).toEqual(["pass"]);
    const [a] = JSON.parse(await readFile(p, "utf8"));
    expect(a.batchFacts).toEqual(OLD);
  });

  // R1484 (lethal-code's SHOULD, settled as "write, never hold"). Red: hold a refresh like a candidate.
  test("R1484 I: a refresh of an exposed, unacked row passes (no hold), and the row carries `unacknowledged`", async () => {
    const p = await world();
    const q = mk(p, {
      ancestor: () => false,
      knownPairs: [
        {
          id: "10882",
          present: "a1".repeat(20),
          fixedBy: null,
          issue: "https://example.invalid/10882",
          caveat: "c",
          acks: [],
        },
      ],
      orderOf: () => "ahead",
    });
    expect(await refreshRows(q.deps, ["edge-aaaaaaaaa"])).toEqual(["pass"]);
    const [a] = JSON.parse(await readFile(p, "utf8"));
    expect(a.warnFacts?.["known-pair:10882"]).toBe("unacknowledged");
    expect(q.seen.logs.join("\n")).toContain("written into its refreshed row as unacknowledged");
  });

  test("R-996 (review): a refresh runs no upstream repros", async () => {
    const p = await world({ warnFacts: { "serve-keep-reasons": "differs" } });
    const { deps } = mk(p, {
      ancestor: () => false,
      warnFacts: { "serve-keep-reasons": "matches" },
    });
    const calls: string[][] = [];
    const withRepros = {
      ...deps,
      upstreamRepros: async (candidate: string, cur: string) => {
        calls.push([candidate, cur]);
        return [];
      },
    };
    expect(await refreshRows(withRepros, ["edge-aaaaaaaaa"])).toEqual(["pass"]);
    expect(calls).toEqual([]);
  });

  test("a pass replaces that row's digest and commit, and nothing else; the receipt names it", async () => {
    const p = await world({ warnFacts: { "serve-keep-reasons": "differs" } });
    const before = await readFile(p, "utf8");
    const { deps, seen } = mk(p, {
      ancestor: () => false,
      warnFacts: { "serve-keep-reasons": "matches" },
    });
    expect(await refreshRows(deps, ["edge-aaaaaaaaa"])).toEqual(["pass"]);
    const [a, b] = JSON.parse(await readFile(p, "utf8"));
    // The digest, commit, gatedAt and warnFacts come from THIS gate; nothing else moves.
    expect(a).toEqual(
      row("aaaaaaaaa", {
        readingsDigest: digestOfPin(PIN),
        lethalCommit: FIXED_COMMIT,
        gatedAt: "2026-10-21T00:00:00Z",
        warnFacts: { "serve-keep-reasons": "matches" },
      }),
    );
    expect(b).toEqual(row("bbbbbbbbb"));
    // The second row's text is byte-identical.
    const tail = (t: string) => t.slice(t.indexOf('"id": "edge-bbbbbbbbb"'));
    expect(tail(await readFile(p, "utf8"))).toBe(tail(before));
    expect(seen.gates).toEqual([FIXED_COMMIT]);
    expect(seen.envs[0]?.LETHAL_V3_PIN_FROM).toBe(PIN);
    expect(seen.envs[0]?.LETHAL_ALRUNNER_V3_PATH).toBe(
      join(root, "edge-aaaaaaaaa-aaaaaaaaa", "al-runner"),
    );
    for (const d of ["failed", "held", "gated-builds.published", "gated-builds.jsonl"])
      expect(existsSync(join(root, d))).toBe(false);
    expect(await current()).toBe(join(root, ALPHA2_DIR));
    const rc = JSON.parse(
      await readFile(
        join(root, "refresh", `refresh-edge-aaaaaaaaa@${FIXED_COMMIT}`, "refresh.json"),
        "utf8",
      ),
    );
    expect(rc).toMatchObject({
      binary: join(root, "edge-aaaaaaaaa-aaaaaaaaa", "al-runner"),
      binarySha256: sha("bin-aaaaaaaaa"),
      oldDigest: "0".repeat(64),
      newDigest: digestOfPin(PIN),
      lethalCommit: FIXED_COMMIT,
      outcome: "pass",
    });
    expect(existsSync(join(root, ".gate.lock"))).toBe(false);
  });

  for (const outcome of ["gate-fail", "held", "infra-fail"] as const) {
    test(`a ${outcome} writes nothing`, async () => {
      const p = await world();
      const before = await readFile(p, "utf8");
      const { deps } = mk(p, { outcome });
      expect(await refreshRows(deps, ["edge-aaaaaaaaa", "edge-bbbbbbbbb"])).toEqual([outcome]);
      await untouched(p, before);
    });
  }

  test("a pass that applied another pin is an infra-fail and writes nothing", async () => {
    const p = await world();
    const before = await readFile(p, "utf8");
    const { deps } = mk(p, { pinApplied: "alpha.12-d4bc8d3a5" });
    expect(await refreshRows(deps, ["edge-aaaaaaaaa"])).toEqual(["infra-fail"]);
    await untouched(p, before);
  });

  test("a skipped run (heavy load, or the lock held by a live update) writes nothing and gates nothing", async () => {
    const p = await world();
    const before = await readFile(p, "utf8");
    const busy = mk(p, { heavy: 3 });
    expect(await refreshRows(busy.deps, ["edge-aaaaaaaaa"])).toEqual(["skipped"]);
    await writeFile(
      join(root, ".gate.lock"),
      JSON.stringify({ pid: otherPid(), startedAt: "2026-10-20T00:00:00Z", argv: [] }),
    );
    const held = mk(p, { procs: { [otherPid()]: "bun scripts/al-runner-v3-update.ts --edge" } });
    expect(await refreshRows(held.deps, ["edge-aaaaaaaaa"])).toEqual(["skipped"]);
    expect(busy.seen.gates.length + held.seen.gates.length).toBe(0);
    expect(await readFile(p, "utf8")).toBe(before);
  });

  test("refusals, each by name, before any gate: wrong sha, unknown id, missing binary, no hand pin, dirty, no ids", async () => {
    const cases: [string, () => Promise<[string, boolean, string[]]>, RegExp][] = [
      [
        "sha",
        async () => {
          const p = await world();
          await writeFile(join(root, "edge-aaaaaaaaa-aaaaaaaaa", "al-runner"), "changed");
          return [p, false, ["edge-aaaaaaaaa"]];
        },
        /does not have the row's sha256/,
      ],
      ["unknown", async () => [await world(), false, ["edge-ccccccccc"]], /is not a row/],
      [
        "missing",
        async () => [await world({}, ["bbbbbbbbb"]), false, ["edge-aaaaaaaaa"]],
        /no kept binary/,
      ],
      [
        "pin",
        async () => [await world({ readingsFrom: "nope" }), false, ["edge-aaaaaaaaa"]],
        /no hand pin/,
      ],
      [
        "frozen",
        async () => [
          await world({ readingsFrom: "edge-d72d3197d-frozen-pre-pr209" }),
          false,
          ["edge-aaaaaaaaa"],
        ],
        /is frozen/,
      ],
      ["dirty", async () => [await world(), true, ["edge-aaaaaaaaa"]], /uncommitted/],
      ["none", async () => [await world(), false, []], /name each row/],
      // The second id is bad: the first must not be gated either.
      [
        "second",
        async () => [await world(), false, ["edge-aaaaaaaaa", "edge-ccccccccc"]],
        /is not a row/,
      ],
    ];
    for (const [, setupCase, why] of cases) {
      const [p, dirty, ids] = await setupCase();
      const before = await readFile(p, "utf8");
      const { deps, seen } = mk(p, {}, dirty);
      await expect(refreshRows(deps, ids)).rejects.toThrow(why);
      expect(seen.gates).toEqual([]);
      await untouched(p, before);
    }
  });

  test("a short head, a duplicate id and a manifest not in the script's format are refused before any gate", async () => {
    const p = await world();
    const before = await readFile(p, "utf8");
    const short = mk(p, { self: "abc1234" });
    await expect(refreshRows(short.deps, ["edge-aaaaaaaaa"])).rejects.toThrow(/full sha/);
    const dup = mk(p);
    await expect(refreshRows(dup.deps, ["edge-aaaaaaaaa", "edge-aaaaaaaaa"])).rejects.toThrow(
      /name each row once/,
    );
    await writeFile(p, JSON.stringify(JSON.parse(before)));
    const compact = await readFile(p, "utf8");
    const fmt = mk(p);
    await expect(refreshRows(fmt.deps, ["edge-aaaaaaaaa"])).rejects.toThrow(/own format/);
    expect(short.seen.gates.length + dup.seen.gates.length + fmt.seen.gates.length).toBe(0);
    expect(await readFile(p, "utf8")).toBe(compact);
  });

  test("a pass then a fail across two ids keeps the first row and leaves the second", async () => {
    const p = await world();
    const { deps, seen } = mk(p, { seq: ["pass", "gate-fail"] });
    expect(await refreshRows(deps, ["edge-aaaaaaaaa", "edge-bbbbbbbbb"])).toEqual([
      "pass",
      "gate-fail",
    ]);
    expect(seen.gates.length).toBe(2);
    const written = [
      row("aaaaaaaaa", {
        readingsDigest: digestOfPin(PIN),
        lethalCommit: FIXED_COMMIT,
        gatedAt: "2026-10-21T00:00:00Z",
      }),
      row("bbbbbbbbb"),
    ];
    // The whole file, byte for byte: only the first row differs from the start.
    expect(await readFile(p, "utf8")).toBe(`${JSON.stringify(written, null, 2)}\n`);
    expect(existsSync(join(root, "failed"))).toBe(false);
  });

  test("a head that moved during the gate, or a row that vanished, refuses by name and writes nothing", async () => {
    for (const how of ["head", "row"] as const) {
      const p = await world();
      let moved = false;
      const { deps, seen } = mk(p, {
        onGate: async () => {
          moved = true;
          if (how === "row") await writeFile(p, `${JSON.stringify([row("bbbbbbbbb")], null, 2)}\n`);
        },
      });
      deps.selfCommit = async () => (how === "head" && moved ? GATED_COMMIT : FIXED_COMMIT);
      const rowsBefore = how === "row" ? `${JSON.stringify([row("bbbbbbbbb")], null, 2)}\n` : "";
      const before = await readFile(p, "utf8");
      const err = await refreshRows(deps, ["edge-aaaaaaaaa"]).then(
        () => "",
        (e: Error) => e.message,
      );
      expect(err).toMatch(how === "head" ? /head moved during the gate/ : /no longer a row/);
      expect(await readFile(p, "utf8")).toBe(how === "row" ? rowsBefore : before);
      expect(seen.logs.join("\n")).toMatch(/REFUSED, nothing written/);
      const rc = JSON.parse(
        await readFile(
          join(root, "refresh", `refresh-edge-aaaaaaaaa@${FIXED_COMMIT}`, "refresh.json"),
          "utf8",
        ),
      );
      expect(rc.outcome).toMatch(/^refused: /);
    }
  });

  test("the receipt is written before the manifest: a receipt that cannot be written leaves the manifest alone", async () => {
    const p = await world();
    const before = await readFile(p, "utf8");
    // A read-only receipt folder: the gate's own copy is only logged, the receipt write fails.
    const dir = join(root, "refresh", `refresh-edge-aaaaaaaaa@${FIXED_COMMIT}`);
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o555);
    const { deps } = mk(p);
    try {
      await expect(refreshRows(deps, ["edge-aaaaaaaaa"])).rejects.toThrow();
      expect(await readFile(p, "utf8")).toBe(before);
    } finally {
      await chmod(dir, 0o755);
    }
  });

  test("a stale pass receipt for the same id and head is removed when the run then fails", async () => {
    const p = await world();
    const dir = join(root, "refresh", `refresh-edge-aaaaaaaaa@${FIXED_COMMIT}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "refresh.json"), '{"outcome":"pass"}');
    const { deps } = mk(p, { outcome: "gate-fail" });
    expect(await refreshRows(deps, ["edge-aaaaaaaaa"])).toEqual(["gate-fail"]);
    expect(existsSync(join(dir, "refresh.json"))).toBe(false);
  });
});

// PR-226: gate a local build privately (`--root`, `--local-candidate`).
describe("PR-226: parseUpdateArgs and dispatchUpdate (the one strict dispatcher)", () => {
  const FULL = "a".repeat(40);
  const ANSWER = "q-20261231T092601-0a847202";
  const refused = (argv: string[]) => {
    try {
      parseUpdateArgs(argv);
    } catch (err) {
      return String(err);
    }
    return undefined;
  };

  test("each existing mode parses as before; no argument is the daily mode", () => {
    expect(parseUpdateArgs([])).toEqual({ mode: "daily" });
    expect(parseUpdateArgs(["--pin-digests"])).toEqual({ mode: "pin-digests" });
    expect(parseUpdateArgs(["--edge"])).toEqual({ mode: "edge" });
    expect(parseUpdateArgs(["--refresh-rows", "a,b,,c"])).toEqual({
      mode: "refresh-rows",
      ids: ["a", "b", "c"],
    });
    expect(parseUpdateArgs(["--edge-rejudge", "c893e3633"])).toEqual({
      mode: "edge-rejudge",
      sha: "c893e3633",
    });
    expect(parseUpdateArgs(["--regate", FULL])).toEqual({ mode: "regate", commit: FULL });
    expect(parseUpdateArgs(["--main", "/b/al-runner"])).toEqual({
      mode: "main",
      binary: "/b/al-runner",
    });
    expect(parseUpdateArgs(["--root", "/x/r", "--local-candidate", "/x/c"])).toEqual({
      mode: "private",
      root: "/x/r",
      candidate: "/x/c",
    });
    // The two private flags may come in either order.
    expect(parseUpdateArgs(["--local-candidate", "/x/c", "--root", "/x/r"])).toEqual({
      mode: "private",
      root: "/x/r",
      candidate: "/x/c",
    });
  });

  test("R4/R5: an unknown argument, an `=` spelling, a missing value, a value that starts with `-`, a duplicate: each refused by name", () => {
    const bad: string[][] = [
      ["--bogus"],
      ["stray"],
      ["--root=x"],
      ["--local-candidate=y"],
      ["--root=x", "--local-candidate", "y"],
      ["--root"],
      ["--root", "--local-candidate", "y"],
      ["--root", "x", "--local-candidate"],
      ["--root", "x", "--local-candidate", "-y"],
      ["--root", "a", "--root", "b", "--local-candidate", "c"],
      ["--regate"],
      ["--regate", "abc"],
      ["--regate", `${FULL}0`],
      ["--edge-rejudge"],
      ["--edge-rejudge", "--edge"],
      ["--edge-saved"],
      ["--edge-saved", "/s/edge-c893e3633", "--edge"],
      ["--refresh-rows"],
      ["--edge", "--edge"],
    ];
    for (const argv of bad) {
      const text = refused(argv);
      expect(text, argv.join(" ")).toMatch(/al-runner-v3-update-args-refused/);
    }
  });

  test("R1/R2: `--root` alone and `--local-candidate` alone are refused by name", () => {
    expect(refused(["--root", "/x/r"])).toMatch(/--root and --local-candidate come together/);
    expect(refused(["--local-candidate", "/x/c"])).toMatch(
      /--root and --local-candidate come together/,
    );
  });

  test("R4: either private flag with any mode flag is refused, in any order", () => {
    const modes: string[][] = [
      ["--regate", FULL],
      ["--edge"],
      ["--edge-rejudge", "c893e3633"],
      ["--refresh-rows", "a"],
      ["--pin-digests"],
      ["--main", "/b"],
    ];
    for (const m of modes) {
      for (const argv of [
        [...m, "--root", "r", "--local-candidate", "c"],
        ["--root", "r", "--local-candidate", "c", ...m],
        ["--root", "r", ...m],
        ["--local-candidate", "c", ...m],
      ])
        expect(refused(argv), argv.join(" ")).toMatch(/al-runner-v3-update-args-refused/);
    }
  });

  test("two mode flags are refused (one dispatcher, one mode)", () => {
    expect(refused(["--edge", "--pin-digests"])).toMatch(/one mode/);
    expect(refused(["--main", "/b", "--edge"])).toMatch(/one mode/);
    expect(refused(["--main"])).toMatch(/--main needs a value/);
  });

  function counters() {
    const ran: string[] = [];
    const h: UpdateHandlers = {
      pinDigests: async () => void ran.push("pin-digests"),
      refreshRows: async (ids) => void ran.push(`refresh-rows:${ids.join(",")}`),
      edge: async () => void ran.push("edge"),
      edgeRejudge: async (sha) => void ran.push(`edge-rejudge:${sha}`),
      edgeSaved: async (folder) => void ran.push(`edge-saved:${folder}`),
      main: async (b) => void ran.push(`main:${b}`),
      back: async (o) => void ran.push(`back:${o.folder}:${o.reason}:${o.answer}`),
      forwardAgain: async (o) => void ran.push(`forward:${o.commit}:${o.reason}:${o.answer}`),
      regate: async (c) => void ran.push(`regate:${c}`),
      daily: async () => void ran.push("daily"),
      privateGate: async (r, c) => void ran.push(`private:${r}:${c}`),
    };
    return { ran, h };
  }

  test("the CLI refusals run NO mode function (no daily, edge, regate, rejudge, refresh, private)", async () => {
    for (const argv of [
      ["--root=x"],
      ["--root", "x", "--local-candidate", "y", "--edge"],
      ["--root", "--local-candidate", "y"],
      ["--root", "x"],
      ["--local-candidate", "y"],
      ["--root", "x", "--local-candidate", "y", "--regate", FULL],
      ["--bogus"],
      ["--edge", "--bogus"],
      // R1586. Red: drop the check of the reason, of the answer's form, or of their mode.
      ["--back", "b"],
      ["--back", "b", "--reason", "r"],
      ["--back", "b", "--answer", ANSWER],
      ["--back", "b", "--reason", " ", "--answer", ANSWER],
      ["--back", "b", "--reason", "r", "--answer", "kraken said so"],
      ["--forward-again", "c", "--reason", "r"],
      ["--back", "b", "--edge", "--reason", "r", "--answer", ANSWER],
      ["--back", "b", "--forward-again", "c", "--reason", "r", "--answer", ANSWER],
      ["--edge", "--reason", "r"],
      ["--answer", ANSWER],
    ]) {
      const { ran, h } = counters();
      await expect(dispatchUpdate(argv, h), argv.join(" ")).rejects.toThrow(
        /al-runner-v3-update-args-refused/,
      );
      expect(ran, argv.join(" ")).toEqual([]);
    }
  });

  test("each good argv runs exactly its own mode function", async () => {
    const cases: [string[], string][] = [
      [[], "daily"],
      [["--edge"], "edge"],
      [["--pin-digests"], "pin-digests"],
      [["--refresh-rows", "a,b"], "refresh-rows:a,b"],
      [["--edge-rejudge", "c893e3633"], "edge-rejudge:c893e3633"],
      [["--edge-saved", "/s/edge-c893e3633"], "edge-saved:/s/edge-c893e3633"],
      [["--regate", FULL], `regate:${FULL}`],
      [["--main", "/b"], "main:/b"],
      [["--back", "b", "--reason", "r s", "--answer", ANSWER], `back:b:r s:${ANSWER}`],
      [["--forward-again", "c", "--reason", "r", "--answer", ANSWER], `forward:c:r:${ANSWER}`],
      [["--root", "/r", "--local-candidate", "/c"], "private:/r:/c"],
    ];
    for (const [argv, want] of cases) {
      const { ran, h } = counters();
      await dispatchUpdate(argv, h, () => {});
      expect(ran, argv.join(" ")).toEqual([want]);
    }
  });

  // Red: print the block outside the `finally`, drop the `catch`, or print it in a mode that moves nothing.
  test("R1577: the block is the last thing said, after a throw too, and only in modes that can touch `current`", async () => {
    const said: string[] = [];
    const say = (t: string) => void said.push(t);
    for (const argv of [
      ["--pin-digests"],
      ["--refresh-rows", "a"],
      ["--root", "/r", "--local-candidate", "/c"],
    ])
      await dispatchUpdate(argv, counters().h, say);
    expect(said).toEqual([]);
    resetMustRead();
    for (const argv of [[], ["--edge"], ["--main", "/b"], ["--regate", FULL]])
      await dispatchUpdate(argv, counters().h, say);
    expect(said).toEqual(Array(4).fill("MUST READ: no gate ran; the lines above say why"));
    const h = { ...counters().h, daily: async () => Promise.reject(new Error("boom")) };
    await expect(dispatchUpdate([], h, say)).rejects.toThrow("boom");
    expect(said.at(-1)).toContain("!! the run stopped: Error: boom");
    resetMustRead();
  });
});

linuxOnly("PR-226: the defaults are unchanged (D1-D3)", () => {
  test("D1: realDeps() has root ROOT and gateWorktree GATE_WORKTREE; an option changes only the worktree", () => {
    const d = realDeps();
    expect(d.root).toBe(ROOT);
    expect(d.gateWorktree).toBe(GATE_WORKTREE);
    const p = realDeps("/some/root", { gateWorktree: "/some/root/gate-worktree" });
    expect(p.root).toBe("/some/root");
    expect(p.gateWorktree).toBe("/some/root/gate-worktree");
  });

  test("D2: no flags gives the daily mode, and the daily path still calls publishPending (a ledger row goes to publishEntries)", async () => {
    expect(parseUpdateArgs([])).toEqual({ mode: "daily" });
    await setup();
    const f = join(await current(), ".gated");
    await writeFile(
      f,
      JSON.stringify({
        ...JSON.parse(await readFile(f, "utf8")),
        readingsFrom: "alpha.12-d4bc8d3a5",
      }),
    );
    await writeFile(join(root, "gated-builds.jsonl"), `${JSON.stringify({ id: "edge-old" })}\n`);
    const { deps, seen } = edgeOf({
      outcome: "pass",
      pinApplied: "alpha.12-d4bc8d3a5",
      tags: ["edge"],
    });
    await dailyOnce(deps);
    expect(seen.published).toContain("edge-old");
  });

  test("D3: a default candidate still comes from download, SHA256SUMS is checked, and the gate is not private", async () => {
    await setup();
    const bad = fake({ outcome: "pass", badSums: true });
    expect(await updateOnce(bad.deps)).toEqual(["infra-fail"]);
    expect(bad.seen.downloads).toBe(1);
    expect(bad.seen.extracts).toBe(0);
    expect(bad.seen.gates).toEqual([]);
    const good = fake({ outcome: "pass" });
    expect(await updateOnce(good.deps)).toEqual(["pass"]);
    expect(good.seen.downloads).toBe(1);
    expect(good.seen.envs[0]?.LETHAL_ALRUNNER_V3_CACHE).toBeUndefined();
    expect(existsSync(join(root, "private"))).toBe(false);
    expect(existsSync(join(root, "builds"))).toBe(false);
    expect(existsSync(join(root, ALPHA3_DIR, "al-runner"))).toBe(true);
  });
});

describe("PR-226: checkPrivateRoot (R3)", () => {
  let scratch = "";
  afterEach(async () => {
    if (scratch !== "") await rm(scratch, { recursive: true, force: true });
    scratch = "";
  });

  test("R3: the tools folder and anything under it is refused; a sibling named toolsx is accepted (portable paths)", async () => {
    scratch = await mkdtemp(join(tmpdir(), "lethal-pr226-r3-"));
    const tools = join(scratch, "tools");
    await mkdir(tools);
    await mkdir(join(scratch, "toolsx"));
    for (const bad of [
      tools,
      join(tools, "al-runner-v3"),
      join(tools, "not", "yet", "there"),
      join(scratch, "toolsx", "..", "tools", "x"),
    ])
      await expect(checkPrivateRoot(bad, tools), bad).rejects.toThrow(/under/);
    for (const ok of [
      join(scratch, "toolsx"),
      join(scratch, "toolsx", "priv"),
      join(scratch, "elsewhere"),
    ])
      await expect(checkPrivateRoot(ok, tools), ok).resolves.toBeUndefined();
  });

  test("B1: isUnderRoot compares by path.relative, so a Windows path (a drive, backslashes) is judged right", () => {
    const w = path.win32;
    const t = "D:\\work\\tools";
    expect(isUnderRoot(t, t, w)).toBe(true);
    expect(isUnderRoot("D:\\work\\tools\\al-runner-v3", t, w)).toBe(true);
    expect(isUnderRoot("D:\\work\\toolsx", t, w)).toBe(false);
    expect(isUnderRoot("D:\\work\\toolsx\\priv", t, w)).toBe(false);
    expect(isUnderRoot("E:\\work\\tools\\x", t, w)).toBe(false);
    expect(isUnderRoot("D:\\work", t, w)).toBe(false);
    expect(isUnderRoot("/work/tools/x", "/work/tools", path.posix)).toBe(true);
    expect(isUnderRoot("/work/toolsx", "/work/tools", path.posix)).toBe(false);
  });

  linuxOnly("R3 (Linux paths)", () => {
    test("the literal /work/tools is refused; /work/toolsx is accepted", async () => {
      await expect(checkPrivateRoot("/work/tools")).rejects.toThrow(/under \/work\/tools/);
      await expect(checkPrivateRoot("/work/tools/not/yet/there")).rejects.toThrow(
        /under \/work\/tools/,
      );
      await expect(checkPrivateRoot("/work/toolsx/priv")).resolves.toBeUndefined();
    });

    test("R3: a symlink into the tools folder is refused", async () => {
      scratch = await mkdtemp(join(tmpdir(), "lethal-pr226-r3l-"));
      const tools = join(scratch, "tools");
      await mkdir(tools);
      await symlink(tools, join(scratch, "link"));
      await expect(checkPrivateRoot(join(scratch, "link", "new", "deeper"), tools)).rejects.toThrow(
        /under/,
      );
      await expect(checkPrivateRoot(join(scratch, "link"), tools)).rejects.toThrow(/under/);
    });
  });
});

describe("PR-226: copyCacheTree reads the source and never writes it", () => {
  test("a copy equal to the source, the source byte-identical after", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-pr226-cache-"));
    try {
      const src = join(dir, "src");
      await mkdir(join(src, "compile"), { recursive: true });
      await writeFile(join(src, "compile", "a.bin"), "AAA");
      await writeFile(join(src, "b.txt"), "B");
      const list = async (d: string) => (await readdir(d, { recursive: true })).sort();
      const before = await list(src);
      await copyCacheTree(src, join(dir, "dst"));
      expect(await list(join(dir, "dst"))).toEqual(before);
      expect(await readFile(join(dir, "dst", "compile", "a.bin"), "utf8")).toBe("AAA");
      expect(await list(src)).toEqual(before);
      expect(await readFile(join(src, "compile", "a.bin"), "utf8")).toBe("AAA");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

linuxOnly("PR-226: privateGateOnce", () => {
  const ROOT_PIN = "alpha.12-d4bc8d3a5";
  const TAG = `local-${sha("alpha3").slice(0, 12)}`;
  let scratch = "";
  let priv = "";
  const made: string[] = [];
  afterEach(async () => {
    for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
    scratch = "";
    priv = "";
  });

  /** Every file and link under `dir`, with content hashes: the byte-level picture of a tree. */
  async function snap(dir: string): Promise<string> {
    const out: string[] = [];
    const walk = async (d: string): Promise<void> => {
      for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const p = join(d, e.name);
        if (e.isSymbolicLink()) out.push(`${p} -> ${await readlink(p)}`);
        else if (e.isDirectory()) {
          out.push(`${p}/`);
          await walk(p);
        } else out.push(`${p} ${sha(await readFile(p, "utf8"))}`);
      }
    };
    await walk(dir);
    return out.join("\n");
  }

  /** A shared root (`root`, with `current`), a private root, a candidate and the counting fakes. */
  async function world(
    o: Parameters<typeof fake>[0] = {},
    opt: {
      pinned?: boolean;
      candidateAs?: "file" | "folder";
      /** PR-236: the deps' `handPin` seam (absent: the real pin table). */
      handPin?: (id: string) => V3BuildPin | undefined;
      /** PR-635 amendment 5: the deps' `privatePinDeltas` seam (absent: the real table). */
      privatePinDeltas?: Readonly<Record<string, PrivatePinDelta>>;
    } = {},
  ) {
    await setup();
    if (opt.pinned === true) {
      const f = join(await current(), ".gated");
      await writeFile(
        f,
        JSON.stringify({ ...JSON.parse(await readFile(f, "utf8")), readingsFrom: ROOT_PIN }),
      );
    }
    scratch = await mkdtemp(join(tmpdir(), "lethal-pr226-"));
    made.push(scratch);
    priv = join(scratch, "priv");
    const candDir = join(scratch, "cand");
    await mkdir(candDir);
    await writeFile(join(candDir, "al-runner"), "alpha3");
    await chmod(join(candDir, "al-runner"), 0o755);
    const sharedCache = join(scratch, "shared-cache");
    await mkdir(sharedCache);
    const f = fake({ outcome: "pass", realSha: true, ...o });
    const calls = { list: 0, download: 0, order: 0, copy: [] as string[][], cwd: [] as string[] };
    const deps: UpdateDeps = {
      ...f.deps,
      ...(opt.handPin !== undefined ? { handPin: opt.handPin } : {}),
      ...(opt.privatePinDeltas !== undefined ? { privatePinDeltas: opt.privatePinDeltas } : {}),
      root: priv,
      gateWorktree: join(priv, "gate-worktree"),
      listReleases: async () => {
        calls.list += 1;
        return [];
      },
      download: async () => {
        calls.download += 1;
        throw new Error("a private gate never downloads");
      },
      commitOrder: async () => {
        calls.order += 1;
        return "ahead";
      },
      procsWithCwdUnder: async (d) => {
        calls.cwd.push(d);
        return o.orphans ?? [];
      },
    };
    const run = (over: Partial<Parameters<typeof privateGateOnce>[1]> = {}) =>
      privateGateOnce(deps, {
        sharedRoot: root,
        candidate: opt.candidateAs === "folder" ? candDir : join(candDir, "al-runner"),
        env: {},
        sharedCache,
        copyCache: async (from, to) => {
          calls.copy.push([from, to]);
          await mkdir(to, { recursive: true });
        },
        ...over,
      });
    return { ...f, deps, calls, run, candDir, sharedCache };
  }

  const receiptDirs = async () =>
    existsSync(join(priv, "private"))
      ? (await readdir(join(priv, "private"))).filter((n) => n !== "update.log")
      : [];
  const allNames = async () => (await readdir(priv, { recursive: true })).map((n) => String(n));

  async function untouched(w: Awaited<ReturnType<typeof world>>, sharedBefore: string) {
    expect(await snap(root)).toBe(sharedBefore);
    expect(w.calls.download).toBe(0);
    expect(w.calls.list).toBe(0);
    expect(w.calls.order).toBe(0);
    expect(w.seen.downloads).toBe(0);
    expect(w.seen.published).toEqual([]);
    for (const n of ["gated-builds.jsonl", "gated-builds.published", "current", "failed", "held"])
      expect(existsSync(join(priv, n)), n).toBe(false);
    // The only `.gated` a private run may write is the gated copy's, and only on a pass.
    expect(
      (await allNames()).filter((n) => n.endsWith(".gated") && !n.startsWith("builds/")),
    ).toEqual([]);
  }

  test("P1: a pass: outcome pass; the shared root is byte-identical; no ledger, current, failed or held; nothing fetched; the receipt is under <root>/private/ (a `current` with NO readingsFrom)", async () => {
    const w = await world();
    const before = await snap(root);
    const r = await w.run();
    expect(r.outcome).toBe("pass");
    await untouched(w, before);
    const dirs = await receiptDirs();
    expect(dirs.length).toBe(1);
    expect(dirs[0]).toMatch(new RegExp(`^${TAG}@${GATED_COMMIT}-[0-9a-f-]{36}$`));
    expect(r.dir).toBe(join(priv, "private", dirs[0] ?? ""));
    expect(existsSync(join(r.dir ?? "", "receipt.json"))).toBe(true);
    expect(w.seen.gates).toEqual([GATED_COMMIT]);
  });

  // R1484 (lethal-code's MUST). Red: skip the known-pair check for a private gate.
  test("R1484 H: a private gate of an exposed, unacked build passes (no hold), and its copy's .gated carries `unacknowledged`", async () => {
    const present = "a1".repeat(20);
    const w = await world({
      knownPairs: [
        {
          id: "10882",
          present,
          fixedBy: null,
          issue: "https://example.invalid/10882",
          caveat: "c",
          acks: [],
        },
      ],
      orderOf: () => "ahead",
    });
    const r = await w.run();
    expect(r.outcome).toBe("pass");
    const g = JSON.parse(await readFile(join(priv, "builds", TAG, ".gated"), "utf8"));
    expect(g.warnFacts?.["known-pair:10882"]).toBe("unacknowledged");
    expect(w.seen.logs.join("\n")).toContain(
      "is exposed and not acknowledged: written into this private copy's .gated as unacknowledged",
    );
  });

  for (const [name, outcome] of [
    ["P2", "gate-fail"],
    ["P3", "held"],
    ["P4", "infra-fail"],
  ] as const) {
    test(`${name}: a ${outcome}: the outcome is returned, the receipt is kept under <root>/private/, and nothing else is written (G2: no .gated, no build folder, anywhere)`, async () => {
      const w = await world({ outcome });
      const before = await snap(root);
      const r = await w.run();
      expect(r.outcome).toBe(outcome);
      await untouched(w, before);
      expect(existsSync(join(priv, "builds"))).toBe(false);
      expect((await allNames()).filter((n) => n.includes(".gated"))).toEqual([]);
      const dirs = await receiptDirs();
      expect(dirs.length).toBe(1);
      expect(existsSync(join(priv, "private", dirs[0] ?? "", "receipt.json"))).toBe(true);
      // The fake gate was given the cache under <root>.
      expect(w.seen.envs[0]?.LETHAL_ALRUNNER_V3_CACHE).toBe(join(priv, "cache"));
    });
  }

  test("P5: the gate runs at current's lethalCommit, by pinRootOf(current), with the candidate variables and the cache under <root>; the receipt is read as a candidate (K must pass)", async () => {
    const w = await world({ pinApplied: ROOT_PIN }, { pinned: true });
    expect((await w.run()).outcome).toBe("pass");
    expect(w.seen.gates).toEqual([GATED_COMMIT]);
    const env = w.seen.envs[0] ?? {};
    expect(env.LETHAL_V3_PIN_FROM).toBe(ROOT_PIN);
    expect(env.LETHAL_ALRUNNER_V3_CANDIDATE).toBe("1");
    expect(env.LETHAL_ITEST_V3_K_ON_CANDIDATE).toBe("1");
    expect(env.LETHAL_ITEST_ALRUNNER_V3).toBe("1");
    expect(env.LETHAL_ITEST_V3_TABLES).toBe("1");
    expect(env.LETHAL_ALRUNNER_V3_CACHE).toBe(join(priv, "cache"));
    expect(env.LETHAL_ALRUNNER_V3_CACHE?.startsWith(`${priv}/`)).toBe(true);
    expect(env.LETHAL_V3_GATE_RECEIPT?.startsWith(`${priv}/`)).toBe(true);
    // As a candidate: a pass whose K did not pass is not a pass.
    const k = await world(
      { pinApplied: ROOT_PIN, legs: { ...legsFor("pass"), K: "gate-fail" } },
      { pinned: true },
    );
    expect((await k.run()).outcome).toBe("gate-fail");
  });

  test("P6: a pass whose receipt applied another pin than pinRootOf(current) is infra-fail, and writes no .gated (a `current` with NO readingsFrom)", async () => {
    const w = await world({ pinApplied: ROOT_PIN });
    const r = await w.run();
    expect(r.outcome).toBe("infra-fail");
    expect(existsSync(join(priv, "builds"))).toBe(false);
    expect((await allNames()).filter((n) => n.includes(".gated"))).toEqual([]);
    expect(w.seen.logs.join("\n")).toMatch(
      /a pass that applied pin alpha\.12-d4bc8d3a5, not \(none\)/,
    );
  });

  test("R1150 (PR-238): a private pass that applied a pin this checkout does not know is infra-fail and writes no .gated", async () => {
    const w = await world({ pinApplied: "edge-0000gone0" }, { pinned: true });
    const r = await w.run();
    expect(r.outcome).toBe("infra-fail");
    expect(existsSync(join(priv, "builds"))).toBe(false);
    expect(w.seen.logs.join("\n")).toMatch(
      /the gate applied pin edge-0000gone0, which this checkout does not have/,
    );
    // It stops in readReceipt, before the refresh/private branch (PR-236's check) is reached.
    expect(w.seen.logs.join("\n")).not.toMatch(/PR-236:/);
  });

  test("P6b: a `current` with NO readingsFrom whose version and sha256 ARE a hand pin: the pin comes from findV3Pin, and a pass that applied it passes (the old `gated.readingsFrom` check would call it infra-fail)", async () => {
    // A real hand pin of al-runner-v3-pins.ts: pinRootOf(current) is its id only through findV3Pin.
    const HAND = {
      id: "alpha.5-07342060e",
      version: "al-runner 3.0.0-alpha.5 (07342060e)",
      binarySha256: "fd4d6d406a2f2170fccfe13413d51bbb1317b78b3ef5af3800ca9a6009b51db2",
    };
    const w = await world({ pinApplied: HAND.id });
    const f = join(await current(), ".gated");
    // No readingsFrom: the pin must come from findV3Pin(version, sha256) alone.
    const { readingsFrom: _none, ...g } = JSON.parse(await readFile(f, "utf8")) as Record<
      string,
      unknown
    >;
    await writeFile(
      f,
      JSON.stringify({ ...g, version: HAND.version, binarySha256: HAND.binarySha256 }),
    );
    const r = await w.run();
    expect(r.outcome).toBe("pass");
    const gated = parseGated(await readFile(join(priv, "builds", TAG, ".gated"), "utf8"), "x");
    expect(gated.readingsFrom).toBe(HAND.id);
    expect(w.seen.envs[0]?.LETHAL_V3_PIN_FROM).toBe(HAND.id);
  });

  test("PR-236: a private pass that applied the candidate's own hand pin (the root's readings plus o1.partnerLoginRefusal) passes, and its .gated reads readingsFrom = that pin", async () => {
    const candPin = pr236CandidatePin(
      ROOT_PIN,
      "al-runner 3.0.0-alpha.3 (c893e3633)",
      sha("alpha3"),
    );
    const w = await world(
      { pinApplied: candPin.id, pinDigest: v3ReadingsDigest(candPin) },
      { pinned: true, handPin: pinLookup(candPin) },
    );
    const r = await w.run();
    expect(r.outcome).toBe("pass");
    const g = parseGated(await readFile(join(priv, "builds", TAG, ".gated"), "utf8"), "x");
    expect(g.readingsFrom).toBe(candPin.id);
    expect(g.binarySha256).toBe(sha("alpha3"));
    expect(w.seen.logs.join("\n")).toMatch(
      /PR-236: the pass applied pr236-cand, the candidate's own hand pin, which reads as alpha\.12-d4bc8d3a5 plus o1\.partnerLoginRefusal/,
    );
    // The shared pin table was never changed.
    expect(V3_BUILD_PINS.some((p) => p.id === candPin.id)).toBe(false);
  });

  // PR-635 amendment 5, end to end: a candidate pin with one pre-committed leg C reading, and the receipt line it needs.
  for (const [what, lines, ancestor, want] of [
    ["read as pinned, pre-committed", ["C: pinned: sleep-is-noop = gone (as BC)"], true, "pass"],
    ["not read as pinned", [], true, "infra-fail"],
    [
      "read as pinned, NOT an ancestor",
      ["C: pinned: sleep-is-noop = gone (as BC)"],
      false,
      "infra-fail",
    ],
  ] as const) {
    test(`PR-635: a private pass on a pin with a pre-committed leg C reading, ${what}: ${want}`, async () => {
      const root12 = pr236RootPin(ROOT_PIN);
      const { o1: _o1, ...rest } = pr236CandidatePin(
        ROOT_PIN,
        "al-runner 3.0.0-alpha.3 (c893e3633)",
        sha("alpha3"),
      );
      const moved = root12.legC["refusal-cascade"];
      if (moved === undefined) throw new Error("no refusal-cascade on the root");
      const candPin: V3BuildPin = {
        ...rest,
        ...(root12.o1 !== undefined ? { o1: root12.o1 } : {}),
        legC: { ...root12.legC, "sleep-is-noop": moved },
      };
      const w = await world(
        {
          pinApplied: candPin.id,
          pinDigest: v3ReadingsDigest(candPin),
          lines: [...lines],
          ancestor: (a, b) => (a === "abc" ? ancestor : b === "origin/master"),
        },
        {
          pinned: true,
          handPin: pinLookup(candPin),
          privatePinDeltas: {
            [candPin.id]: { root: ROOT_PIN, legC: ["sleep-is-noop"], preCommitment: "abc" },
          },
        },
      );
      const r = await w.run();
      expect(r.outcome).toBe(want);
      const log = w.seen.logs.join("\n");
      if (want === "pass")
        expect(log).toMatch(
          /PR-635: the pass applied pr236-cand, .* plus its pre-committed leg C reading\(s\) sleep-is-noop/,
        );
      else expect(log).toMatch(/infra-fail: a pass that applied pin pr236-cand/);
    });
  }

  test("PR-236: a private pass whose candidate pin differs from the root in one other reading is infra-fail, names why, and writes no .gated", async () => {
    const root12 = pr236RootPin(ROOT_PIN);
    const candPin = pr236CandidatePin(
      ROOT_PIN,
      "al-runner 3.0.0-alpha.3 (c893e3633)",
      sha("alpha3"),
      {
        legT: { ...root12.legT, total: root12.legT.total + 1 },
      },
    );
    const w = await world(
      { pinApplied: candPin.id, pinDigest: v3ReadingsDigest(candPin) },
      { pinned: true, handPin: pinLookup(candPin) },
    );
    const r = await w.run();
    expect(r.outcome).toBe("infra-fail");
    expect(existsSync(join(priv, "builds"))).toBe(false);
    expect(w.seen.logs.join("\n")).toMatch(
      /infra-fail: a pass that applied pin pr236-cand, not alpha\.12-d4bc8d3a5 \(PR-236: pin pr236-cand's readings, less o1\.partnerLoginRefusal, differ from alpha\.12-d4bc8d3a5's\)/,
    );
  });

  test("PR-236: readReceipt reads the candidate pin through the same seam: a receipt whose pinDigest is not that pin's is infra-fail and writes no .gated", async () => {
    const candPin = pr236CandidatePin(
      ROOT_PIN,
      "al-runner 3.0.0-alpha.3 (c893e3633)",
      sha("alpha3"),
    );
    const w = await world(
      { pinApplied: candPin.id, pinDigest: "0".repeat(64) },
      { pinned: true, handPin: pinLookup(candPin) },
    );
    const r = await w.run();
    expect(r.outcome).toBe("infra-fail");
    expect(existsSync(join(priv, "builds"))).toBe(false);
    expect(w.seen.logs.join("\n")).toMatch(
      /the gate judged by another pr236-cand than this checkout's/,
    );
  });

  test("G1: a pass writes <root>/builds/<tag>/al-runner (mode 755, the candidate's bytes) and the gate's own .gated beside it, and nothing outside <root>", async () => {
    const w = await world({ pinApplied: ROOT_PIN }, { pinned: true });
    const sharedBefore = await snap(root);
    const candBefore = await snap(w.candDir);
    expect((await w.run()).outcome).toBe("pass");
    const dest = join(priv, "builds", TAG);
    expect(await readFile(join(dest, "al-runner"), "utf8")).toBe("alpha3");
    expect((await stat(join(dest, "al-runner"))).mode & 0o777).toBe(0o755);
    const g = parseGated(await readFile(join(dest, ".gated"), "utf8"), "x");
    expect(g.binarySha256).toBe(sha("alpha3"));
    expect(g.version).toBe("al-runner 3.0.0-alpha.3 (c893e3633)");
    expect(g.lethalCommit).toBe(GATED_COMMIT);
    expect(g.readingsFrom).toBe(ROOT_PIN);
    expect(g.gatedAt).toBe("2026-10-21T00:00:00Z");
    expect(await snap(root)).toBe(sharedBefore);
    expect(await snap(w.candDir)).toBe(candBefore);
    expect((await readdir(scratch)).sort()).toEqual(["cand", "priv", "shared-cache"]);
    expect(existsSync(join(priv, "current"))).toBe(false);
    expect(existsSync(join(priv, "gated-builds.jsonl"))).toBe(false);
  });

  test("G3: checkGated accepts the private copy on that .gated; it refuses the same binary with no .gated, and a .gated whose sha256 differs", async () => {
    const w = await world();
    expect((await w.run()).outcome).toBe("pass");
    const dest = join(priv, "builds", TAG);
    const version = "al-runner 3.0.0-alpha.3 (c893e3633)";
    const none = { findBuild: () => undefined };
    const ok = await checkGated(join(dest, "al-runner"), version, none);
    expect(ok.binarySha256).toBe(sha("alpha3"));
    // The same bytes with no `.gated` beside them.
    const bare = join(scratch, "bare");
    await mkdir(bare);
    await writeFile(join(bare, "al-runner"), "alpha3");
    await expect(checkGated(join(bare, "al-runner"), version, none)).rejects.toThrow(
      /not a gated build/,
    );
    // A `.gated` that names another sha256.
    const g = JSON.parse(await readFile(join(dest, ".gated"), "utf8"));
    await writeFile(join(dest, ".gated"), JSON.stringify({ ...g, binarySha256: sha("other") }));
    await expect(checkGated(join(dest, "al-runner"), version, none)).rejects.toThrow(/pins/);
  });

  // R1254 (PR-517): a private copy gets the candidate's .NET sidecar as a daily-gated build does, or a note: never neither.
  // Red: drop the sidecar step of the private pass (.gated then records no sidecar and no note, as before).
  test("R1254: a pass builds the candidate's sidecar from its commit into builds/<tag>/dotnet-sidecar and records it; the gate ran without it", async () => {
    const w = await world();
    const asked: string[] = [];
    const atGate: boolean[] = [];
    const deps = {
      ...w.deps,
      buildSidecar: async (commit: string, out: string) => {
        asked.push(commit);
        await writeFile(join(out, "AlDotNetSidecar.dll"), "dll");
        return join(out, "AlDotNetSidecar.dll");
      },
      runGate: async (...a: Parameters<typeof w.deps.runGate>) => {
        atGate.push(
          existsSync(join(dirname(a[1].LETHAL_ALRUNNER_V3_PATH ?? ""), "dotnet-sidecar")),
        );
        return w.deps.runGate(...a);
      },
    };
    const r = await privateGateOnce(deps, {
      sharedRoot: root,
      candidate: join(w.candDir, "al-runner"),
      env: {},
      sharedCache: w.sharedCache,
      copyCache: async (_from, to) => {
        await mkdir(to, { recursive: true });
      },
    });
    expect(r.outcome).toBe("pass");
    const dest = join(priv, "builds", TAG);
    const g = parseGated(await readFile(join(dest, ".gated"), "utf8"), "x");
    expect(g.dotnetSidecar).toEqual({
      file: "dotnet-sidecar/AlDotNetSidecar.dll",
      sha256: sha("dll"),
    });
    expect(g.dotnetSidecarNote).toBeUndefined();
    expect(await readFile(join(dest, "dotnet-sidecar", "AlDotNetSidecar.dll"), "utf8")).toBe("dll");
    expect(asked).toEqual(["c893e3633"]);
    expect(atGate).toEqual([false]); // R1016: the gate itself is measured sidecar-less
    expect(w.seen.logs.join("\n")).toContain(
      `private copy's .NET sidecar: dotnet-sidecar/AlDotNetSidecar.dll, sha256 ${sha("dll")}`,
    );
  });

  // Red: keep the old record (no sidecar fields): the failed build would leave neither a sidecar nor a note.
  test("R1254: a sidecar that fails to build still passes, with the reason as a note and no half-built folder", async () => {
    const w = await world();
    const deps = {
      ...w.deps,
      buildSidecar: async (_c: string, out: string) => {
        await writeFile(join(out, "partial.dll"), "half");
        throw new Error("dotnet publish: exit 1");
      },
    };
    const r = await privateGateOnce(deps, {
      sharedRoot: root,
      candidate: join(w.candDir, "al-runner"),
      env: {},
      sharedCache: w.sharedCache,
      copyCache: async (_from, to) => {
        await mkdir(to, { recursive: true });
      },
    });
    expect(r.outcome).toBe("pass");
    const dest = join(priv, "builds", TAG);
    const g = parseGated(await readFile(join(dest, ".gated"), "utf8"), "x");
    expect(g.dotnetSidecar).toBeUndefined();
    expect(g.dotnetSidecarNote).toContain("dotnet publish: exit 1");
    expect(existsSync(join(dest, "dotnet-sidecar"))).toBe(false);
    expect(w.seen.logs.join("\n")).toMatch(
      /private copy's \.NET sidecar: none \(sidecar build failed: .*dotnet publish: exit 1/,
    );
  });

  // Red: write no note when there is no builder (the daily path's R886 rule): the copy would again record neither.
  test("R1254: with no sidecar builder the copy says so in a note, never neither", async () => {
    const w = await world();
    expect((await w.run()).outcome).toBe("pass");
    const g = parseGated(await readFile(join(priv, "builds", TAG, ".gated"), "utf8"), "x");
    expect(g.dotnetSidecar).toBeUndefined();
    expect(g.dotnetSidecarNote).toBe("not built: this gate has no sidecar builder");
  });

  // Red: build into builds/<tag>/ itself (sidecarFields(deps, dest, ...)): the second pass deletes the first pass's
  // sidecar before its own .gated exists, so a run on the first pass's copy finds it missing during the build.
  test("R1254: a second pass of the same tag keeps the first pass's sidecar while it builds; after it, folder and .gated agree", async () => {
    const w = await world();
    const dest = join(priv, "builds", TAG);
    const opts = {
      sharedRoot: root,
      candidate: join(w.candDir, "al-runner"),
      env: {},
      sharedCache: w.sharedCache,
      copyCache: async (_from: string, to: string) => {
        await mkdir(to, { recursive: true });
      },
    };
    const first = await privateGateOnce(
      {
        ...w.deps,
        buildSidecar: async (_c: string, out: string) => {
          await writeFile(join(out, "AlDotNetSidecar.dll"), "first");
          return join(out, "AlDotNetSidecar.dll");
        },
      },
      opts,
    );
    expect(first.outcome).toBe("pass");
    let duringBuild = "";
    const second = await privateGateOnce(
      {
        ...w.deps,
        buildSidecar: async () => {
          duringBuild = await readFile(join(dest, "dotnet-sidecar", "AlDotNetSidecar.dll"), "utf8");
          throw new Error("dotnet publish: exit 1");
        },
      },
      opts,
    );
    expect(second.outcome).toBe("pass");
    expect(duringBuild).toBe("first");
    const g = parseGated(await readFile(join(dest, ".gated"), "utf8"), "x");
    expect(g.dotnetSidecar).toBeUndefined();
    expect(g.dotnetSidecarNote).toContain("dotnet publish: exit 1");
    // No sidecar folder beside the binary (al-runner would find one there), and no temp folder left.
    expect(existsSync(join(dest, "dotnet-sidecar"))).toBe(false);
    expect((await readdir(dest)).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });

  test("a changed copy (its sha256 not the receipt's) is infra-fail and leaves no .gated", async () => {
    const w = await world();
    // The candidate changes between the gate and the copy: the gate's own hook edits it.
    const f = w.deps.runGate;
    const deps2 = {
      ...w.deps,
      runGate: async (...a: Parameters<typeof f>) => {
        await f(...a);
        await writeFile(join(w.candDir, "al-runner"), "alpha3-changed");
      },
    };
    const r = await privateGateOnce(deps2, {
      sharedRoot: root,
      candidate: join(w.candDir, "al-runner"),
      env: {},
      sharedCache: w.sharedCache,
      copyCache: async (_f, to) => mkdir(to, { recursive: true }).then(() => undefined),
    });
    expect(r.outcome).toBe("infra-fail");
    expect((await allNames()).filter((n) => n.includes(".gated"))).toEqual([]);
  });

  test("one receipt folder per run: a second run's receipt never overwrites the first's (builds/ is covered by the S2 tests)", async () => {
    const w = await world();
    const a = await w.run();
    expect(a.outcome).toBe("pass");
    const second = fake({ outcome: "gate-fail", realSha: true });
    const b = await privateGateOnce(
      { ...w.deps, runGate: second.deps.runGate },
      {
        sharedRoot: root,
        candidate: join(w.candDir, "al-runner"),
        env: {},
        sharedCache: w.sharedCache,
        copyCache: async () => undefined,
      },
    );
    expect(b.outcome).toBe("gate-fail");
    expect(a.dir).not.toBe(b.dir);
    expect((await receiptDirs()).length).toBe(2);
    expect(JSON.parse(await readFile(join(a.dir ?? "", "receipt.json"), "utf8")).outcome).toBe(
      "pass",
    );
    expect(JSON.parse(await readFile(join(b.dir ?? "", "receipt.json"), "utf8")).outcome).toBe(
      "gate-fail",
    );
  });

  type World = Awaited<ReturnType<typeof world>>;
  /** Another gate run on the same private root and candidate, by another fake gate. */
  const again = (w: World, o: Parameters<typeof fake>[0], over: Partial<UpdateDeps> = {}) => {
    const s = fake({ realSha: true, ...o });
    return privateGateOnce(
      { ...w.deps, runGate: s.deps.runGate, ...over },
      {
        sharedRoot: root,
        candidate: join(w.candDir, "al-runner"),
        env: {},
        sharedCache: w.sharedCache,
        copyCache: async () => undefined,
      },
    );
  };
  const VERSION3 = "al-runner 3.0.0-alpha.3 (c893e3633)";
  const NO_MANIFEST = { findBuild: () => undefined };
  const buildNames = async () => readdir(join(priv, "builds", TAG));

  test("S2a: a pass, then a gate-fail of the same bytes: the old .gated is retired, so checkGated accepts nothing; the retirement is logged", async () => {
    const w = await world();
    expect((await w.run()).outcome).toBe("pass");
    const copy = join(priv, "builds", TAG, "al-runner");
    expect((await checkGated(copy, VERSION3, NO_MANIFEST)).binarySha256).toBe(sha("alpha3"));
    expect((await again(w, { outcome: "gate-fail" })).outcome).toBe("gate-fail");
    await expect(checkGated(copy, VERSION3, NO_MANIFEST)).rejects.toThrow(/not a gated build/);
    expect((await buildNames()).filter((n) => n.startsWith(".gated.retired-")).length).toBe(1);
    expect(w.seen.logs.join("\n")).toMatch(/retired/);
  });

  test("S2a: a held and an infra-fail after a pass retire the .gated too", async () => {
    for (const o of ["held", "infra-fail"] as const) {
      const w = await world();
      expect((await w.run()).outcome).toBe("pass");
      expect((await again(w, { outcome: o })).outcome).toBe(o);
      expect(existsSync(join(priv, "builds", TAG, ".gated")), o).toBe(false);
    }
  });

  test("S2b/c: a copy whose sha256 differs removes only its own tmp copy: the earlier pass stays valid", async () => {
    const w = await world();
    expect((await w.run()).outcome).toBe("pass");
    const s = fake({ outcome: "pass", realSha: true });
    const r = await again(
      w,
      {},
      {
        runGate: async (...a) => {
          await s.deps.runGate(...a);
          // The bytes change AFTER the gate measured them and BEFORE the copy.
          await writeFile(join(w.candDir, "al-runner"), "alpha3-changed");
        },
      },
    );
    expect(r.outcome).toBe("infra-fail");
    const copy = join(priv, "builds", TAG, "al-runner");
    expect(await readFile(copy, "utf8")).toBe("alpha3");
    expect((await checkGated(copy, VERSION3, NO_MANIFEST)).binarySha256).toBe(sha("alpha3"));
    expect((await buildNames()).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });

  test("S2b: a pass leaves no tmp file beside the copy and .gated", async () => {
    const w = await world();
    expect((await w.run()).outcome).toBe("pass");
    expect((await buildNames()).sort()).toEqual([".gated", "al-runner"]);
  });

  test("S2d: a copy or rename error (here: the target is a non-empty folder) is infra-fail with the error text, and writes no .gated", async () => {
    const w = await world();
    await mkdir(join(priv, "builds", TAG, "al-runner", "sub"), { recursive: true });
    const r = await w.run();
    expect(r.outcome).toBe("infra-fail");
    expect(existsSync(join(priv, "builds", TAG, ".gated"))).toBe(false);
    expect(w.seen.logs.join("\n")).toMatch(
      /infra-fail: the gated copy could not be written: .*(EISDIR|ENOTDIR|ENOTEMPTY|EEXIST)/,
    );
    expect((await buildNames()).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });

  test("the cache: seeded once from the shared cache, atomically (copied beside it, then renamed), never the source, not seeded again", async () => {
    const w = await world();
    await w.run();
    expect(w.calls.copy.length).toBe(1);
    expect(w.calls.copy[0]?.[0]).toBe(w.sharedCache);
    expect(w.calls.copy[0]?.[1]?.startsWith(join(priv, "cache.tmp-"))).toBe(true);
    expect(existsSync(join(priv, "cache"))).toBe(true);
    expect((await readdir(priv)).filter((n) => n.startsWith("cache.tmp-"))).toEqual([]);
    await w.run();
    expect(w.calls.copy.length).toBe(1);
  });

  test("S1: a seed that writes a file and then throws leaves no <root>/cache and no tmp folder; the next run seeds again", async () => {
    const w = await world();
    await expect(
      w.run({
        copyCache: async (_f, to) => {
          await mkdir(to, { recursive: true });
          await writeFile(join(to, "half.bin"), "x");
          throw new Error("disk full");
        },
      }),
    ).rejects.toThrow(/disk full/);
    expect(existsSync(join(priv, "cache"))).toBe(false);
    expect((await readdir(priv)).filter((n) => n.startsWith("cache.tmp-"))).toEqual([]);
    expect(existsSync(join(priv, ".gate.lock"))).toBe(false);
    expect(w.seen.gates).toEqual([]);
    expect((await w.run()).outcome).toBe("pass");
    expect(w.calls.copy.length).toBe(1);
    expect(existsSync(join(priv, "cache"))).toBe(true);
  });

  test("S3: a pre-made <root>/cache (or builds, private, gate-worktree) that is a symlink is refused by name, and nothing is written through it", async () => {
    for (const name of ["cache", "builds", "private", "gate-worktree"]) {
      const w = await world();
      const tools = join(scratch, "tools");
      // The link leads OUTSIDE the tools root: only the symbolic-link refusal can stop it.
      const outside = join(scratch, "elsewhere");
      const inside = join(tools, "target");
      await mkdir(outside, { recursive: true });
      await mkdir(inside, { recursive: true });
      await mkdir(priv, { recursive: true });
      for (const [target, why] of [
        [outside, /is a symbolic link/],
        [inside, /(is a symbolic link|which is)/],
      ] as const) {
        await rm(join(priv, name), { force: true });
        await symlink(target, join(priv, name));
        await expect(w.run({ toolsRoot: tools }), `${name} -> ${target}`).rejects.toThrow(why);
        await expect(w.run({ toolsRoot: tools }), name).rejects.toThrow(
          new RegExp(`al-runner-v3-private-refused.*${name}`),
        );
        expect(await readdir(target), name).toEqual([]);
        expect(w.seen.gates).toEqual([]);
      }
    }
  });

  test("a root that is the shared install is refused by name", async () => {
    const w = await world();
    await expect(
      privateGateOnce(
        { ...w.deps, root },
        {
          sharedRoot: root,
          candidate: join(w.candDir, "al-runner"),
          env: {},
          sharedCache: w.sharedCache,
          copyCache: async () => undefined,
        },
      ),
    ).rejects.toThrow(/al-runner-v3-private-refused.*shared install/);
    expect(w.seen.gates).toEqual([]);
  });

  // R1254 (PR-517) changed the first half: a private gate now builds the candidate's sidecar once, after a pass, for the
  // copy (it was never built, so every run on a private copy refused .NET). It still never runs the upstream repros.
  test("a private gate builds the sidecar once, after the pass, and never runs upstream repros (even when the deps offer them)", async () => {
    const w = await world();
    let sidecar = 0;
    let repros = 0;
    const r = await again(
      w,
      { outcome: "pass" },
      {
        buildSidecar: async () => {
          sidecar += 1;
          throw new Error("no");
        },
        upstreamRepros: async () => {
          repros += 1;
          return [];
        },
      },
    );
    expect(r.outcome).toBe("pass");
    expect([sidecar, repros]).toEqual([1, 0]); // the gate-before order: the first R1254 test (R1016)
  });

  test("onPrivateDir: the folder is reported only when a receipt was kept (no receipt: no folder, no dir)", async () => {
    const w = await world();
    const r = await again(w, {}); // a gate that writes no receipt
    expect(r.outcome).toBe("infra-fail");
    expect(r.dir).toBeUndefined();
    expect(await receiptDirs()).toEqual([]);
  });

  test("the refusals about a stale `current` come before the memory check, the lock and the cache seed", async () => {
    const w = await world({ legsByCommit: { [GATED_COMMIT]: ["C"] }, ancestor: () => false });
    let memory = 0;
    await expect(
      privateGateOnce(
        {
          ...w.deps,
          gateMemory: async () => {
            memory += 1;
            return undefined;
          },
        },
        {
          sharedRoot: root,
          candidate: join(w.candDir, "al-runner"),
          env: {},
          sharedCache: w.sharedCache,
          copyCache: async (f, t) => void w.calls.copy.push([f, t]),
        },
      ),
    ).rejects.toThrow(/al-runner-v3-private-refused/);
    expect(memory).toBe(0);
    expect(w.calls.copy).toEqual([]);
    expect(existsSync(join(priv, "cache"))).toBe(false);
  });

  test("the env refusals: any LETHAL_ITEST_V3_* but _CDO, any LETHAL_ALRUNNER_V3_*, and LETHAL_V3_PIN_FROM are refused by name before anything is made or run", async () => {
    for (const name of [
      "LETHAL_ITEST_V3_TABLES",
      "LETHAL_ITEST_V3_K_ON_CANDIDATE",
      "LETHAL_ALRUNNER_V3_PATH",
      "LETHAL_ALRUNNER_V3_CACHE",
      "LETHAL_V3_PIN_FROM",
    ]) {
      const w = await world();
      await expect(w.run({ env: { [name]: "x" } }), name).rejects.toThrow(
        new RegExp(`al-runner-v3-private-refused.*${name}`),
      );
      expect(w.seen.gates).toEqual([]);
      expect(existsSync(priv), name).toBe(false);
    }
    const ok = await world();
    expect(
      (await ok.run({ env: { LETHAL_ITEST_V3_CDO: "/some/cdo", PATH: "/usr/bin" } })).outcome,
    ).toBe("pass");
  });

  test("a root under /work/tools is refused before anything is made or run", async () => {
    const w = await world();
    await expect(
      privateGateOnce(
        { ...w.deps, root: "/work/tools/al-runner-v3-pr226-test", gateWorktree: "/x" },
        {
          sharedRoot: root,
          candidate: join(w.candDir, "al-runner"),
          env: {},
          sharedCache: w.sharedCache,
          copyCache: async () => undefined,
        },
      ),
    ).rejects.toThrow(/under \/work\/tools/);
    expect(w.seen.gates).toEqual([]);
    expect(existsSync("/work/tools/al-runner-v3-pr226-test")).toBe(false);
  });

  test("--local-candidate: a file or a folder holding an executable al-runner is accepted; anything else is refused by name", async () => {
    const folder = await world({}, { candidateAs: "folder" });
    expect((await folder.run()).outcome).toBe("pass");
    const w = await world();
    const bad: string[] = [
      join(scratch, "missing"),
      join(scratch, "cand", "nope"),
      scratch, // a folder with no al-runner
    ];
    await writeFile(join(scratch, "plain"), "alpha3");
    await chmod(join(scratch, "plain"), 0o644);
    bad.push(join(scratch, "plain"));
    for (const c of bad)
      await expect(w.run({ candidate: c }), c).rejects.toThrow(/al-runner-v3-private-refused/);
    expect(w.seen.gates).toEqual([]);
  });

  test("the lock is <root>/.gate.lock, held during the gate and released after; a busy machine skips like the daily gate", async () => {
    let held = false;
    const w = await world({
      onGate: async () => {
        held = existsSync(join(priv, ".gate.lock"));
      },
    });
    expect((await w.run()).outcome).toBe("pass");
    expect(held).toBe(true);
    expect(existsSync(join(priv, ".gate.lock"))).toBe(false);
    const busy = await world({ mem: { refuse: true, message: "no memory" } });
    expect((await busy.run()).outcome).toBe("skipped");
    expect(busy.seen.gates).toEqual([]);
    expect(busy.seen.logs.join("\n")).toMatch(/skipped for the day: no memory/);
  });

  test("W1: the lock's orphan check and its skip message name <root>/gate-worktree, never GATE_WORKTREE", async () => {
    const w = await world({ orphans: [777] });
    await mkdir(priv, { recursive: true });
    await writeFile(
      join(priv, ".gate.lock"),
      JSON.stringify({ pid: otherPid(), startedAt: "2026-10-20T00:00:00Z", argv: [] }),
    );
    expect((await w.run()).outcome).toBe("skipped");
    expect(w.calls.cwd).toEqual([join(priv, "gate-worktree")]);
    const text = w.seen.logs.join("\n");
    expect(text).toContain(`still run under ${join(priv, "gate-worktree")}`);
    expect(text).toContain(`check that no process runs under ${join(priv, "gate-worktree")}`);
    expect(text).not.toContain(GATE_WORKTREE);
    expect(w.seen.gates).toEqual([]);
  });

  test("W1: the default deps still name GATE_WORKTREE in the lock's orphan check", async () => {
    await setup();
    const cwd: string[] = [];
    const f = fake({ outcome: "pass" });
    await writeFile(
      join(root, ".gate.lock"),
      JSON.stringify({ pid: otherPid(), startedAt: "2026-10-20T00:00:00Z", argv: [] }),
    );
    const deps = {
      ...f.deps,
      procsWithCwdUnder: async (d: string) => {
        cwd.push(d);
        return [1];
      },
    };
    expect(await updateOnce(deps)).toEqual(["skipped"]);
    expect(cwd).toEqual([GATE_WORKTREE]);
    expect(f.seen.logs.join("\n")).toContain(`still run under ${GATE_WORKTREE}`);
  });

  test("W1: the real runGate checks out in <root>/gate-worktree, never GATE_WORKTREE", async () => {
    scratch = await mkdtemp(join(tmpdir(), "lethal-pr226-w1-"));
    made.push(scratch);
    const gw = join(scratch, "gate-worktree");
    // No real command ever runs: the runner is a fake that records the argv and then stops the gate.
    const argvs: string[][] = [];
    const stop = new Error("stopped by the fake runner");
    const fakeRun = async (argv: string[]) => {
      argvs.push(argv);
      throw stop;
    };
    const d = realDeps(scratch, { gateWorktree: gw, run: fakeRun });
    // No worktree yet: the first command is `git worktree add <gw>`.
    await expect(d.runGate("c0ffee", {}, async () => {})).rejects.toBe(stop);
    // A worktree there: the first command is `git -C <gw> checkout`.
    await mkdir(gw);
    await expect(d.runGate("c0ffee", {}, async () => {})).rejects.toBe(stop);
    expect(argvs.length).toBe(2);
    expect(argvs[0]).toContain(gw);
    expect(argvs[1]).toEqual(["git", "-C", gw, "checkout", "--detach", "c0ffee"]);
    expect(argvs.flat()).not.toContain(GATE_WORKTREE);
  });

  test("privateRealDeps: root, worktree under it, and the log is <root>/private/update.log", async () => {
    scratch = await mkdtemp(join(tmpdir(), "lethal-pr226-log-"));
    made.push(scratch);
    const d = privateRealDeps(scratch);
    expect(d.root).toBe(scratch);
    expect(d.gateWorktree).toBe(join(scratch, "gate-worktree"));
    await d.log("a line");
    await d.log("another");
    expect(await readFile(join(scratch, "private", "update.log"), "utf8")).toBe(
      "a line\nanother\n",
    );
  });

  test("a stale .gated (legs missing): the candidate is judged at the script's own commit, and the re-gate of current is never called", async () => {
    const w = await world({ legsByCommit: { [GATED_COMMIT]: ["C"] } });
    const sharedBefore = await snap(root);
    // Caught, so a re-gate of current (which needs <root>/current) fails by assertion, not by a crash.
    const r = await w.run().catch((e: unknown) => ({ outcome: `threw ${String(e)}` }));
    expect(w.seen.logs.join("\n")).not.toMatch(/re-gating current/);
    expect(w.seen.envs.filter((e) => e.LETHAL_ALRUNNER_V3_CANDIDATE !== "1")).toEqual([]);
    expect(r.outcome).toBe("pass");
    // One gate only: the candidate's, at self. A re-gate of current would be a second run, at self,
    // and would write <root>/regate.
    expect(w.seen.gates).toEqual([FIXED_COMMIT]);
    expect(w.seen.envs[0]?.LETHAL_ALRUNNER_V3_CANDIDATE).toBe("1");
    expect(existsSync(join(priv, "regate"))).toBe(false);
    expect(await snap(root)).toBe(sharedBefore);
    const g = parseGated(await readFile(join(priv, "builds", TAG, ".gated"), "utf8"), "x");
    expect(g.lethalCommit).toBe(FIXED_COMMIT);
  });

  test("a stale .gated and a script commit that cannot serve: refused by name, nothing gated, nothing re-gated", async () => {
    const w = await world({
      legsByCommit: { [GATED_COMMIT]: ["C"] },
      ancestor: () => false, // not on origin/master
    });
    await expect(w.run()).rejects.toThrow(/al-runner-v3-private-refused.*origin\/master/);
    expect(w.seen.gates).toEqual([]);
    expect(existsSync(join(priv, "regate"))).toBe(false);
    // The lock was released on the refusal.
    expect(existsSync(join(priv, ".gate.lock"))).toBe(false);
  });

  // R1258 (PR-518), PR-515's case. Red: drop the gateInputsMovedSince line from missingLegsOf.
  test("R1258: a keep rule changed since .gated: the candidate is judged at the script's commit, the file named", async () => {
    const w = await world({
      inputsMovedAt: { [GATED_COMMIT]: ["packages/runner/src/al-runner-server.ts"] },
    });
    const r = await w.run();
    expect(r.outcome).toBe("pass");
    expect(w.seen.gates).toEqual([FIXED_COMMIT]);
    expect(w.seen.logs.join("\n")).toContain(
      `private: .gated's lethalCommit ${GATED_COMMIT} predates a change to the gate's own input(s) packages/runner/src/al-runner-server.ts; the candidate is judged at ${FIXED_COMMIT}`,
    );
  });

  // R1258, the other direction. Red (measured): make missingLegsOf add a moved file whatever git answered.
  test("R1258: nothing moved: the candidate is judged at .gated's commit", async () => {
    const w = await world({});
    expect((await w.run()).outcome).toBe("pass");
    expect(w.seen.gates).toEqual([GATED_COMMIT]);
  });
});

describe("R1258: the gate's own input files (PR-518)", () => {
  test("every listed file exists, and every glob matches the itest, its judge and the v3 baselines", () => {
    const repo = dirname(import.meta.dir);
    for (const f of V3_GATE_INPUT_FILES) {
      const hits = f.includes("*") ? [...new Bun.Glob(f).scanSync({ cwd: repo })] : [f];
      expect(hits.length).toBeGreaterThan(0);
      for (const h of hits) expect(existsSync(join(repo, h))).toBe(true);
    }
    // Bun.Glob answers with the platform's separator (backslashes on Windows CI); git's pathspecs use "/".
    const v3 = [...new Bun.Glob("packages/runner/itest/al-runner-v3*").scanSync({ cwd: repo })].map(
      (p) => p.replaceAll("\\", "/"),
    );
    expect(v3).toContain("packages/runner/itest/al-runner-v3.itest.ts");
    expect(v3).toContain("packages/runner/itest/al-runner-v3-gate.ts");
    expect(v3).toContain("packages/runner/itest/al-runner-v3.tables.baseline.json");
    expect(V3_GATE_INPUT_FILES).toContain("packages/runner/itest/gate-expected.ts");
    expect(V3_GATE_INPUT_FILES).toContain("packages/runner/src/al-runner-v3-contract.ts");
  });

  // Red: drop the `v3-*` entry, or a fixture's table: a changed table of such a leg then leaves `current` as gated.
  test("R1595: every file of itest/ that the gate imports, itself or through another, is covered", () => {
    const itest = join(dirname(import.meta.dir), "packages/runner/itest");
    const seen = new Set(["al-runner-v3.itest"]);
    for (const file of seen)
      for (const [, to] of readFileSync(join(itest, `${file}.ts`), "utf8").matchAll(
        /\bfrom "\.\/([\w.-]+)"/g,
      ))
        if (to !== undefined) seen.add(to);
    for (const leg of ["v3-baseline-timeout-leg", "v3-lend-leg", "wrapped-fixture"])
      expect(seen).toContain(leg);
    const globs = V3_GATE_INPUT_FILES.map((f) => new Bun.Glob(f));
    expect(
      [...seen].filter((f) => !globs.some((g) => g.match(`packages/runner/itest/${f}.ts`))),
    ).toEqual([]);
  });

  test("staleCause names missing legs as before, and moved files apart", () => {
    expect(staleCause("abc", ["O1", "N1S"])).toBe(
      ".gated's lethalCommit abc predates leg(s) O1,N1S of V3_GATE_LEGS",
    );
    expect(staleCause("abc", ["O1", "changed since: scripts/refusal-family.ts"])).toBe(
      ".gated's lethalCommit abc predates leg(s) O1 of V3_GATE_LEGS and a change to the gate's own input(s) scripts/refusal-family.ts",
    );
  });

  // A real git history in a scratch repo: never the checkout's own.
  linuxOnly("gateInputsMovedIn, against real git", () => {
    let repo = "";
    const git = async (...a: string[]) => runToLog(["git", "-C", repo, ...a]);
    const commitFile = async (path: string, text: string) => {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), text);
      await git("add", "-A");
      await git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", path);
      return (await git("rev-parse", "HEAD")).trim();
    };
    beforeEach(async () => {
      repo = await mkdtemp(join(tmpdir(), "r1258-"));
      await git("init", "-q");
    });
    afterEach(async () => {
      await rm(repo, { recursive: true, force: true });
    });

    // Red: drop a file from V3_GATE_INPUT_FILES, or filter the output to nothing.
    test("a keep-apps change after the gated commit is named; an unlisted file is not", async () => {
      const gated = await commitFile("scripts/pr363-legc-keep-apps.ts", "v1\n");
      await commitFile("README.md", "unrelated\n");
      expect(await gateInputsMovedIn(repo, gated)).toEqual([]);
      await commitFile("scripts/pr363-legc-keep-apps.ts", "v2\n");
      expect(await gateInputsMovedIn(repo, gated)).toEqual(["scripts/pr363-legc-keep-apps.ts"]);
    });

    // The glob entry, through git's own pathspec matching. Red: drop the al-runner-v3* entry.
    test("a v3 baseline change after the gated commit is named through the glob entry", async () => {
      const gated = await commitFile(
        "packages/runner/itest/al-runner-v3.tables.baseline.json",
        "{}\n",
      );
      await commitFile("packages/runner/itest/bcdev.baseline.json", "{}\n");
      expect(await gateInputsMovedIn(repo, gated)).toEqual([]);
      await commitFile("packages/runner/itest/al-runner-v3.tables.baseline.json", '{"a":1}\n');
      expect(await gateInputsMovedIn(repo, gated)).toEqual([
        "packages/runner/itest/al-runner-v3.tables.baseline.json",
      ]);
    });

    // Red: catch git's failure and return []. Unknown is not "unchanged".
    test("an unknown commit throws by name, never reads as nothing moved", async () => {
      await commitFile("README.md", "x\n");
      await expect(gateInputsMovedIn(repo, "0".repeat(40))).rejects.toThrow(
        /git .*diff --name-only/,
      );
    });
  });
});
