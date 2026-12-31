// R586c: per-build pins in the al-runner v3 gate (design `/coord/handoff/R-586c/design.md`,
// pre-commitment r18). Pure: no IO except reading the itest's own source text for wiring checks.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  V3_DEFECT_FACTS,
  V3_LEG_C_FACTS,
  V3_WARN_FACTS,
  classifyLegC,
  classifyLegT,
  classifyXb,
  judgeLegT,
  recordRefusal,
} from "../itest/al-runner-v3-gate";
import { TABLES_KNOWN_DIFFERENCES } from "../itest/al-runner-v3-tables-known";
import { type NormalizedMutant, compareMutants } from "../itest/mutant-equality";
import {
  BC_END_OF_TEST_TEXT,
  BC_HTTP_HUB_TEXT,
  LOGIN_REPLAY_FACT_ID,
  STALE_BUFFER_OLDER_PREFIX,
  STOP_EARLIER_KILLER_FACT,
  TAIL_CUT_FACT,
  V3_CAPABILITY_FACTS,
  V3_CARRY_FACT,
  V3_ENTRY_FACTS,
} from "../src/al-runner-v3-contract";
import type { V3ContractResult } from "../src/al-runner-v3-contract";
import { V3_COVERAGE_FACTS } from "../src/al-runner-v3-coverage-facts";
import {
  type V3BuildPin,
  V3_BUILD_PINS,
  applyTPin,
  findV3Pin,
  pinPattern,
  serveRowFieldsFor,
  sleepRuleRetiredFor,
  undoTPin,
} from "../src/al-runner-v3-pins";

const VERSION = "al-runner 3.0.0-alpha.5 (07342060e)";
const SHA = "fd4d6d406a2f2170fccfe13413d51bbb1317b78b3ef5af3800ca9a6009b51db2";
const flip = (s: string): string => `${s.slice(0, -1)}${s.endsWith("0") ? "1" : "0"}`;
const pin = findV3Pin(VERSION, SHA);
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("expected a value");
  return v;
};
const SEVEN = [
  "none-selected-exit",
  "quoted-name-unselectable",
  "refusal-cascade",
  "sleep-is-noop",
  "upstream-compile-errors",
  "refusal-row-shape",
  "duplicate-key-insert-raises",
];

// The alpha.5 readings, byte for byte from the 6eddda0b gate.log and R705's legC-alpha5.log.
const ALPHA5: Record<string, { verdict: string; measured: string }> = {
  "none-selected-exit": { verdict: "gone", measured: "exit 6, stdout 0 rows" },
  "quoted-name-unselectable": { verdict: "gone", measured: "exit 0" },
  "refusal-cascade": {
    verdict: "gone",
    measured:
      '[{"codeunit":50654,"method":"LaterFails","name":"Codeunit50654.LaterFails","status":"fail","durationMs":0,"message":"later","notRun":false}] exit 1',
  },
  "sleep-is-noop": {
    verdict: "gone",
    measured:
      'N=3: 46 ms [{"codeunit":50660,"method":"ShortSleep","name":"Codeunit50660.ShortSleep","status":"pass","durationMs":0,"notRun":false},{"codeunit":50660,"method":"LongSleepA","name":"Codeunit50660.LongSleepA","status":"error","durationMs":0,"message":"Test exceed; no flag: 38 ms',
  },
  "upstream-compile-errors": { verdict: "gone", measured: "exit 3 null" },
  "refusal-row-shape": {
    verdict: "gone",
    measured: `[{"codeunit":50653,"method":"HttpGet","name":"Codeunit50653.HttpGet","status":"fail","durationMs":0,"message":"${BC_HTTP_HUB_TEXT}","notRun":false}] exit 1`,
  },
  "duplicate-key-insert-raises": {
    verdict: "refused",
    measured:
      '[{"codeunit":50655,"method":"DuplicateNamedKey","name":"Codeunit50655.DuplicateNamedKey","status":"error","durationMs":0,"message":"NotRun: out-of-scope: the test ends while the error of a duplicate-key Insert into table Probe Row is deferred: whether the test runner raises it at the end of the test is not pinned","notRun":true}] exit 7',
  },
};

describe("R586c pins: the key", () => {
  test("P-key-1: the exact version and sha find the alpha.5 pin", () => {
    expect(pin?.id).toBe("alpha.5-07342060e");
  });
  test("P-key-2: another sha, another version, or alpha.2 finds nothing", () => {
    expect(findV3Pin(VERSION, flip(SHA))).toBeUndefined();
    expect(findV3Pin(`${VERSION} `, SHA)).toBeUndefined();
    expect(findV3Pin("al-runner 3.0.0-alpha.5 (07342060f)", SHA)).toBeUndefined();
    expect(findV3Pin("alrunner 3.0.0-alpha.2 (91253f2d6)", SHA)).toBeUndefined();
    expect(findV3Pin("alrunner 3.0.0-alpha.2 (91253f2d6)", "0".repeat(64))).toBeUndefined();
  });
  test("P-lookup: names on Object.prototype are never a pinned fact or a pin", () => {
    const legC = need(pin).legC;
    for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const r = classifyLegC([{ fact: k, verdict: "gone", measured: "x" }], [], 1, [], legC);
      expect(r.lines.join("\n")).not.toMatch(/pin-mismatch|pinned:/);
      expect(r.outcome).toBe("gate-fail");
      expect(findV3Pin(k, k)).toBeUndefined();
    }
  });
});

describe("R586c pins: the table", () => {
  test("P-meta-1: exactly the seven facts, all defect facts; a differing one names its issue", () => {
    const legC = need(pin).legC;
    expect(Object.keys(legC).sort()).toEqual([...SEVEN].sort());
    for (const [k, p] of Object.entries(legC)) {
      expect((V3_DEFECT_FACTS as readonly string[]).includes(k)).toBe(true);
      if (p.bc === "differs") expect(p.issue).toMatch(/^https:\/\/github\.com\/.+\/issues\/\d+$/);
    }
    expect(legC["duplicate-key-insert-raises"]?.verdict).toBe("refused");
    expect(legC["duplicate-key-insert-raises"]?.issue).toMatch(/issues\/5788$/);
    for (const k of SEVEN.filter((s) => s !== "duplicate-key-insert-raises"))
      expect(legC[k]?.verdict).toBe("gone");
  });
  test("P-meta-2: the seven T keys are the known killed -> survived rows, distinct", () => {
    const rows = need(pin).legT.rows;
    expect(rows.length).toBe(7);
    expect(new Set(rows.map((r) => r.key)).size).toBe(7);
    for (const r of rows) {
      const d = TABLES_KNOWN_DIFFERENCES.find((x) => x[0] === r.key);
      expect(d?.[1]).toBe("killed");
      expect(d?.[2]).toBe("survived");
      expect(r.verdict).toBe("error");
      expect(r.errorClass).toBe("runner-refused");
      expect(r.killingTest).toBeNull();
      expect(r.issue).toMatch(/issues\/5788$/);
    }
    expect(need(pin).legT.counts).toEqual({ killed: 298, survived: 47, noCoverage: 66 });
    expect(need(pin).legT.total).toBe(418);
  });
  test("P-meta-3: patterns are anchored, flagless, escape every dot; only sleep has a cut and an extra", () => {
    for (const [k, p] of Object.entries(need(pin).legC)) {
      expect(p.measured.flags).toBe("");
      expect(p.measured.source.startsWith("^")).toBe(true);
      expect(p.measured.source.endsWith("$")).toBe(true);
      expect(/(?<!\\)\./.test(p.measured.source)).toBe(false);
      expect(p.measured.source.includes('[^"]*')).toBe(k === "sleep-is-noop");
      expect(p.extra !== undefined).toBe(k === "sleep-is-noop");
    }
  });
  test("P-meta-3: pinPattern matches only the literal template, numbers free", () => {
    const t = "a.b (c) [d] | e? {n} ms";
    const re = pinPattern(t);
    expect(re.test("a.b (c) [d] | e? 12 ms")).toBe(true);
    expect(re.test("aXb (c) [d] | e? 12 ms")).toBe(false);
    expect(re.test("a.b (c) [d] | e? ms")).toBe(false);
    expect(re.test("xa.b (c) [d] | e? 12 ms")).toBe(false);
    expect(pinPattern("p {cut} q").test("p zz q")).toBe(false);
    expect(pinPattern("p {cut} q", { cut: true }).test("p zz q")).toBe(true);
  });
  test("P-meta-4: sha is 64 lowercase hex; ids and pairs are unique", () => {
    for (const p of V3_BUILD_PINS) expect(p.binarySha256).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(V3_BUILD_PINS.map((p) => p.id)).size).toBe(V3_BUILD_PINS.length);
    expect(new Set(V3_BUILD_PINS.map((p) => `${p.version}|${p.binarySha256}`)).size).toBe(
      V3_BUILD_PINS.length,
    );
  });
  test("P-bind: each pattern matches alpha.5's logged text, not alpha.2's reading or a one-character change", () => {
    const legC = need(pin).legC;
    for (const k of SEVEN) {
      const p = need(legC[k]);
      expect(p.measured.test(need(ALPHA5[k]).measured)).toBe(true);
      expect(p.measured.test(`${need(ALPHA5[k]).measured}!`)).toBe(false);
    }
    const casc = need(legC["refusal-cascade"]).measured;
    expect(
      casc.test(
        need(ALPHA5["refusal-cascade"]).measured.replace('"notRun":false', '"notRun":true'),
      ),
    ).toBe(false);
    const sl = need(ALPHA5["sleep-is-noop"]).measured;
    expect(
      need(legC["sleep-is-noop"]).measured.test(sl.replace('"status":"error"', '"status":"pass"')),
    ).toBe(false);
    // M2: a one-character change at a `.` of the hub text must not match (an unescaped `.` would).
    const hub = need(ALPHA5["refusal-row-shape"]).measured;
    const variant = hub.replace("requirements.", "requirements,");
    expect(variant).not.toBe(hub);
    expect(need(legC["refusal-row-shape"]).measured.test(variant)).toBe(false);
  });
  test("P-bind: sleep's extra wants the no-flag wall under 1000 ms", () => {
    const extra = need(need(pin).legC["sleep-is-noop"]?.extra);
    expect(extra(need(ALPHA5["sleep-is-noop"]).measured)).toBe(true);
    expect(extra("N=3: 46 ms [x]; no flag: 1000 ms")).toBe(false);
    expect(extra("N=3: 46 ms [x]; no flag: 999 ms")).toBe(true);
    expect(extra("no wall here")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Leg C
// ---------------------------------------------------------------------------------------------

/** The 63 facts as alpha.5 read them (stale-buffer-served, R1201, and dotnet-refusal-parses, R1585, set to matches: not measured there): login-replay (PR-918), refusal-cause-parses (R1461), the 4 coverage facts, 9 defect, 18 contract, 1 warn, 8 capability, the carry fact, stop-groups, the 14 entry facts, stop-groups-earlier-killer, tail-cut-keeps-rows and serve-keep-clean (all matches). */
function alpha5Facts(): { fact: string; verdict: string; measured?: string }[] {
  const facts: { fact: string; verdict: string; measured?: string }[] = [];
  for (const d of V3_DEFECT_FACTS) {
    const a = ALPHA5[d];
    facts.push(
      a !== undefined ? { fact: d, ...a } : { fact: d, verdict: "defect-present", measured: "x" },
    );
  }
  for (let i = 1; i <= 18; i++)
    facts.push({ fact: `contract-${i}`, verdict: "matches", measured: "ok" });
  facts.push({ fact: "serve-keep-reasons", verdict: "matches", measured: "ok" });
  for (const c of V3_CAPABILITY_FACTS) facts.push({ fact: c, verdict: "matches", measured: "ok" });
  // PR-340: the carry fact has no per-build pin entry, so every pin judges it by the default table (matches).
  facts.push({ fact: V3_CARRY_FACT, verdict: "matches", measured: "ok" });
  facts.push({ fact: "stop-groups", verdict: "matches", measured: "ok" }); // PR-342
  for (const e of V3_ENTRY_FACTS) facts.push({ fact: e, verdict: "matches", measured: "ok" }); // PR-442
  for (const f of [
    STOP_EARLIER_KILLER_FACT,
    TAIL_CUT_FACT,
    ...V3_COVERAGE_FACTS,
    "serve-keep-clean",
    LOGIN_REPLAY_FACT_ID, // PR-918
    "refusal-cause-parses", // R1461
    "dotnet-refusal-parses", // R1585
    "stale-buffer-served", // R1201
  ])
    facts.push({ fact: f, verdict: "matches", measured: "ok" }); // PR-452, R1390, R1389
  return facts;
}
const withFact = (
  facts: ReturnType<typeof alpha5Facts>,
  fact: string,
  o: { verdict?: string; measured?: string },
) => facts.map((f) => (f.fact === fact ? { ...f, ...o } : f));
const runC = (facts: ReturnType<typeof alpha5Facts>, withPin = true) =>
  classifyLegC(
    facts,
    V3_DEFECT_FACTS,
    V3_LEG_C_FACTS,
    V3_WARN_FACTS,
    withPin ? need(pin).legC : undefined,
  );

describe("R586c leg C: the pin", () => {
  test("the 63 facts: 4 coverage, 9 defect, 18 contract, 3 warn, 8 capability, the carry fact (no pin entry), stop-groups, 14 entry facts, stop-groups-earlier-killer, tail-cut-keeps-rows, serve-keep-clean, login-replay, stale-buffer-served", () => {
    expect(V3_LEG_C_FACTS).toBe(63);
    expect(alpha5Facts().length).toBe(V3_LEG_C_FACTS);
  });
  test("C-pin-1: alpha.5's readings with the pin pass, with seven pinned lines and no held line", () => {
    const r = runC(alpha5Facts());
    expect(r.outcome).toBe("pass");
    expect(r.lines.filter((l) => l.startsWith("pinned: ")).length).toBe(7);
    expect(r.lines.some((l) => l.startsWith("held:") || l.includes("pin-mismatch"))).toBe(false);
    expect(r.lines.find((l) => l.includes("duplicate-key-insert-raises"))).toMatch(/issues\/5788/);
  });
  test("C-pin-2: the same readings with no pin are held: six gone and one refused", () => {
    const r = runC(alpha5Facts(), false);
    expect(r.outcome).toBe("held");
    expect(r.lines.filter((l) => l.includes("-> gone")).length).toBe(6);
    expect(r.lines.filter((l) => l.includes("-> refused")).length).toBe(1);
    expect(r.lines.some((l) => l.startsWith("pinned:"))).toBe(false);
  });
  test("C-pin-3: per fact, a one-character change or alpha.2's reading is exactly held; diverged is gate-fail", () => {
    for (const k of SEVEN) {
      const base = alpha5Facts();
      const one = runC(withFact(base, k, { measured: `${need(ALPHA5[k]).measured}!` }));
      expect(one.outcome, `${k} one character`).toBe("held");
      expect(one.lines.filter((l) => l.startsWith("pinned: ")).length, `${k} others`).toBe(6);
      expect(one.lines.some((l) => l.startsWith(`pin-mismatch: ${k}:`))).toBe(true);
      const old = runC(withFact(base, k, { verdict: "defect-present" }));
      expect(old.outcome, `${k} defect-present`).toBe("held");
      expect(old.lines.filter((l) => l.startsWith("pinned: ")).length).toBe(6);
      const div = runC(withFact(base, k, { verdict: "diverged" }));
      expect(div.outcome, `${k} diverged`).toBe("gate-fail");
    }
  });
  test("C-pin-3b: sleep's no-flag wall of 1000 ms or more is held", () => {
    const slow = need(ALPHA5["sleep-is-noop"]).measured.replace(
      "no flag: 38 ms",
      "no flag: 1500 ms",
    );
    expect(runC(withFact(alpha5Facts(), "sleep-is-noop", { measured: slow })).outcome).toBe("held");
  });
  test("C-pin-4: refusal-row-shape with the web-service text (unlike-bc) is gate-fail", () => {
    const r = runC(
      withFact(alpha5Facts(), "refusal-row-shape", {
        verdict: "unlike-bc",
        measured: "[{... web-service text ...}] exit 1",
      }),
    );
    expect(r.outcome).toBe("gate-fail");
  });
  test("C-pin-5: duplicate-key read as gone with the pinned refusal text is held, and not a pin pass", () => {
    const r = runC(
      // The pinned refusal text but read as `gone`: only the verdict compare can refuse it.
      withFact(alpha5Facts(), "duplicate-key-insert-raises", { verdict: "gone" }),
    );
    expect(r.outcome).toBe("held");
    expect(r.lines.some((l) => l.startsWith("pinned: duplicate-key"))).toBe(false);
  });
  test("C-pin-5b: duplicate-key read as gone with BC's end-of-test text is held", () => {
    const r = runC(
      withFact(alpha5Facts(), "duplicate-key-insert-raises", {
        verdict: "gone",
        measured: `[{"status":"fail","message":"${BC_END_OF_TEST_TEXT}","notRun":false}] exit 1`,
      }),
    );
    expect(r.outcome).toBe("held");
    expect(r.lines.some((l) => l.startsWith("pinned: duplicate-key"))).toBe(false);
  });
  test("C-pin-6: an unpinned defect fact moving beside a full pin is held, not pass", () => {
    const r = runC(withFact(alpha5Facts(), "codeunit-runs-whole", { verdict: "gone" }));
    expect(r.outcome).toBe("held");
  });
  test("a wrong fact count is still gate-fail first", () => {
    expect(runC(alpha5Facts().slice(1)).outcome).toBe("gate-fail");
  });
});

// ---------------------------------------------------------------------------------------------
// X (b)
// ---------------------------------------------------------------------------------------------

describe("R586c X (b): the pinned shape", () => {
  const m1 = {
    exitCode: 3,
    passed: 0,
    notRun: 0,
    parsed: true,
    compileError: true,
    passedPresent: true,
    notRunPresent: true,
    failed: 0,
    rowCount: 0,
    compilationErrorsCount: 2,
  };
  test("X-pin-1: the M1 shape is a pass with the pin, held without", () => {
    expect(classifyXb(m1, need(pin).xb)).toBe("pass");
    expect(classifyXb(m1)).toBe("held");
  });
  test("X-pin-2: alpha.2's 7/1/1 is held with the pin (never pass)", () => {
    expect(
      classifyXb(
        { exitCode: 7, passed: 1, notRun: 1, parsed: true, compileError: false },
        need(pin).xb,
      ),
    ).toBe("held");
  });
  test("X-pin-2: each other shape is not a pass", () => {
    const x = need(pin).xb;
    expect(classifyXb({ ...m1, exitCode: 2 }, x)).toBe("held");
    expect(classifyXb({ ...m1, exitCode: 7, passed: 1, notRun: 1 }, x)).toBe("held");
    expect(classifyXb({ ...m1, parsed: false }, x)).toBe("gate-fail");
    expect(classifyXb({ ...m1, compilationErrorsCount: 0 }, x)).toBe("held");
    const { compilationErrorsCount: _ce, ...noCe } = m1;
    expect(classifyXb(noCe, x)).toBe("held");
    expect(classifyXb({ ...m1, passedPresent: false }, x)).toBe("held");
    expect(classifyXb({ ...m1, notRunPresent: false }, x)).toBe("held");
    expect(classifyXb({ ...m1, failed: 1 }, x)).toBe("held");
    expect(classifyXb({ ...m1, rowCount: 1 }, x)).toBe("held");
    const { rowCount: _rc, ...noRows } = m1;
    expect(classifyXb(noRows, x)).toBe("held");
    expect(classifyXb({ ...m1, notRun: 1 }, x)).toBe("held");
    expect(classifyXb({ ...m1, passed: 1 }, x)).toBe("gate-fail");
    expect(classifyXb({ ...m1, exitCode: 101, compileError: false }, x)).toBe("gate-fail");
  });
  test("with failed absent the pinned shape still passes", () => {
    const { failed: _f, ...noFailed } = m1;
    expect(classifyXb(noFailed, need(pin).xb)).toBe("pass");
  });
});

// ---------------------------------------------------------------------------------------------
// Leg T
// ---------------------------------------------------------------------------------------------

describe("R586c leg T: the seven rows", () => {
  const keys = need(pin).legT.rows.map((r) => r.key);
  const hash = (k: string) => `h-${k.slice(0, 8)}-${k.length}`;
  const base = (key: string, verdict: string, killingTest: string | null): NormalizedMutant => ({
    key,
    verdict,
    killingTest,
    coverageFiltered: verdict === "no-coverage",
    errorClass: null,
    mutatedTextSha256: hash(key),
  });
  const ownRows: NormalizedMutant[] = [
    ...keys.map((k) => base(k, "survived", null)),
    base("K2", "killed", "T2"),
    base("K3", "survived", null),
  ];
  const bcRows: NormalizedMutant[] = [
    ...keys.map((k) => base(k, "killed", "DoubleInsertWithoutKeyTriggerRaises")),
    base("K2", "killed", "T2"),
    base("K3", "survived", null),
  ];
  const refused = (r: NormalizedMutant): NormalizedMutant => ({
    ...r,
    verdict: "error",
    errorClass: "runner-refused",
    killingTest: null,
  });
  const movedNow = ownRows.map((r) => (keys.includes(r.key) ? refused(r) : r));
  const codes = new Map(ownRows.map((r, i) => [r.key, `M${i}`]));
  const judge = (
    now: readonly NormalizedMutant[],
    o: { pinned?: boolean; counts?: [number, number, number]; extra?: object } = {},
  ) => {
    const [killed, survived, noCoverage] = o.counts ?? [298, 47, 66];
    return judgeLegT({
      classification: classifyLegT(ownRows, now, bcRows),
      compare: compareMutants(ownRows, now, { sameScheme: true }),
      own: ownRows,
      now,
      counts: { killed, survived, noCoverage },
      total: 418,
      unsupportedTests: 3,
      sleepIndex: { target: 0, test: 0 },
      knownRefusal: undefined,
      codes,
      ...(o.pinned === false
        ? {}
        : { pin: { id: need(pin).id, legT: need(pin).legT, bc: bcRows, sameScheme: true } }),
      ...o.extra,
    });
  };
  test("T-pin-1: baseline plus the seven overrides, 298/47/66: pass, pinned", () => {
    const j = judge(movedNow);
    expect(j.outcome).toBe("pass");
    expect(j.pinned).toBe(true);
    expect(j.lines).toEqual(["T: pinned 7 rows (pin alpha.5-07342060e, #5788)"]);
  });
  test("T-pin-2: the same input with no pin is held (today)", () => {
    const j = judge(movedNow, { pinned: false });
    expect(j.outcome).toBe("held");
    expect(j.pinned).toBeUndefined();
  });
  // PR-209: the unpinned own baseline is 318/64/68 over 450 (`LEG_T_OWN_COUNTS`; 298/54/66 over 418 before).
  test("T-pin-0 (B1): all seven still survived, the baseline's 318/64/68, with the pin: exactly held (no pin: pass)", () => {
    expect(
      judge(ownRows, { pinned: false, counts: [318, 64, 68], extra: { total: 450 } }).outcome,
    ).toBe("pass");
    const j = judge(ownRows, { counts: [318, 64, 68], extra: { total: 450 } });
    expect(j.outcome).toBe("held");
    expect(j.pinned).toBeUndefined();
    expect(j.lines.some((l) => l.startsWith("T: pin-mismatch: "))).toBe(true);
  });
  test("T-pin-3: six of seven moved is not a pass; the value is the worse of today and held", () => {
    const now = ownRows.map((r) => (keys.slice(1).includes(r.key) ? refused(r) : r));
    const j = judge(now);
    const today = judge(now, { pinned: false });
    expect(j.pinned).toBeUndefined();
    expect(j.outcome).toBe(today.outcome === "gate-fail" ? "gate-fail" : "held");
    expect(j.outcome).not.toBe("pass");
  });
  test("T-pin-3: seven moved plus an eighth known row moved is not a pass", () => {
    const now = movedNow.map((r) => (r.key === "K3" ? refused(r) : r));
    expect(judge(now).outcome).not.toBe("pass");
    expect(judge(now).pinned).toBeUndefined();
  });
  test("T-pin-3: one row with another errorClass is gate-fail", () => {
    const now = movedNow.map((r, i) => (i === 0 ? { ...r, errorClass: "runner-test-error" } : r));
    expect(judge(now).outcome).toBe("gate-fail");
  });
  test("T-pin-3: one refused row WITH a killing test is not a pass", () => {
    const now = movedNow.map((r, i) => (i === 0 ? { ...r, killingTest: "SomeTest" } : r));
    expect(judge(now).outcome).not.toBe("pass");
  });
  test("T-pin-3: the baseline's counts 298/54/66 with the seven moved is gate-fail", () => {
    expect(judge(movedNow, { counts: [298, 54, 66] }).outcome).toBe("gate-fail");
  });
  test("T-pin-3: Sleep index 1 + 0 and unsupportedTests 2 are gate-fail", () => {
    expect(judge(movedNow, { extra: { sleepIndex: { target: 1, test: 0 } } }).outcome).toBe(
      "gate-fail",
    );
    expect(judge(movedNow, { extra: { unsupportedTests: 2 } }).outcome).toBe("gate-fail");
  });
  test("T-pin-3: the real alpha.2 known-refusal check still applies", () => {
    expect(judge(movedNow, { extra: { knownRefusal: "x" } }).outcome).toBe("gate-fail");
  });
  test("T-pin-4: a pinned key whose baseline row is not survived: applyTPin is undefined, one mismatch line", () => {
    const changed = ownRows.map((r, i) => (i === 0 ? base(r.key, "killed", "X") : r));
    expect(applyTPin(changed, need(pin).legT)).toBeUndefined();
    expect(applyTPin(ownRows.slice(1), need(pin).legT)).toBeUndefined();
    expect(applyTPin([...ownRows, ownRows[0] as NormalizedMutant], need(pin).legT)).toBeUndefined();
    const own2 = changed;
    const j = judgeLegT({
      classification: classifyLegT(own2, movedNow, bcRows),
      compare: compareMutants(own2, movedNow, { sameScheme: true }),
      own: own2,
      now: movedNow,
      counts: { killed: 298, survived: 47, noCoverage: 66 },
      total: 418,
      unsupportedTests: 3,
      sleepIndex: { target: 0, test: 0 },
      knownRefusal: undefined,
      codes,
      pin: { id: need(pin).id, legT: need(pin).legT, bc: bcRows, sameScheme: true },
    });
    expect(j.pinned).toBeUndefined();
    expect(j.outcome).not.toBe("pass");
    expect(j.lines.filter((l) => l.startsWith("T: pin-mismatch: ")).length).toBe(1);
  });
  test("T-pin-5 (R556): a now row without a mutated-text hash is not a pass", () => {
    const now = movedNow.map((r, i) => {
      if (i !== 0) return r;
      const { mutatedTextSha256: _drop, ...rest } = r;
      return rest;
    });
    const j = judge(now);
    expect(j.outcome).not.toBe("pass");
    expect(j.pinned).toBeUndefined();
  });
  test("T-pin-6: a changed mutated-text hash on a pinned row is not a pass", () => {
    const now = movedNow.map((r, i) => (i === 0 ? { ...r, mutatedTextSha256: "other" } : r));
    const j = judge(now);
    expect(j.outcome).not.toBe("pass");
    expect(j.pinned).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// Itest wiring and the record refusal (M5)
// ---------------------------------------------------------------------------------------------

const ITEST = readFileSync(join(import.meta.dir, "..", "itest", "al-runner-v3.itest.ts"), "utf8");

describe("R586c itest wiring", () => {
  test("W-1: one findV3Pin call, the three pin arguments, and the guarded baseline compare", () => {
    expect(ITEST.match(/findV3Pin\(/g)?.length).toBe(1);
    expect(ITEST).toContain("findV3Pin(version, sha)");
    expect(ITEST).toContain("activePin?.legC");
    expect(ITEST).toContain("activePin?.xb");
    expect(ITEST).toContain("activePin?.legT");
    expect(ITEST).toMatch(
      /if \(!t\.pinned\) \{\s*try \{\s*await assertGateBaseline\(\s*t\.r,\s*TABLES_BASELINE_PATH/,
    );
    const call = ITEST.indexOf("recordRefusal(");
    expect(call).toBeGreaterThan(0);
    expect(call).toBeLessThan(ITEST.indexOf("for (const leg of LEGS)"));
  });
  test("a held X (b) on a pinned build prints the pin-mismatch line", () => {
    expect(ITEST).toContain(
      "X (b): pin-mismatch: pinned exit 3, passed 0, notRun 0, no rows, compilationErrors non-empty; read ${b7}",
    );
  });
  test("S3: the candidate seam is passed only inside legK, and only on a candidate", () => {
    expect(ITEST.match(/alRunnerCandidate/g)?.length).toBe(1);
    const k = ITEST.indexOf("async function legK(");
    const next = ITEST.indexOf("\nasync function ", k + 10);
    const at = ITEST.indexOf("alRunnerCandidate");
    expect(at).toBeGreaterThan(k);
    expect(at).toBeLessThan(next);
    expect(ITEST).toMatch(/alRunnerCandidate: true/);
    expect(ITEST).toContain("CANDIDATE ?");
  });
});

// ---------------------------------------------------------------------------------------------
// R756: the edge build 3.0.0-alpha.5+edge.20261024 (dcdf9e821), measured identical to alpha.5
// ---------------------------------------------------------------------------------------------

const EDGE_VERSION = "al-runner 3.0.0-alpha.5+edge.20261024 (dcdf9e821)";
const EDGE_SHA = "0e3139359b37a7dd9c51377b64c0ae1acdcb208545f79075e4194571bbe03890";
const edgePin = findV3Pin(EDGE_VERSION, EDGE_SHA);

// The edge readings, byte for byte from the edge gate.log (R756, 82a73bd1). For
// duplicate-key-insert-raises the "held:" line is cut at 300 characters; the full text is the leg C
// fact line (`C: duplicate-key-insert-raises = refused | ...`), also in the session warning line.
const EDGE: Record<string, { verdict: string; measured: string }> = {
  "none-selected-exit": { verdict: "gone", measured: "exit 6, stdout 0 rows" },
  "quoted-name-unselectable": { verdict: "gone", measured: "exit 0" },
  "refusal-cascade": {
    verdict: "gone",
    measured:
      '[{"codeunit":50654,"method":"LaterFails","name":"Codeunit50654.LaterFails","status":"fail","durationMs":0,"message":"later","notRun":false}] exit 1',
  },
  "sleep-is-noop": {
    verdict: "gone",
    measured:
      'N=3: 27 ms [{"codeunit":50660,"method":"ShortSleep","name":"Codeunit50660.ShortSleep","status":"pass","durationMs":0,"notRun":false},{"codeunit":50660,"method":"LongSleepA","name":"Codeunit50660.LongSleepA","status":"error","durationMs":0,"message":"Test exceed; no flag: 27 ms',
  },
  "upstream-compile-errors": { verdict: "gone", measured: "exit 3 null" },
  "refusal-row-shape": {
    verdict: "gone",
    measured:
      '[{"codeunit":50653,"method":"HttpGet","name":"Codeunit50653.HttpGet","status":"fail","durationMs":0,"message":"There was an error while executing the HTTP request, the connecting endpoint violates security requirements. Make sure you are connecting to a valid endpoint.","notRun":false}] exit 1',
  },
  "duplicate-key-insert-raises": {
    verdict: "refused",
    measured:
      '[{"codeunit":50655,"method":"DuplicateNamedKey","name":"Codeunit50655.DuplicateNamedKey","status":"error","durationMs":0,"message":"NotRun: out-of-scope: the test ends while the error of a duplicate-key Insert into table Probe Row is deferred: whether the test runner raises it at the end of the test is not pinned","notRun":true}] exit 7',
  },
};
// The seven leg-T keys the edge gate held (all survived -> error/runner-refused).
const EDGE_T_KEYS = [
  "0121538c88a9342b484d6597b43bf7bc9d138149790fb204378e0afae2086339|Data Key Probe|OnInsert|lethal.remove-assignment|1",
  "2d119c2ec73ab1ae52dbba9a46ff0f4bc4d1489684b7064c985ef4a94112ee7e|Data Key Probe|OnInsert|lethal.negate-conditional|1",
  "a811b46c95a74b761966dc4d0fd260793ba4c503b9cc6c7efd6e554acb7563d8|Data Flag Ops|InsertTwiceWithKeyTrigger|lethal.remove-assignment|1",
  "c88702df06dca2c0edbdf144edf99c2682ad63278023dbd7e46f42c9875e0364|Data Flag Ops|InsertTwiceWithKeyTrigger|lethal.toggle-blank-string|1",
  "c88702df06dca2c0edbdf144edf99c2682ad63278023dbd7e46f42c9875e0364|Data Key Probe|OnInsert|lethal.toggle-blank-string|1",
  "dd3aa023aa7fb2b7893efe181ccbf517d3ca97cbfacec07f3818c25c45c127dc|Data Key Probe|OnInsert|lethal.empty-block|1",
  "e75f9a0967677be80d3659fdc47e601d3764ac75077fb4d25c54b5f1322b2a8a|Data Flag Ops|InsertTwiceWithKeyTrigger|lethal.swap-modify-flag|1",
];

describe("R756 edge pin: the key", () => {
  test("E-key-1: the edge version and sha find the edge pin", () => {
    expect(edgePin?.id).toBe("edge-dcdf9e821");
  });
  test("E-key-2: mixed or changed keys find nothing; alpha.5's key still finds alpha.5", () => {
    expect(findV3Pin(EDGE_VERSION, SHA)).toBeUndefined();
    expect(findV3Pin(VERSION, EDGE_SHA)).toBeUndefined();
    expect(findV3Pin(EDGE_VERSION, flip(EDGE_SHA))).toBeUndefined();
    expect(findV3Pin(EDGE_VERSION.replace("dcdf9e821", "dcdf9e822"), EDGE_SHA)).toBeUndefined();
    expect(findV3Pin(VERSION, SHA)?.id).toBe("alpha.5-07342060e");
  });
  test("E-share: the two pins share one readings object (they cannot drift)", () => {
    const a = need(pin);
    const e = need(edgePin);
    expect(e.legC).toBe(a.legC);
    expect(e.legT).toBe(a.legT);
    expect(e.xb).toBe(a.xb);
    expect(e.legT.rows.map((r) => r.key).sort()).toEqual([...EDGE_T_KEYS].sort());
  });
});

describe("R808: the serve-keep pin field", () => {
  test("(f) present for 8078bcf49, alpha.6, alpha.7 and alpha.12; absent on alpha.5 and its edge builds", () => {
    const has = (id: string): boolean =>
      need(V3_BUILD_PINS.find((x) => x.id === id)).serveKeepMoved !== undefined;
    for (const id of [
      "edge-8078bcf49",
      "alpha.6-db0296678",
      "alpha.7-2c63a382e",
      "alpha.12-d4bc8d3a5",
      "edge-d72d3197d",
    ])
      expect([id, has(id)]).toEqual([id, true]);
    for (const id of ["alpha.5-07342060e", "edge-dcdf9e821", "edge-a157b2d34"])
      expect([id, has(id)]).toEqual([id, false]);
    const a12 = need(V3_BUILD_PINS.find((x) => x.id === "alpha.12-d4bc8d3a5"));
    expect(a12.serveKeepMoved).toMatchObject({ commit: "plain pass", onrunFailed: "no row" });
  });
});

describe("R756 edge pin: the edge readings are pinned and pass", () => {
  const edgeFacts = (): { fact: string; verdict: string; measured?: string }[] => {
    const facts: { fact: string; verdict: string; measured?: string }[] = [];
    for (const d of V3_DEFECT_FACTS) {
      const e = EDGE[d];
      facts.push(
        e !== undefined ? { fact: d, ...e } : { fact: d, verdict: "defect-present", measured: "x" },
      );
    }
    for (let i = 1; i <= 18; i++)
      facts.push({ fact: `contract-${i}`, verdict: "matches", measured: "ok" });
    facts.push({ fact: "serve-keep-reasons", verdict: "matches", measured: "ok" });
    for (const c of V3_CAPABILITY_FACTS)
      facts.push({ fact: c, verdict: "matches", measured: "ok" });
    facts.push({ fact: V3_CARRY_FACT, verdict: "matches", measured: "ok" }); // PR-340
    facts.push({ fact: "stop-groups", verdict: "diverged", measured: "refused" }); // PR-342: no #8564
    // PR-918: the edge build has no login-replay switch (a recorded `diverged`, `absent:`); it never fails the gate
    facts.push({ fact: LOGIN_REPLAY_FACT_ID, verdict: "diverged", measured: "absent: no switch" });
    // R1201: every build before add508f78 raises; recorded, and it never fails the gate
    facts.push({
      fact: "stale-buffer-served",
      verdict: "diverged",
      measured: `${STALE_BUFFER_OLDER_PREFIX} x`,
    });
    for (const e of V3_ENTRY_FACTS) facts.push({ fact: e, verdict: "matches", measured: "ok" }); // PR-442
    for (const f of [
      STOP_EARLIER_KILLER_FACT,
      TAIL_CUT_FACT,
      ...V3_COVERAGE_FACTS,
      "serve-keep-clean",
      "refusal-cause-parses", // R1461
      "dotnet-refusal-parses", // R1585
    ])
      facts.push({ fact: f, verdict: "matches", measured: "ok" }); // PR-452, R1390, R1389
    return facts;
  };
  const runEdge = (withPin: boolean) =>
    classifyLegC(
      edgeFacts(),
      V3_DEFECT_FACTS,
      V3_LEG_C_FACTS,
      V3_WARN_FACTS,
      withPin ? need(edgePin).legC : undefined,
    );

  test("E-C: leg C passes with seven pinned lines under the edge pin, and is held without it", () => {
    const r = runEdge(true);
    expect(r.outcome).toBe("pass");
    expect(r.lines.filter((l) => l.startsWith("pinned: ")).length).toBe(7);
    expect(r.lines.some((l) => l.startsWith("held:") || l.includes("pin-mismatch"))).toBe(false);
    expect(runEdge(false).outcome).toBe("held");
  });

  test("E-X: X (b) exit 3, passed 0, notRun 0 passes under the edge pin", () => {
    const xb = {
      exitCode: 3,
      passed: 0,
      notRun: 0,
      parsed: true,
      compileError: true,
      passedPresent: true,
      notRunPresent: true,
      failed: 0,
      rowCount: 0,
      compilationErrorsCount: 1,
    };
    expect(classifyXb(xb, need(edgePin).xb)).toBe("pass");
    expect(classifyXb(xb)).toBe("held");
  });

  test("E-T: the seven held rows, counts 298/47/66 over 418 (errors 7): pass, pinned, edge pin named", () => {
    const e = need(edgePin);
    const hash = (k: string) => `h-${k.slice(0, 8)}-${k.length}`;
    const row = (key: string, verdict: string, killingTest: string | null): NormalizedMutant => ({
      key,
      verdict,
      killingTest,
      coverageFiltered: verdict === "no-coverage",
      errorClass: null,
      mutatedTextSha256: hash(key),
    });
    const ownRows = [
      ...EDGE_T_KEYS.map((k) => row(k, "survived", null)),
      row("K2", "killed", "T2"),
    ];
    const bcRows = [
      ...EDGE_T_KEYS.map((k) => row(k, "killed", "DoubleInsertWithoutKeyTriggerRaises")),
      row("K2", "killed", "T2"),
    ];
    const refused = (r: NormalizedMutant): NormalizedMutant => ({
      ...r,
      verdict: "error",
      errorClass: "runner-refused",
      killingTest: null,
    });
    const now = ownRows.map((r) => (EDGE_T_KEYS.includes(r.key) ? refused(r) : r));
    const input = {
      classification: classifyLegT(ownRows, now, bcRows),
      compare: compareMutants(ownRows, now, { sameScheme: true }),
      own: ownRows,
      now,
      counts: { killed: 298, survived: 47, noCoverage: 66 },
      total: 418,
      unsupportedTests: 3,
      sleepIndex: { target: 0, test: 0 },
      knownRefusal: undefined,
      codes: new Map(ownRows.map((r, i) => [r.key, `M${i}`])),
    };
    expect(applyTPin(ownRows, e.legT)).toBeDefined();
    const j = judgeLegT({
      ...input,
      pin: { id: e.id, legT: e.legT, bc: bcRows, sameScheme: true },
    });
    expect(j.outcome).toBe("pass");
    expect(j.pinned).toBe(true);
    expect(j.lines).toEqual(["T: pinned 7 rows (pin edge-dcdf9e821, #5788)"]);
    expect(judgeLegT(input).outcome).toBe("held");
  });
});

describe("R771: the edge build a157b2d34 (alpha.5's readings plus N1E)", () => {
  const A_VERSION = "al-runner 3.0.0-alpha.5+edge.20261025 (a157b2d34)";
  const A_SHA = "d9429e53a6938dbafb58108f61ce5408f65389bd9604ff94b4788ef26c8d17fb";
  const aPin = findV3Pin(A_VERSION, A_SHA);
  test("version and sha find it; the version with another sha does not", () => {
    expect(aPin?.id).toBe("edge-a157b2d34");
    expect(findV3Pin(A_VERSION, flip(A_SHA))).toBeUndefined();
    expect(findV3Pin(A_VERSION, EDGE_SHA)).toBeUndefined();
  });
  test("it shares alpha.5's readings except one message text, and sleep-is-noop reads gone", () => {
    const a = need(pin);
    const p = need(aPin);
    expect(p.legT).toBe(a.legT);
    expect(p.xb).toBe(a.xb);
    for (const k of SEVEN.filter((s) => s !== "duplicate-key-insert-raises"))
      expect(p.legC[k]).toBe(need(a.legC[k]));
    const { measured: _m, ...dk } = need(p.legC["duplicate-key-insert-raises"]);
    const { measured: _a, ...adk } = need(a.legC["duplicate-key-insert-raises"]);
    expect(dk).toEqual(adk);
    expect(p.legC["sleep-is-noop"]?.verdict).toBe("gone");
  });
  test("addendum 1: duplicate-key's new message text is pinned; alpha.5's old text is held on it", () => {
    const NEW = need(ALPHA5["duplicate-key-insert-raises"]).measured.replace(
      "is not pinned",
      "is measured only for TestIsolation = Codeunit and the default TransactionModel",
    );
    const legC = need(aPin).legC;
    const run = (measured: string) =>
      classifyLegC(
        withFact(alpha5Facts(), "duplicate-key-insert-raises", { measured }),
        V3_DEFECT_FACTS,
        V3_LEG_C_FACTS,
        V3_WARN_FACTS,
        legC,
      );
    const now = run(NEW);
    expect(now.outcome).toBe("pass");
    expect(now.lines.filter((l) => l.startsWith("pinned: ")).length).toBe(7);
    const old = run(need(ALPHA5["duplicate-key-insert-raises"]).measured);
    expect(old.outcome).toBe("held");
    expect(old.lines).toContain(
      "pin-mismatch: duplicate-key-insert-raises: pinned refused, read refused",
    );
    // The alpha.5 and dcdf9e821 pins keep the old text.
    expect(need(need(pin).legC["duplicate-key-insert-raises"]).measured.test(NEW)).toBe(false);
  });
  test("only this pin and the later edge pins carry serveRowFields (#5798 fixed), keyed on version AND sha", () => {
    expect(need(aPin).serveRowFields?.issue).toMatch(/\/5798$/);
    expect(V3_BUILD_PINS.filter((p) => p.serveRowFields !== undefined).map((p) => p.id)).toEqual([
      "edge-a157b2d34",
      "edge-8078bcf49",
      "edge-db0296678",
      "alpha.6-db0296678",
      "alpha.7-2c63a382e",
      "edge-2c63a382e",
      "alpha.12-d4bc8d3a5", // R807
      "edge-d72d3197d", // R-815
      "main-ccd0f823d", // PR-255: the root's readings
      "main-ef9f6a222", // R1161: the root's readings
      "main-10dd50ecb", // PR-635: main-ef9f6a222's readings, refusal-cascade's reading moved
      "edge-aebcadde0", // main-10dd50ecb's readings, refusal-cascade's row flagged (al-runner #9914)
    ]);
    expect(serveRowFieldsFor(A_VERSION, A_SHA)).toBe(true);
    expect(serveRowFieldsFor(A_VERSION, flip(A_SHA))).toBe(false);
    expect(serveRowFieldsFor("al-runner 3.0.0-alpha.5 (x)", A_SHA)).toBe(false);
    expect(serveRowFieldsFor(need(pin).version, need(pin).binarySha256)).toBe(false);
    expect(serveRowFieldsFor(EDGE_VERSION, EDGE_SHA)).toBe(false);
  });
  test("the session's sleep rule is retired for it when the probe reads gone", () => {
    const probe = (verdict: "gone" | "defect-present"): V3ContractResult => ({
      facts: [{ fact: "sleep-is-noop", kind: "defect", verdict, expected: "x", measured: "m" }],
    });
    expect(sleepRuleRetiredFor(probe("gone"), A_VERSION, A_SHA)).toBe(true);
    expect(sleepRuleRetiredFor(probe("defect-present"), A_VERSION, A_SHA)).toBe(false);
  });
});

describe("edge-db0296678 (3.0.0-alpha.6): edge-8078bcf49's readings, shared", () => {
  const D_VERSION = "al-runner 3.0.0-alpha.6+edge.20261026 (db0296678)";
  const D_SHA = "4f9596510ececcfa5e5b235350e2b2658264abceb2d54d5fa01131e8ffab07db";
  const dPin = findV3Pin(D_VERSION, D_SHA);
  const bPin = findV3Pin(
    "al-runner 3.0.0-alpha.5+edge.20261026 (8078bcf49)",
    "614dc78c8513c6d5899fb402a121c2c6f910cbe255f56ab66a59f1a8f8d852d7",
  );
  test("version and sha find it; another sha, or 8078bcf49's version with its sha, do not", () => {
    expect(dPin?.id).toBe("edge-db0296678");
    expect(findV3Pin(D_VERSION, flip(D_SHA))).toBeUndefined();
    expect(findV3Pin(need(bPin).version, D_SHA)).toBeUndefined();
  });
  test("it shares 8078bcf49's readings object by object (one source, no drift)", () => {
    const d = need(dPin);
    const b = need(bPin);
    expect(d.legC).toBe(b.legC);
    expect(d.legT).toBe(b.legT);
    expect(d.xb).toBe(b.xb);
    expect(d.serveRowFields).toBe(b.serveRowFields);
    expect(d.o1).toBe(b.o1);
    expect(serveRowFieldsFor(D_VERSION, D_SHA)).toBe(true);
  });
  test("the alpha.6 release: its own version line and sha, the same shared readings", () => {
    const R_VERSION = "al-runner 3.0.0-alpha.6 (db0296678)";
    const R_SHA = "92effe64d64dddcae98f80cc0e2e17a6429f977781ffe7b6b0f5eea6a231778d";
    const r = need(findV3Pin(R_VERSION, R_SHA));
    expect(r.id).toBe("alpha.6-db0296678");
    // Another binary than the edge one: neither key finds the other's pin.
    expect(findV3Pin(R_VERSION, D_SHA)).toBeUndefined();
    expect(findV3Pin(D_VERSION, R_SHA)).toBeUndefined();
    const b = need(bPin);
    expect(r.legC).toBe(b.legC);
    expect(r.legT).toBe(b.legT);
    expect(r.xb).toBe(b.xb);
    expect(r.serveRowFields).toBe(b.serveRowFields);
    expect(r.o1).toBe(b.o1);
  });
  test("alpha.7 (release and edge 2c63a382e): each its own key, the same shared readings", () => {
    const b = need(bPin);
    const keys = [
      [
        "alpha.7-2c63a382e",
        "al-runner 3.0.0-alpha.7 (2c63a382e)",
        "af19368ded0c3f809877f6042bba1c40175c70fe418733178cbfb96ac7fcbb2d",
      ],
      [
        "edge-2c63a382e",
        "al-runner 3.0.0-alpha.7+edge.20261026 (2c63a382e)",
        "31d2cf1fee463515c9bab5ba7a60d24845abacc5bb9709d89bb687b84423bbc6",
      ],
    ] as const;
    for (const [id, version, sha] of keys) {
      const p = need(findV3Pin(version, sha));
      expect(p.id).toBe(id);
      expect(findV3Pin(version, flip(sha))).toBeUndefined();
      for (const f of ["legC", "legT", "xb", "serveRowFields", "o1"] as const)
        expect(p[f], `${id} ${f}`).toBe(b[f]);
    }
    // The release and the edge are different binaries: neither sha opens the other's version line.
    expect(findV3Pin(keys[0][1], keys[1][2])).toBeUndefined();
    expect(findV3Pin(keys[1][1], keys[0][2])).toBeUndefined();
  });
});

describe("edge-8078bcf49: every pinned defect gone, 48 known differences at BC's verdict", () => {
  const B_VERSION = "al-runner 3.0.0-alpha.5+edge.20261026 (8078bcf49)";
  const B_SHA = "614dc78c8513c6d5899fb402a121c2c6f910cbe255f56ab66a59f1a8f8d852d7";
  const bPin = findV3Pin(B_VERSION, B_SHA);
  // Byte for byte from the update gate's gate.log at 4aa6ca6d (2026-10-26 08:05Z).
  const DUP =
    '[{"codeunit":50655,"method":"DuplicateNamedKey","name":"Codeunit50655.DuplicateNamedKey","status":"fail","durationMs":0,"message":"The record in table Probe Row already exists. Identification fields and values: Key=\'K1\'","notRun":false}] exit 1';
  const COMMIT =
    '[{"codeunit":50657,"method":"CommitCall","name":"Codeunit50657.CommitCall","status":"pass","durationMs":0,"notRun":false}] exit 0';
  test("version and sha find it; another sha does not", () => {
    expect(bPin?.id).toBe("edge-8078bcf49");
    expect(findV3Pin(B_VERSION, flip(B_SHA))).toBeUndefined();
  });
  test("the duplicate-key text it pins is BC's own end-of-test text", () => {
    expect(DUP).toContain(`"message":"${BC_END_OF_TEST_TEXT}"`);
    const swapped = DUP.replace(BC_END_OF_TEST_TEXT, `${BC_END_OF_TEST_TEXT}.`);
    expect(need(need(bPin).legC["duplicate-key-insert-raises"]).measured.test(swapped)).toBe(false);
  });
  test("leg C: the seven alpha.5 facts unchanged, duplicate-key and commit gone with today's texts", () => {
    const c = need(bPin).legC;
    expect(Object.keys(c).sort()).toEqual([...SEVEN, "commit-under-test-isolation"].sort());
    for (const k of SEVEN.filter((s) => s !== "duplicate-key-insert-raises"))
      expect(c[k]).toBe(need(need(pin).legC[k]));
    for (const [k, text] of [
      ["duplicate-key-insert-raises", DUP],
      ["commit-under-test-isolation", COMMIT],
    ] as const) {
      const p = need(c[k]);
      expect(p.verdict).toBe("gone");
      expect(p.measured.test(text)).toBe(true);
      expect(p.measured.test(`${text}!`)).toBe(false);
    }
    // a157b2d34's deferred refusal is no reading of this build.
    expect(
      need(c["duplicate-key-insert-raises"]).measured.test(
        need(ALPHA5["duplicate-key-insert-raises"]).measured,
      ),
    ).toBe(false);
    expect(Object.hasOwn(c, "codeunit-runs-whole")).toBe(false);
  });
  test("leg T: 48 distinct rows, each a known difference moving from v3's verdict to BC's", () => {
    const rows = need(bPin).legT.rows;
    expect(rows.length).toBe(48);
    expect(new Set(rows.map((r) => r.key)).size).toBe(48);
    for (const r of rows) {
      const d = TABLES_KNOWN_DIFFERENCES.find((x) => x[0] === r.key);
      expect(d, r.key).toBeDefined();
      // [key, BC verdict, v3 verdict, BC killing test, v3 killing test]
      const [, bcVerdict, v3Verdict, bcTest, v3Test] = need(d);
      expect(r.from?.verdict).toBe(v3Verdict);
      expect(r.from?.killingTest ?? null).toBe(v3Test);
      expect(r.from?.errorClass).toBeNull();
      expect(r.verdict as string).toBe(bcVerdict);
      expect(r.killingTest).toBe(bcTest);
      expect(r.errorClass).toBeNull();
      expect(r.issue).toMatch(r.key.includes("|Data Commit ") ? /\/5607$/ : /\/5603$/);
    }
  });
  // R975 (R-965 amendment 2): the baseline was 298/60/60 until 6 Data Main rows read no-coverage.
  // PR-209: the committed baseline is 318/64/68 over 450 (was 298/54/66 over 418; +32 default-operator rows).
  test("leg T: the counts are the committed baseline's 318/64/68 plus exactly these moves", () => {
    const rows = need(bPin).legT.rows;
    const n = (v: string) =>
      rows.filter((r) => r.verdict === v).length - rows.filter((r) => r.from?.verdict === v).length;
    expect(need(bPin).legT.counts).toEqual({
      killed: 318 + n("killed"),
      survived: 64 + n("survived"),
      noCoverage: 68 + n("no-coverage"),
    });
    expect(need(bPin).legT.counts).toEqual({ killed: 346, survived: 77, noCoverage: 27 });
    expect(need(bPin).legT.total).toBe(450);
    expect(need(bPin).legT.refusedTests).toBe(0);
  });
  test("applyTPin: a row's `from` must equal the committed row exactly", () => {
    const one = { ...need(bPin).legT, rows: [need(need(bPin).legT.rows[0])] };
    const row = (verdict: string) => ({
      key: need(one.rows[0]).key,
      verdict,
      killingTest: null,
      errorClass: null,
    });
    expect(applyTPin([row("survived")], one)?.[0]?.verdict).toBe("killed");
    expect(applyTPin([row("no-coverage")], one)).toBeUndefined();
    // Without `from` the old shape (survived/-/-) still holds for the earlier pins.
    expect(need(pin).legT.rows.every((r) => r.from === undefined)).toBe(true);
  });
  test("judgeLegT: the pin's refusedTests replaces the 3; any other count is never a pinned pass", () => {
    const base = (key: string, verdict: string, killingTest: string | null): NormalizedMutant => ({
      key,
      verdict,
      killingTest,
      coverageFiltered: verdict === "no-coverage",
      errorClass: null,
      mutatedTextSha256: `h-${key}`,
    });
    const own = [base("A", "no-coverage", null), base("B", "killed", "T2")];
    const now = [base("A", "killed", "T1"), base("B", "killed", "T2")];
    const legT = {
      rows: [
        {
          key: "A",
          from: { verdict: "no-coverage", errorClass: null, killingTest: null },
          verdict: "killed" as const,
          errorClass: null,
          killingTest: "T1",
          issue: "x/5607",
        },
      ],
      counts: { killed: 2, survived: 0, noCoverage: 0 },
      total: 2,
      refusedTests: 0,
    };
    const judge = (unsupportedTests: number, read: NormalizedMutant[] = now) =>
      judgeLegT({
        classification: classifyLegT(own, read, now),
        compare: compareMutants(own, read, { sameScheme: true }),
        own,
        now: read,
        counts: { killed: 2, survived: 0, noCoverage: 0 },
        total: 2,
        unsupportedTests,
        sleepIndex: { target: 0, test: 0 },
        knownRefusal: undefined,
        codes: new Map([
          ["A", "M1"],
          ["B", "M2"],
        ]),
        pin: { id: "edge-8078bcf49", legT, bc: now, sameScheme: true },
      });
    const ok = judge(0);
    expect(ok.outcome).toBe("pass");
    expect(ok.lines).toEqual(["T: pinned 1 rows (pin edge-8078bcf49, #5607)"]);
    const three = judge(3);
    // A figure miss, like a count miss: gate-fail, never held, and the headline names it.
    expect(three.outcome).toBe("gate-fail");
    expect(three.failure).toBe("T: 3 refused tests, pre-committed 0");
    // A row miss (A back at no-coverage) names the pin miss first, not today's refused-test figure.
    const back = judge(0, [base("A", "no-coverage", null), base("B", "killed", "T2")]);
    expect(back.outcome).not.toBe("pass");
    expect(back.failure).toMatch(/^T: pin-mismatch: /);
  });
  test("the real pin on the real committed tables baseline gives its counts; the earlier pins do not move", () => {
    const committed = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "itest", "al-runner-v3.tables.baseline.json"),
        "utf8",
      ),
    ) as { entries: NormalizedMutant[] };
    const tally = (rs: readonly NormalizedMutant[]) => ({
      killed: rs.filter((r) => r.verdict === "killed").length,
      survived: rs.filter((r) => r.verdict === "survived").length,
      noCoverage: rs.filter((r) => r.verdict === "no-coverage").length,
      error: rs.filter((r) => r.verdict === "error").length,
    });
    // R975 (R-965): 298/60/60 until 6 Data Main rows read no-coverage. PR-209: +32 rows (20 / 10 / 2).
    expect(tally(committed.entries)).toEqual({
      killed: 318,
      survived: 64,
      noCoverage: 68,
      error: 0,
    });
    const b = applyTPin(committed.entries, need(bPin).legT);
    expect(b).toBeDefined();
    expect(tally(need(b))).toEqual({ ...need(bPin).legT.counts, error: 0 });
    // The flag the normalizer derives from the verdict still agrees on every row after pinning.
    expect(need(b).filter((r) => r.coverageFiltered !== (r.verdict === "no-coverage"))).toEqual([]);
    for (const p of V3_BUILD_PINS.filter((x) => x.legT !== need(bPin).legT)) {
      const out = applyTPin(committed.entries, p.legT);
      // PR-209: the 32 added rows move every earlier pin by the same 20 / 10 / 2 (was 298 / 47 / 66).
      expect(tally(need(out)), p.id).toEqual({
        killed: 318,
        survived: 57,
        noCoverage: 68,
        error: 7,
      });
    }
  });
});

describe("R586c M5 / R810: a record request on a candidate build is refused", () => {
  test("a candidate build refuses a request for any leg's baseline", () => {
    expect(recordRefusal(true, ["al-runner-v3.layout.baseline.json"])).toMatch(
      /^al-runner-v3-itest-record-refused: .*refuses a candidate build/,
    );
    expect(recordRefusal(true, ["al-runner-v3.tables.baseline.json"])).toMatch(/refuses/);
  });
  test("a gated build (pinned or not) and an empty request are not refused here", () => {
    expect(recordRefusal(false, ["anything"])).toBeUndefined();
    expect(recordRefusal(true, [])).toBeUndefined();
  });
});

describe("R810: undoTPin on the real committed tables baseline", () => {
  test("for every pin, undoTPin(applyTPin(rows)) equals the committed rows", () => {
    const committed = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "itest", "al-runner-v3.tables.baseline.json"),
        "utf8",
      ),
    ) as { entries: NormalizedMutant[] };
    expect(V3_BUILD_PINS.length).toBeGreaterThan(0);
    for (const p of V3_BUILD_PINS) {
      const pinned = need(applyTPin(committed.entries, p.legT));
      expect(pinned).not.toEqual(committed.entries);
      expect(undoTPin(pinned, p.legT), p.id).toEqual(committed.entries);
    }
  });
});

describe("R810: undoTPin is the inverse of applyTPin", () => {
  const mk = (from?: { verdict: string; errorClass: string | null; killingTest: string | null }) =>
    ({
      rows: [
        {
          key: "k1",
          ...(from !== undefined ? { from } : {}),
          verdict: "killed" as const,
          errorClass: null,
          killingTest: "T.One",
          issue: "x",
        },
      ],
      counts: { killed: 0, survived: 0, noCoverage: 0 },
      total: 0,
    }) satisfies V3BuildPin["legT"];
  const row = (key: string, verdict: string, killingTest: string | null) => ({
    key,
    verdict,
    killingTest,
    errorClass: null,
    coverageFiltered: verdict === "no-coverage",
  });
  test("round trip: undo(apply(rows)) equals rows, for the default and for a no-coverage from", () => {
    const def = mk();
    const own = [row("k0", "survived", null), row("k1", "survived", null)];
    expect(undoTPin(need(applyTPin(own, def)), def)).toEqual(own);
    const nc = mk({ verdict: "no-coverage", errorClass: null, killingTest: null });
    const own2 = [row("k1", "no-coverage", null), row("k2", "killed", "T.Two")];
    const pinned = need(applyTPin(own2, nc));
    expect(pinned[0]?.coverageFiltered).toBe(false);
    const back = need(undoTPin(pinned, nc));
    expect(back).toEqual(own2);
    expect(back[0]?.coverageFiltered).toBe(true);
  });
  test("a pinned key that does not read the pin is refused (verdict, killingTest, errorClass)", () => {
    const t = mk();
    expect(undoTPin([row("k1", "survived", null)], t)).toBeUndefined();
    // Each field alone, the other two reading the pin.
    expect(undoTPin([row("k1", "survived", "T.One")], t)).toBeUndefined();
    expect(undoTPin([row("k1", "killed", "T.Other")], t)).toBeUndefined();
    expect(undoTPin([{ ...row("k1", "killed", "T.One"), errorClass: "e" }], t)).toBeUndefined();
    expect(undoTPin([row("k1", "killed", "T.One")], t)?.[0]?.verdict).toBe("survived");
  });
  test("a pinned key that is absent or repeated is refused", () => {
    const t = mk();
    expect(undoTPin([row("k0", "survived", null)], t)).toBeUndefined();
    const k1 = row("k1", "killed", "T.One");
    expect(undoTPin([k1, k1], t)).toBeUndefined();
  });
});
