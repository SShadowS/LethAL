// PR-679 (R1327 step 2): the pure parts of the echo drop. The recipe's golden digests, the per-group hash verdict,
// the encoder without echoes, request sizing (always with echoes), condition 1 (the build's record), the setting, the record parse.
// Spec: docs/superpowers/specs/2026-12-05-pr679-echo-drop.md.
import { describe, expect, test } from "bun:test";
import { SELECTOR_RESOURCE_NAME } from "@lethal/schemata";
import type { V3Row } from "../src/al-runner-v3-backend";
import { validateAlRunnerV3Config } from "../src/al-runner-v3-config";
import {
  AlRunnerV3EntriesEncodeError,
  ENTRIES_CHUNK_CAP,
  RESOURCES_HASH_MISMATCH,
  type SentEntry,
  assertEntriesWellFormed,
  encodeGroups,
  groupHashVerdict,
  groupsThatFit,
  resourcesDigest,
} from "../src/al-runner-v3-entries";
import { parseGated } from "../src/al-runner-v3-pin";
import { ECHO_DROP_FACT, echoDropOffReason, parseGatedBuilds } from "../src/al-runner-v3-pins";

const POLICY = "21bf09015b108bbdcf6dba89b1a365a56ad7b32d";
/** A record like current's after PR-679's re-gate: all four fields. */
const CURRENT_LIKE = {
  batchFacts: { "entry-no-cross-selector-cache": "matches" },
  sidecarFacts: { "entry-no-cross-sidecar-static": "matches" },
  sidecarPolicySha: POLICY,
  echoDropFacts: { [ECHO_DROP_FACT]: "matches" },
} as const;

describe("PR-679: al-runner's resourcesHash recipe (tool-protocol.md at 2dc353892)", () => {
  test("golden: the protocol's worked example", () => {
    // Red: unsorted pairs, 32-bit lengths, or UTF-16 text each give another digest.
    expect(resourcesDigest({ "other.txt": "x", "active.txt": "M0001" })).toBe(
      "b589aa5cbb6f0ba8c1defc2884eb82e47aeba964108a4736a440d004ccd51acd",
    );
  });

  test("golden: no resources is the digest of nothing", () => {
    expect(resourcesDigest({})).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  test("the order of the map's keys does not matter (sorted by name bytes)", () => {
    expect(resourcesDigest({ "active.txt": "M0001", "other.txt": "x" })).toBe(
      resourcesDigest({ "other.txt": "x", "active.txt": "M0001" }),
    );
  });

  test("each pair is length-framed: moving a byte between name and text changes the digest", () => {
    expect(resourcesDigest({ ab: "c" })).not.toBe(resourcesDigest({ a: "bc" }));
  });
});

const row = (o: Partial<V3Row> = {}): V3Row =>
  ({ method: "T", status: "pass", notRun: false, ...o }) as V3Row;

function group(m: string, cus: readonly number[]): SentEntry[] {
  return encodeGroups([{ mutantId: m, codeunits: cus }], 79198, undefined, undefined, false);
}

describe("PR-679: groupHashVerdict, condition 2 per group", () => {
  const g = group("M0001", [50100, 50101]);
  const want = resourcesDigest({ [SELECTOR_RESOURCE_NAME]: "M0001" });
  const ran = () => [row()];

  test("every entry's hash equals ours: no refusal, nothing hashless", () => {
    expect(groupHashVerdict(g, () => ({ resourcesHash: want }), ran)).toEqual({
      hashlessNotRun: [],
    });
  });

  test("a wrong hash on the LAST entry refuses the group", () => {
    const v = groupHashVerdict(
      g,
      (id) => ({ resourcesHash: id.endsWith("50101") ? "0".repeat(64) : want }),
      ran,
    );
    expect(
      "why" in v && v.why.startsWith(`${RESOURCES_HASH_MISMATCH}: M0001's entry M0001|50101`),
    ).toBe(true);
  });

  test("an empty hash refuses the group", () => {
    const v = groupHashVerdict(g, () => ({ resourcesHash: "" }), ran);
    expect("why" in v).toBe(true);
  });

  test("a missing hash on an entry with a row that ran refuses the group", () => {
    const v = groupHashVerdict(
      g,
      (id) => (id.endsWith("50100") ? undefined : { resourcesHash: want }),
      ran,
    );
    expect("why" in v && v.why.includes("reports no resourcesHash")).toBe(true);
  });

  test("a missing summary hash with an empty row list refuses (nothing shows the entry did not run)", () => {
    const v = groupHashVerdict(
      g,
      () => ({ resourcesHash: null }),
      () => [],
    );
    expect("why" in v).toBe(true);
  });

  test("a missing hash on an entry whose every row is notRun is hashless, not a refusal (review S1)", () => {
    const v = groupHashVerdict(
      g,
      (id) => (id.endsWith("50100") ? undefined : { resourcesHash: want }),
      (e) =>
        e.id.endsWith("50100")
          ? [row({ status: "error", notRun: true, message: "NotRun: x" })]
          : [row()],
    );
    expect(v).toEqual({ hashlessNotRun: ["M0001|50100"] });
  });

  test("a NONE group is checked against the NONE text", () => {
    const none = group("NONE", [50100]);
    const noneHash = resourcesDigest({ [SELECTOR_RESOURCE_NAME]: "NONE" });
    expect(groupHashVerdict(none, () => ({ resourcesHash: noneHash }), ran)).toEqual({
      hashlessNotRun: [],
    });
    expect("why" in groupHashVerdict(none, () => ({ resourcesHash: want }), ran)).toBe(true);
  });

  test("an echo entry in a group judged by hashes refuses it", () => {
    const withEcho = encodeGroups([{ mutantId: "M0001", codeunits: [50100] }], 79198);
    expect("why" in groupHashVerdict(withEcho, () => ({ resourcesHash: want }), ran)).toBe(true);
  });
});

describe("PR-679: the encoder and the well-formed check without echoes", () => {
  test("echo false sends no echo entry; echo true (the default) sends one first", () => {
    const groups = [
      { mutantId: "M0001", codeunits: [50100, 50101] },
      { mutantId: "M0002", codeunits: [50100] },
    ];
    const off = encodeGroups(groups, 79198, undefined, undefined, false);
    expect(off.map((e) => e.id)).toEqual(["M0001|50100", "M0001|50101", "M0002|50100"]);
    expect(off.some((e) => e.echo)).toBe(false);
    const on = encodeGroups(groups, 79198);
    expect(on.map((e) => e.id)).toEqual([
      "M0001|echo",
      "M0001|50100",
      "M0001|50101",
      "M0002|echo",
      "M0002|50100",
    ]);
  });

  test("an echo entry in a no-echo request is refused", () => {
    const on = encodeGroups([{ mutantId: "M0001", codeunits: [50100] }], 79198);
    expect(() => assertEntriesWellFormed(on, "Codeunit79198.", false)).toThrow(
      AlRunnerV3EntriesEncodeError,
    );
  });

  test("a request mixing an echoed group and an unechoed one is refused either way", () => {
    const mixed = [
      ...encodeGroups([{ mutantId: "M0001", codeunits: [50100] }], 79198),
      ...group("M0002", [50100]),
    ];
    expect(() => assertEntriesWellFormed(mixed, "Codeunit79198.", true)).toThrow(
      "does not start with its echo entry",
    );
    expect(() => assertEntriesWellFormed(mixed, "Codeunit79198.", false)).toThrow(
      "an echo entry in a request sent without echoes",
    );
  });

  test("without echoes a key is still one contiguous group", () => {
    const split = [
      ...group("M0001", [50100]),
      ...group("M0002", [50100]),
      ...group("M0001", [50101]),
    ];
    expect(() => assertEntriesWellFormed(split, "Codeunit79198.", false)).toThrow(
      "entries in two groups",
    );
  });
});

// Review S4: a request is sized WITH its echoes even when it drops them, so the fallback re-send of the same
// groups (every group with its echo) never passes the 256-entry cap.
test("PR-679: groupsThatFit counts each group's echo, so its echoed re-send fits the cap", () => {
  // 128 two-codeunit groups is 256 entries without echoes and 384 with them; 85 fit with echoes (255).
  const two = Array.from({ length: 200 }, (_, i) => ({
    mutantId: `M${i}`,
    codeunits: [i, i + 1],
  }));
  const n = groupsThatFit(two, () => 0);
  expect(n).toBe(85);
  expect(encodeGroups(two.slice(0, n), 79198).length).toBeLessThanOrEqual(ENTRIES_CHUNK_CAP);
});

describe("PR-679: condition 1, the build's own record (auto is unit-proven only)", () => {
  test("auto with a record like current's after the re-gate: drop allowed", () => {
    expect(echoDropOffReason(CURRENT_LIKE)).toBeUndefined();
  });

  test("auto with a candidate's bare record: kept", () => {
    expect(echoDropOffReason({})).toContain("entry-no-cross-selector-cache absent");
    expect(echoDropOffReason(undefined)).toContain("entry-no-cross-selector-cache absent");
  });

  test("auto with sidecarPolicySha missing (or not 40 hex): kept", () => {
    const { sidecarPolicySha: _p, ...noSha } = CURRENT_LIKE;
    expect(echoDropOffReason(noSha)).toBe("the build's record has no sidecarPolicySha");
    expect(echoDropOffReason({ ...CURRENT_LIKE, sidecarPolicySha: "21bf0901" })).toBe(
      "the build's record has no sidecarPolicySha",
    );
  });

  test("auto with echoDropFacts missing (every record gated before PR-679, current's today): kept", () => {
    const { echoDropFacts: _e, ...noEd } = CURRENT_LIKE;
    expect(echoDropOffReason(noEd)).toContain(`${ECHO_DROP_FACT} absent`);
    expect(
      echoDropOffReason({ ...CURRENT_LIKE, echoDropFacts: { [ECHO_DROP_FACT]: "diverged" } }),
    ).toContain(`${ECHO_DROP_FACT} diverged`);
  });

  test("each fact not matches: kept, with that fact named", () => {
    expect(
      echoDropOffReason({
        ...CURRENT_LIKE,
        batchFacts: { "entry-no-cross-selector-cache": "diverged" },
      }),
    ).toContain("entry-no-cross-selector-cache diverged");
    expect(
      echoDropOffReason({
        ...CURRENT_LIKE,
        sidecarFacts: { "entry-no-cross-sidecar-static": "unmeasurable" },
      }),
    ).toContain("entry-no-cross-sidecar-static unmeasurable");
    const { sidecarFacts: _s, ...noSc } = CURRENT_LIKE;
    expect(echoDropOffReason(noSc)).toContain("entry-no-cross-sidecar-static absent");
  });
});

describe("PR-679: the setting and the record", () => {
  const base = { packagesDir: "/p", bcVersion: "28.0.1.2" };

  test("echoDrop: absent stays absent (auto), auto and off are kept, any other value is refused by name", () => {
    expect(validateAlRunnerV3Config(base).echoDrop).toBeUndefined();
    expect(validateAlRunnerV3Config({ ...base, echoDrop: "auto" }).echoDrop).toBe("auto");
    expect(validateAlRunnerV3Config({ ...base, echoDrop: "off" }).echoDrop).toBe("off");
    expect(() => validateAlRunnerV3Config({ ...base, echoDrop: true })).toThrow(
      '"alRunnerV3.echoDrop" must be "auto" or "off"',
    );
  });

  test(".gated: echoDropFacts is read; a non-verdict value is dropped", () => {
    const g = {
      version: "v",
      binarySha256: "a".repeat(64),
      lethalCommit: "b".repeat(40),
    };
    expect(
      parseGated(JSON.stringify({ ...g, echoDropFacts: { [ECHO_DROP_FACT]: "matches" } }), "x")
        .echoDropFacts,
    ).toEqual({ [ECHO_DROP_FACT]: "matches" });
    expect(
      parseGated(JSON.stringify({ ...g, echoDropFacts: { [ECHO_DROP_FACT]: 1 } }), "x")
        .echoDropFacts,
    ).toBeUndefined();
    expect(parseGated(JSON.stringify(g), "x").echoDropFacts).toBeUndefined();
  });

  test("the manifest validator knows echoDropFacts and refuses a bad shape", () => {
    const row = {
      id: "edge-x",
      track: "edge",
      version: "v",
      binarySha256: "a".repeat(64),
      readingsFrom: "p",
      readingsDigest: "c".repeat(64),
      lethalCommit: "b".repeat(40),
      gatedAt: "2026-12-05T00:00:00Z",
    };
    expect(() =>
      parseGatedBuilds([{ ...row, echoDropFacts: { [ECHO_DROP_FACT]: 3 } }], new Set(["p"])),
    ).toThrow("echoDropFacts must map names to strings");
    expect(() =>
      parseGatedBuilds(
        [{ ...row, echoDropFacts: { [ECHO_DROP_FACT]: "matches" } }],
        new Set(["p"]),
      ),
    ).not.toThrow();
  });
});
