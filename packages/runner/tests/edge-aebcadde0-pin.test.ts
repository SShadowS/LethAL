// The hand pin of upstream edge aebcadde0: main-10dd50ecb's readings with one field more in leg C's refusal-cascade row (al-runner #9914).
import { describe, expect, test } from "bun:test";
import {
  findV3Pin,
  handV3Pin,
  pinnedFactMatches,
  v3ReadingsDigest,
} from "../src/al-runner-v3-pins";

const ID = "edge-aebcadde0";
const V = "al-runner 3.0.0-alpha.18+edge.20261231 (aebcadde0)";
const SHA = "d038eaa35bde833a6678a873cb0acf1f1f86f1798775a13fc0cfe39d93d4486e";
const RAN =
  "ran after refused test HttpGetPublic (an outbound HTTP request that a test handler does not answer: the runtime never opens a connection (ADR-027). To run the); the missing state may cause this";
/** The reading of the gate of 2026-12-31 that was held for it, byte for byte (/work/tools/al-runner-v3/held/edge-aebcadde0/gate.log). */
const READ = `[{"codeunit":50654,"method":"LaterFails","name":"Codeunit50654.LaterFails","status":"error","durationMs":0,"message":"NotRun: out-of-scope: ${RAN}; this failure is not trusted: later","notRun":true,"flagged":true,"ranAfterRefused":"${RAN}","ranAfterHead":"HttpGetPublic"}] exit 1`;

describe("the edge aebcadde0 pin", () => {
  const pin = handV3Pin(ID);
  const base = handV3Pin("main-10dd50ecb");

  test("the itest's lookup (version AND sha) picks it; a flipped sha does not", () => {
    expect(findV3Pin(V, SHA)?.id).toBe(ID);
    expect(findV3Pin(V, `${SHA.slice(0, -1)}0`)?.id).not.toBe(ID);
  });

  test("the gate's own comparison: this build must have the field, and edge-add508f78 must not", () => {
    const matches = (version: string, sha: string, measured: string) => {
      const p = findV3Pin(version, sha);
      if (p === undefined) throw new Error(`no pin for ${version}`);
      return pinnedFactMatches(p.legC, { fact: "refusal-cascade", verdict: "gone", measured });
    };
    const unflagged = READ.replace('"flagged":true,', "");
    const old = [
      "al-runner 3.0.0-alpha.18+edge.20261228 (add508f78)",
      "1240142e0fedbf4efb5e7aae634bc9df99fe31ef690544e9c03ecbc49f181b28",
    ] as const;
    expect([matches(V, SHA, READ), matches(V, SHA, unflagged)]).toEqual([true, false]);
    expect([matches(...old, READ), matches(...old, unflagged)]).toEqual([false, true]);
    expect(matches(V, SHA, READ.replace("not trusted: later", "not trusted: later!"))).toBe(false);
  });

  test("it is main-10dd50ecb's readings except refusal-cascade, and there by exactly the one field", () => {
    const old = base?.legC["refusal-cascade"];
    const now = pin?.legC["refusal-cascade"];
    if (pin === undefined || base === undefined || old === undefined || now === undefined)
      throw new Error("pin missing");
    expect(now.measured.source.replace('"flagged":true,', "")).toBe(old.measured.source);
    expect({ ...now, measured: 0, evidence: "" }).toEqual({ ...old, measured: 0, evidence: "" });
    const same = {
      ...pin,
      id: base.id,
      version: base.version,
      binarySha256: base.binarySha256,
      legC: { ...pin.legC, "refusal-cascade": old },
    };
    expect(v3ReadingsDigest(same)).toBe(v3ReadingsDigest(base));
    expect(v3ReadingsDigest(pin)).not.toBe(v3ReadingsDigest(base));
  });
});
