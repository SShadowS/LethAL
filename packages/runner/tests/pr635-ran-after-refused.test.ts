// PR-635 (spec docs/superpowers/specs/2026-12-03-pr635-ran-after-refused.md): a fail that carries `ranAfterRefused`
// (upstream ADR-083, #10150) is a withheld kill in both decoders, never a kill; counts and exit read it as a raw fail.
import { describe, expect, test } from "bun:test";
import { V3_SERVE_SAFE_REFUSALS } from "../src/al-runner-server";
import { V3_NOT_RUN_SUFFIX, decodeV3Rows, v3RowVerdict } from "../src/al-runner-v3-backend";
import { asLiveRow, impliedExit } from "../src/al-runner-v3-contract";
import { decodeEntriesAnswer, encodeGroups, serveRow } from "../src/al-runner-v3-entries";
import { withheldKillOf } from "../src/report";

const CU = 50100;
const LINE =
  "ran after refused test HttpGetPublic (an outbound HTTP request); the missing state may cause this";
const ref = { codeunitId: CU, codeunitName: "T", method: "LaterFails" };
const raw = (o: Record<string, unknown>) => ({
  codeunit: CU,
  method: "LaterFails",
  name: `Codeunit${CU}.LaterFails`,
  ...o,
});
const oneShot = (o: Record<string, unknown>) => {
  const d = decodeV3Rows(JSON.stringify({ tests: [raw(o)] }), CU);
  if ("why" in d) throw new Error(d.why);
  const [r] = d.rows;
  if (r === undefined) throw new Error("no row");
  return r;
};

describe("PR-635: ranAfterRefused", () => {
  test("a fail with ranAfterRefused is a withheld kill, never a kill (one-shot and serve)", () => {
    const fields = { status: "fail", message: `later\n${LINE}`, ranAfterRefused: LINE };
    const served = serveRow(raw(fields), true);
    if (typeof served === "string") throw new Error(served);
    for (const r of [oneShot(fields), served]) {
      expect(r).toMatchObject({ status: "error", notRun: true, ranAfterRefused: LINE });
      expect(r.message).toBe(`NotRun: out-of-scope: ${LINE}; this failure is not trusted: later`);
      const v = v3RowVerdict(ref, r, 3, 5, undefined);
      expect(v.outcome).toBe("error");
      expect(v.runnerRow).toBe("runner-refused");
      // It reaches PR-144's recheck as today's withheld kill, with the failure alone.
      expect(withheldKillOf("error", "runner-refused", v.failureMessage)?.failure).toBe("later");
    }
  });

  test("a plain failure stays a kill, multi-line message included", () => {
    const r = oneShot({ status: "fail", message: `later\n${LINE}` });
    expect(r).toMatchObject({ status: "fail", notRun: false });
    expect(r.ranAfterRefused).toBeUndefined();
    expect(v3RowVerdict(ref, r, 3, 5, undefined).outcome).toBe("fail");
  });

  test("a pass with ranAfterRefused is flagged, also on serve", () => {
    const served = serveRow(raw({ status: "pass", ranAfterRefused: LINE }), true);
    if (typeof served === "string") throw new Error(served);
    expect(served.flagged).toBe(true);
    expect(oneShot({ status: "pass", flagged: true, ranAfterRefused: LINE }).flagged).toBe(true);
  });

  test("the field on an error or notRun row, or not a string, is a wrong shape", () => {
    for (const bad of [
      { status: "error", message: "x", ranAfterRefused: LINE },
      { status: "fail", notRun: true, message: "x", ranAfterRefused: LINE },
      { status: "fail", message: "x", ranAfterRefused: 3 },
      { status: "fail", message: "x", ranAfterRefused: "" },
      { status: "fail", ranAfterRefused: LINE },
      { status: "fail", message: "", ranAfterRefused: LINE },
    ]) {
      const d = decodeV3Rows(JSON.stringify({ tests: [raw(bad)] }), CU);
      expect("why" in d && d.why).toContain("ranAfterRefused");
      expect(serveRow(raw(bad), true)).toContain("ranAfterRefused");
    }
  });

  test("al-runner's counts and exit read a rewritten row as the fail it was", () => {
    const r = oneShot({ status: "fail", message: `later\n${LINE}`, ranAfterRefused: LINE });
    expect(impliedExit([r])).toBe(1);
    const sent = encodeGroups([{ mutantId: "M0001", codeunits: [CU] }], 99);
    const rowOf = (entry: string, o: Record<string, unknown>) => ({ type: "test", entry, ...o });
    const d = decodeEntriesAnswer(sent, {
      tests: [
        rowOf("M0001|echo", {
          name: "Codeunit99.Echo",
          status: "fail",
          message: "LETHAL-ECHO:M0001:true",
        }),
        rowOf(`M0001|${CU}`, {
          name: `Codeunit${CU}.LaterFails`,
          status: "fail",
          message: `later\n${LINE}`,
          ranAfterRefused: LINE,
        }),
      ],
      entrySummaries: [
        { entry: "M0001|echo", passed: 0, failed: 1, errors: 0, notRun: 0, total: 1 },
        { entry: `M0001|${CU}`, passed: 0, failed: 1, errors: 0, notRun: 0, total: 1 },
      ],
      summary: { passed: 0, failed: 2, errors: 0, notRun: 0, total: 2 },
    });
    if ("why" in d) throw new Error(d.why);
    expect(d.rows.get(`M0001|${CU}`)?.[0]?.notRun).toBe(true);
  });

  test("leg C's serve-keep judge sees the row as a live daemon does (Opus review)", () => {
    const name = `Codeunit${CU}.LaterFails`;
    const live = asLiveRow({
      name,
      status: "fail",
      message: `later\n${LINE}`,
      ranAfterRefused: LINE,
    });
    expect(live).toMatchObject({ status: "error", notRun: true });
    expect(live.message).toBe(`NotRun: out-of-scope: ${LINE}; this failure is not trusted: later`);
    expect(asLiveRow({ name, status: "fail", message: "later" })).toEqual({
      name,
      status: "fail",
      message: "later",
    });
    expect(
      asLiveRow({ name, status: "error", message: "x", ranAfterRefused: LINE }).status,
    ).toMatch(/^wrong-shape: /);
  });

  test("amendment 3: `ran-after` keeps the rewritten note, never one with a timeout word or an install line", () => {
    const keep = V3_SERVE_SAFE_REFUSALS["ran-after"];
    if (keep === undefined) throw new Error("no ran-after entry");
    const note = (line: string, failure: string) =>
      `NotRun: out-of-scope: ${line}; this failure is not trusted: ${failure}`;
    expect(keep.test(note(LINE, "later"))).toBe(true);
    expect(
      keep.test(note("ran after failed test A (planted); the missing state may cause this", "x")),
    ).toBe(true);
    const hung =
      "ran after refused test HangsDirty (Test exceeded 3s timeout.); the missing state may cause this";
    expect(keep.test(note(hung, "dirty"))).toBe(false);
    expect(keep.test(note(LINE, "the wall clock ran out"))).toBe(false);
    // Review (delta): a failure that itself holds the refusal marker closes the daemon as a plain row does.
    expect(keep.test(note(LINE, "x NotRun: out-of-scope: Commit inside a test"))).toBe(false);
    expect(
      keep.test(note("ran after refused install code (x); the missing state may cause this", "y")),
    ).toBe(false);
  });
});

describe("PR-635 amendment 4: the withheld kill's head test, from LethAL's own rows", () => {
  const A0 = {
    method: "A0",
    name: `Codeunit${CU}.A0`,
    status: "error",
    notRun: true,
    message: "NotRun: out-of-scope: x",
  };
  const fail = (m: string) => ({
    method: m,
    name: `Codeunit${CU}.${m}`,
    status: "fail",
    message: "f",
  });
  const ranAfter = (m: string) => ({
    method: m,
    name: `Codeunit${CU}.${m}`,
    status: "fail",
    message: `later\n${LINE}`,
    ranAfterRefused: LINE,
  });
  const decode = (rows: readonly Record<string, unknown>[]) => {
    const d = decodeV3Rows(
      JSON.stringify({ tests: rows.map((r) => ({ codeunit: CU, ...r })) }),
      CU,
    );
    if ("why" in d) throw new Error(d.why);
    return d.rows;
  };
  const afterTestOf = (rows: readonly Record<string, unknown>[], m: string) => {
    const r = decode(rows).find((x) => x.method === m);
    if (r === undefined) throw new Error("no row");
    const v = v3RowVerdict({ codeunitId: CU, codeunitName: "T", method: m }, r, 3, 5, undefined);
    return withheldKillOf("error", "runner-refused", v.failureMessage);
  };

  test("one earlier refused row of the codeunit is the head, read back as afterTest; the failure stays alone", () => {
    expect(afterTestOf([A0, ranAfter("A1")], "A1")).toEqual({ failure: "later", afterTest: "A0" });
    // a later ran-after row is not a head either: A2's head is still A0 alone
    expect(afterTestOf([A0, ranAfter("A1"), ranAfter("A2")], "A2")?.afterTest).toBe("A0");
  });

  test("no head when two rows were refused, when a plain fail came before, or when none came before", () => {
    const A0b = { ...A0, method: "A0b", name: `Codeunit${CU}.A0b` };
    expect(afterTestOf([A0, A0b, ranAfter("A1")], "A1")?.afterTest).toBeUndefined();
    expect(afterTestOf([A0, fail("F"), ranAfter("A1")], "A1")?.afterTest).toBeUndefined();
    expect(afterTestOf([ranAfter("A1"), A0], "A1")?.afterTest).toBeUndefined();
    // review: a runtime error that ran (not a refusal) blocks the head too
    const ranError = { ...fail("E"), status: "error" };
    expect(afterTestOf([A0, ranError, ranAfter("A1")], "A1")?.afterTest).toBeUndefined();
  });

  test("review: a timeout row is never a head candidate (as isNamedRefusalRow)", () => {
    const T = { ...A0, method: "T", name: `Codeunit${CU}.T`, message: "Test exceeded 3s timeout." };
    expect(afterTestOf([T, A0, ranAfter("A1")], "A1")?.afterTest).toBe("A0");
    expect(afterTestOf([T, ranAfter("A1")], "A1")?.afterTest).toBeUndefined();
  });

  test("review: the note is read only after the suffix, and a ']' inside an AL name stays in it", () => {
    const forged = {
      ...ranAfter("A1"),
      message: `x [the refused test before it in this run: X]\n${LINE}`,
    };
    const A0b = { ...A0, method: "A0b", name: `Codeunit${CU}.A0b` };
    expect(afterTestOf([A0, A0b, forged], "A1")?.afterTest).toBeUndefined();
    const odd = { ...A0, method: "Test [x] y", name: `Codeunit${CU}.Test [x] y` };
    expect(afterTestOf([odd, ranAfter("A1")], "A1")?.afterTest).toBe("Test [x] y");
    const note = `NotRun: out-of-scope: n; this failure is not trusted: f ${V3_NOT_RUN_SUFFIX} [the refused test before it in this run: A0] [recheck kept error: rule (e)]`;
    expect(withheldKillOf("error", "runner-refused", note)?.afterTest).toBe("A0");
  });

  test("the serve decoder sets the head per entry, in the entry's own row order", () => {
    const sent = encodeGroups([{ mutantId: "M0001", codeunits: [CU] }], 99);
    const rowOf = (o: Record<string, unknown>) => ({
      type: "test",
      entry: `M0001|${CU}`,
      codeunit: CU,
      ...o,
    });
    const d = decodeEntriesAnswer(sent, {
      tests: [
        {
          type: "test",
          entry: "M0001|echo",
          name: "Codeunit99.Echo",
          status: "fail",
          message: "LETHAL-ECHO:M0001:true",
        },
        rowOf(A0),
        rowOf(ranAfter("A1")),
      ],
      entrySummaries: [
        { entry: "M0001|echo", passed: 0, failed: 1, errors: 0, notRun: 0, total: 1 },
        { entry: `M0001|${CU}`, passed: 0, failed: 1, errors: 1, notRun: 1, total: 2 },
      ],
      summary: { passed: 0, failed: 2, errors: 1, notRun: 1, total: 3 },
    });
    if ("why" in d) throw new Error(d.why);
    expect(d.rows.get(`M0001|${CU}`)?.[1]?.ranAfterHead).toBe("A0");
  });
});
