// PR-635 amendment 4: the hand pin of upstream main 10dd50ecb (spec docs/superpowers/specs/2026-12-03-pr635-ran-after-refused.md §7).
import { describe, expect, test } from "bun:test";
import { findV3Pin, handV3Pin, v3ReadingsDigest } from "../src/al-runner-v3-pins";

const ID = "main-10dd50ecb";
const V = "al-runner 3.0.0-alpha.16+main.20261203 (10dd50ecb)";
const SHA = "65b990312dc2c0567c00183d62811d0141b2e0f92d4cb0296a345a79a04a8fc6";
/** Leg C's refusal-cascade reading on 10dd50ecb with amendment 4's head, byte for byte (/coord/handoff/PR-635/rc-measure-s3/rc.log). */
const RAN =
  "ran after refused test HttpGetPublic (an outbound HTTP request that a test handler does not answer: the runtime never opens a connection (ADR-027). To run the); the missing state may cause this";
const READ = `[{"codeunit":50654,"method":"LaterFails","name":"Codeunit50654.LaterFails","status":"error","durationMs":0,"message":"NotRun: out-of-scope: ${RAN}; this failure is not trusted: later","notRun":true,"ranAfterRefused":"${RAN}","ranAfterHead":"HttpGetPublic"}] exit 1`;

describe("PR-635: the main 10dd50ecb pin", () => {
  const pin = handV3Pin(ID);
  const base = handV3Pin("main-ef9f6a222");

  test("the itest's lookup (version AND sha) picks it; a flipped sha does not", () => {
    expect(findV3Pin(V, SHA)?.id).toBe(ID);
    expect(findV3Pin(V, `${SHA.slice(0, -1)}0`)?.id).not.toBe(ID);
  });

  test("its refusal-cascade pattern matches the measured reading, and the old reading does not", () => {
    const re = pin?.legC["refusal-cascade"]?.measured;
    expect(re?.test(READ)).toBe(true);
    expect(
      re?.test(READ.replace("failure is not trusted: later", "failure is not trusted: later!")),
    ).toBe(false);
    expect(base?.legC["refusal-cascade"]?.measured.test(READ)).toBe(false);
  });

  test("it is main-ef9f6a222's readings except refusal-cascade", () => {
    const old = base?.legC["refusal-cascade"];
    if (pin === undefined || base === undefined || old === undefined)
      throw new Error("pin missing");
    const same = {
      ...pin,
      id: base.id,
      version: base.version,
      binarySha256: base.binarySha256,
      legC: { ...pin.legC, "refusal-cascade": old },
    };
    expect(v3ReadingsDigest(same)).toBe(v3ReadingsDigest(base));
  });
});
