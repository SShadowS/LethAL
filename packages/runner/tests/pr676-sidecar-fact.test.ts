// PR-676 (R1327 step 1): the sidecar-channel fact's judge. Pure: six fake answers in, one verdict out.
import { describe, expect, test } from "bun:test";
import {
  ENTRY_CARRY_PREFIX,
  ENTRY_DEAD_PREFIX,
  ENTRY_MODES,
  type EntryMode,
  type EntryRow,
  type EntryRun,
} from "../src/al-runner-v3-contract";
import {
  SIDECAR_CHANNELS,
  SIDECAR_FACT,
  SIDECAR_NONE,
  SIDECAR_REFUSED,
  type SidecarPolicy,
  judgeSidecarFact,
  resourcesHashCount,
} from "../src/al-runner-v3-sidecar-fact";

type Kv = Record<string, string>;
type Role = "def" | "e2" | "ctrl";
const CU = "Codeunit50805";
const SENT: Record<string, string> = { e0: "MUT-Z", e1: "MUT-A", e2: "MUT-B" };
const POLICY: SidecarPolicy = {
  commit: "2dc353892",
  blobSha: "21bf09015b108bbdcf6dba89b1a365a56ad7b32d",
};

const SHAPE: Record<EntryMode, readonly (readonly [string, string])[]> = {
  "T-flag": [
    ["e1", "A_Reader1"],
    ["e1", "B_Writer"],
    ["e1", "C_Reader2"],
    ["e2", "A_Reader1"],
  ],
  "T-plain": [
    ["e1", "A_Reader1"],
    ["e1", "B_Writer"],
    ["e1", "C_Reader2"],
    ["e2", "A_Reader1"],
  ],
  "C-method": [
    ["e0", "A_Reader1"],
    ["e0", "B_Writer"],
    ["e0", "C_Reader2"],
    ["e1", "B_Writer"],
    ["e2", "A_Reader1"],
  ],
};

const all = (v: string): Kv => Object.fromEntries(SIDECAR_CHANNELS.map((k) => [k, v]));
const text = (kv: Kv) => `MEASURED ${SIDECAR_CHANNELS.map((k) => `${k}=${kv[k]}`).join(" ")}`;

/** current's readings: every reader NONE, the control the value its own entry wrote. `patch` edits one role's values. */
type Patch = (run: { replay: boolean; mode: EntryMode }, role: Role, kv: Kv) => Kv;
function rowsFor(mode: EntryMode, replay: boolean, patch?: Patch): EntryRow[] {
  return SHAPE[mode].map(([entry, m], i, rows) => {
    const name = `${CU}.${m}`;
    if (m === "B_Writer") return { entry, name, status: "pass", message: undefined };
    const isCtrl = m === "C_Reader2";
    let kv = isCtrl ? all(SENT[entry] ?? "") : all(SIDECAR_NONE);
    const role: Role | undefined =
      i === 0 ? "def" : isCtrl ? "ctrl" : i === rows.length - 1 ? "e2" : undefined;
    if (role !== undefined && patch !== undefined) kv = patch({ replay, mode }, role, kv);
    return { entry, name, status: "fail", message: text(kv) };
  });
}
const runsOf = (patch?: Patch, drop?: (r: EntryRun) => boolean): EntryRun[] =>
  [false, true].flatMap((replay) =>
    ENTRY_MODES.map(
      (mode): EntryRun => ({ replay, mode, answer: { rows: rowsFor(mode, replay, patch) } }),
    ).filter((r) => drop === undefined || !drop(r)),
  );

describe("PR-676: judgeSidecarFact", () => {
  test("current's readings: matches, and the measured text names the policy blob", () => {
    const f = judgeSidecarFact(runsOf(), POLICY, "resourcesHash on 14 of 14 entry summaries");
    expect(f.fact).toBe(SIDECAR_FACT);
    expect(f.kind).toBe("capability");
    expect(f.verdict).toBe("matches");
    expect(f.measured).toContain(`policy.txt blob ${POLICY.blobSha} at al-runner 2dc353892`);
    expect(f.measured).toContain("resourcesHash on 14 of 14");
    for (const k of SIDECAR_CHANNELS) expect(f.measured).toContain(`${k} first=NONE e2=NONE`);
  });

  test("e2 reading an earlier entry's value, on one channel in one run: diverged (carry)", () => {
    const f = judgeSidecarFact(
      runsOf((run, role, kv) =>
        role === "e2" && run.replay && run.mode === "T-plain" ? { ...kv, regexcache: "MUT-A" } : kv,
      ),
      POLICY,
    );
    expect(f.verdict).toBe("diverged");
    expect(f.measured.startsWith(ENTRY_CARRY_PREFIX)).toBe(true);
    expect(f.measured).toContain("replay=1 T-plain regexcache e2=MUT-A");
  });

  test("a first reader seeing a value: diverged (carried from an earlier request on the daemon)", () => {
    const f = judgeSidecarFact(
      runsOf((run, role, kv) =>
        role === "def" && !run.replay && run.mode === "C-method"
          ? { ...kv, appcontext: "MUT-B" }
          : kv,
      ),
      POLICY,
    );
    expect(f.verdict).toBe("diverged");
    expect(f.measured).toContain("appcontext first=MUT-B (from an earlier request)");
  });

  test("a dead control (the writer's own entry reads NONE): unmeasurable (dead probe), never matches", () => {
    const f = judgeSidecarFact(
      runsOf((_run, role, kv) => (role === "ctrl" ? { ...kv, file: SIDECAR_NONE } : kv)),
      POLICY,
    );
    expect(f.verdict).toBe("unmeasurable");
    expect(f.measured.startsWith(ENTRY_DEAD_PREFIX)).toBe(true);
    expect(f.measured).toContain("the file control reads NONE");
  });

  test("a missing run or a failed run: unmeasurable (no answer)", () => {
    const missing = judgeSidecarFact(
      runsOf(undefined, (r) => r.replay && r.mode === "T-flag"),
      POLICY,
    );
    expect(missing.verdict).toBe("unmeasurable");
    expect(missing.measured).toContain("no answer: replay=1 T-flag: no run");
    const failed = runsOf().map(
      (r): EntryRun =>
        !r.replay && r.mode === "C-method" ? { ...r, answer: { failed: "daemon died" } } : r,
    );
    expect(judgeSidecarFact(failed, POLICY).measured).toContain("C-method: daemon died");
  });

  test("a reader that does not report a channel: unmeasurable", () => {
    const f = judgeSidecarFact(
      runsOf().map((r) => ({
        ...r,
        answer: {
          rows: ("rows" in r.answer ? r.answer.rows : []).map((x) => ({
            ...x,
            message: x.message?.replace(/ file=\S+/, ""),
          })),
        },
      })),
      POLICY,
    );
    expect(f.verdict).toBe("unmeasurable");
    expect(f.measured).toContain("the readers do not report file");
  });

  test("the wrong rows (a writer that errored): unmeasurable, naming the errored row's message", () => {
    const runs = runsOf().map(
      (r): EntryRun => ({
        ...r,
        answer: {
          rows: ("rows" in r.answer ? r.answer.rows : []).map((x) =>
            x.name.endsWith("B_Writer")
              ? { ...x, status: "error", message: "NotRun: refused by policy" }
              : x,
          ),
        },
      }),
    );
    const f = judgeSidecarFact(runs, POLICY);
    expect(f.verdict).toBe("unmeasurable");
    expect(f.measured).toContain("first message: NotRun: refused by policy");
  });

  // Review blocker: a sidecar that never starts refuses the four sidecar channels while `file` (al-runner's own store)
  // reads clean. Red: count a channel refused on every read as "cannot carry" (the old rule): this read `matches`.
  test("the sidecar channels refused and only `file` clean: unmeasurable, never matches", () => {
    const f = judgeSidecarFact(
      runsOf((_run, _role, kv) => ({ ...all(SIDECAR_REFUSED), file: kv.file ?? "" })),
      POLICY,
    );
    expect(f.verdict).toBe("unmeasurable");
    for (const k of ["appcontext", "culture", "threadslot", "regexcache"])
      expect(f.measured).toContain(`${k} is refused`);
  });

  test("one channel refused on every read: unmeasurable", () => {
    const f = judgeSidecarFact(
      runsOf((_run, _role, kv) => ({ ...kv, regexcache: SIDECAR_REFUSED })),
      POLICY,
    );
    expect(f.verdict).toBe("unmeasurable");
    expect(f.measured).toContain("regexcache is refused");
  });

  test("a carry on a live channel still diverges beside a refused one", () => {
    const f = judgeSidecarFact(
      runsOf((_run, role, kv) => ({
        ...kv,
        regexcache: SIDECAR_REFUSED,
        ...(role === "e2" ? { appcontext: "MUT-A" } : {}),
      })),
      POLICY,
    );
    expect(f.verdict).toBe("diverged");
  });

  test("every channel refused on every read: unmeasurable, never an empty matches", () => {
    const f = judgeSidecarFact(
      runsOf(() => all(SIDECAR_REFUSED)),
      POLICY,
    );
    expect(f.verdict).toBe("unmeasurable");
    expect(f.measured).toContain("file is refused");
  });

  test("a channel refused on some reads only: unmeasurable (dead probe)", () => {
    const f = judgeSidecarFact(
      runsOf((run, role, kv) =>
        role === "e2" && run.mode === "T-flag" ? { ...kv, appcontext: SIDECAR_REFUSED } : kv,
      ),
      POLICY,
    );
    expect(f.verdict).toBe("unmeasurable");
    expect(f.measured).toContain("replay=0 T-flag: appcontext is refused");
  });

  test("no policy sha: unmeasurable even on clean readings", () => {
    const f = judgeSidecarFact(runsOf(), { error: "gh: HTTP 404" });
    expect(f.verdict).toBe("unmeasurable");
    expect(f.measured).toContain("policy.txt unreadable: gh: HTTP 404");
  });
});

describe("PR-676: resourcesHashCount", () => {
  test("counts only non-empty string hashes", () => {
    expect(
      resourcesHashCount([
        [{ resourcesHash: "ab" }, { resourcesHash: "" }],
        [{}, { resourcesHash: 3 }],
      ]),
    ).toBe("resourcesHash on 1 of 4 entry summaries");
  });
});
