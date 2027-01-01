/**
 * R586c: per-build pins for the al-runner v3 update gate (design `/coord/handoff/R-586c/design.md`,
 * pre-commitment r18). A pin names, for ONE exact binary, the readings that differ from alpha.2's
 * expectations and are known and accepted. An entry passes only when the reading equals the pinned
 * one; nothing outside the table is covered; a build with no pin is judged as before.
 *
 * S5: a pin for a build that is or was `current` is never removed (a later `--regate` needs it).
 * No IO. The value imports are the hub text, bound by `r586c-pins.test.ts`, and the gated-builds data.
 * R814: a mechanical pin is an entry of `al-runner-v3-gated-builds.json` that names one hand pin here
 * as its readings; it holds no reading of its own. The one piece of state is the adopted-pin map,
 * set only by `checkGated` (`adoptV3Pin`).
 */
import { createHash } from "node:crypto";
import {
  STALE_BUFFER_FACT,
  type V3ContractResult,
  V3_CAPABILITY_FACTS,
  V3_CARRY_FACT,
  v3MuteKey,
} from "./al-runner-v3-contract";
import RAW_GATED_BUILDS from "./al-runner-v3-gated-builds.json";
import type { GatedBuild } from "./al-runner-v3-pin";
import { BC_HTTP_HUB_TEXT } from "./al-runner-v3-texts";

const REPO = "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues";

/**
 * M2: the logged text byte for byte, every regex special character escaped, `{n}` a number and
 * (with `{ cut: true }`, sleep-is-noop alone) `{cut}` the rest of a cut message. Anchored, no flags.
 */
export function pinPattern(template: string, o: { readonly cut?: boolean } = {}): RegExp {
  const tokens = o.cut === true ? /(\{n\}|\{cut\})/ : /(\{n\})/;
  const body = template
    .split(tokens)
    .map((part) => {
      if (part === "{n}") return String.raw`\d+`;
      if (o.cut === true && part === "{cut}") return '[^"]*';
      return part.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${body}$`);
}

export interface LegCPin {
  readonly verdict: "gone" | "refused";
  readonly measured: RegExp;
  /** Only sleep-is-noop: the no-flag wall is under 1000 ms. */
  readonly extra?: (measured: string) => boolean;
  readonly bc: "matches" | "differs";
  readonly issue?: string;
  readonly evidence: string;
}

export interface TRowPin {
  readonly key: string;
  /**
   * The committed baseline's row this pin replaces, compared exactly. Absent: survived/null/null
   * (R586c S4, the only shape before edge-8078bcf49, whose rows move from no-coverage too).
   */
  readonly from?: {
    readonly verdict: string;
    readonly errorClass: string | null;
    readonly killingTest: string | null;
  };
  readonly verdict: "error" | "killed" | "survived" | "no-coverage";
  readonly errorClass: string | null;
  readonly killingTest: string | null;
  readonly issue: string;
}

export interface XbPin {
  readonly exitCode: 3;
  readonly passed: 0;
  readonly notRun: 0;
}

export interface V3BuildPin {
  readonly id: string;
  /** The exact `--version` line. */
  readonly version: string;
  readonly binarySha256: string;
  readonly legC: Readonly<Record<string, LegCPin>>;
  readonly legT: {
    readonly rows: readonly TRowPin[];
    readonly counts: {
      readonly killed: number;
      readonly survived: number;
      readonly noCoverage: number;
    };
    readonly total: number;
    /** The refused tests leg T must read; absent: 3 (alpha.5's). */
    readonly refusedTests?: number;
  };
  readonly xb: XbPin;
  /**
   * PR-209 amendment 10: a FROZEN pin keeps readings as they were gated; only a manifest row's
   * `readingsFrom` reaches it (`FROZEN_V3_PINS`), never `findV3Pin` by build. Not part of the digest.
   */
  readonly frozen?: { readonly reason: string };
  /**
   * R782: #5798 is fixed upstream on this build: a serve test row carries `codeunit` and `method`
   * beside `name`, also for a dotted method. Only a pin with this flag lets serve-entries read the
   * row's own fields (`serveRowFieldsFor`); every other build keeps the name-only parse.
   */
  readonly serveRowFields?: {
    readonly issue: string;
    readonly evidence: string;
  };
  /**
   * R808: what `serve-keep-reasons` reads for the two entries that moved from edge 8078bcf49 on:
   * `commit` is a plain pass (no `notRun`), and on these builds `onrun-failed` has no row for the
   * test method `Codeunit50673.Never` (alpha.7 gives a `Codeunit<n>.OnRun` fail row, alpha.12 no
   * row at all; since #5859 a raising OnRun gives no row, as BC's Test Runner app does). Absent (alpha.2, alpha.5, older edges): the fact judges as before.
   */
  readonly serveKeepMoved?: {
    readonly commit: "plain pass";
    readonly onrunFailed: "no row";
    readonly evidence: string;
  };
  /**
   * R771 addendum 2: the WorkDate O1's CDO set reads on a build that runs Base Application's login
   * code (`LogInManagement.GetDefaultWorkDate`, the last G/L entry's date in the restored CRONUS demo
   * company of the CDO set's BC build). Every CDO Reader entry must read exactly it.
   */
  readonly o1?: {
    /** R807: how many package apps O1's CDO set must load; absent: 17 (alpha.12 also lists `Application`: 18). */
    readonly cdoApps?: number;
    readonly cdoWorkDate: string;
    readonly issue: string;
    readonly evidence: string;
    /**
     * PR-233 (pre-commitment master d46eaa1ee): this build refuses every row insert in the CDO set's session after the
     * partner apps' `OnAfterLogin` (al-runner f9116dc96, #8149). A KNOWN COVERAGE LOSS tracked on #8239, never "correct":
     * BC measured runs the inserts (bc4). `judgeOrderProbe` then expects exactly `O1_PARTNER_LOGIN_TESTS` refused with
     * exactly `text`. R1149 removes it when upstream's P2 lands.
     */
    readonly partnerLoginRefusal?: {
      readonly text: string;
      readonly issue: string;
      readonly evidence: string;
    };
  };
}

const ROW = (cu: number, method: string) =>
  `{"codeunit":${cu},"method":"${method}","name":"Codeunit${cu}.${method}"`;
/** PR-635: 10dd50ecb's ranAfterRefused line on leg C's LaterFails, byte for byte. */
const RAN_AFTER_HTTP =
  "ran after refused test HttpGetPublic (an outbound HTTP request that a test handler does not answer: the runtime never opens a connection (ADR-027). To run the); the missing state may cause this";

const noFlagUnderASecond = (measured: string): boolean => {
  const m = /; no flag: (\d+) ms$/.exec(measured);
  return m?.[1] !== undefined && Number(m[1]) < 1000;
};

const T_KEYS = [
  "a811b46c95a74b761966dc4d0fd260793ba4c503b9cc6c7efd6e554acb7563d8|Data Flag Ops|InsertTwiceWithKeyTrigger|lethal.remove-assignment|1",
  "c88702df06dca2c0edbdf144edf99c2682ad63278023dbd7e46f42c9875e0364|Data Flag Ops|InsertTwiceWithKeyTrigger|lethal.toggle-blank-string|1",
  "e75f9a0967677be80d3659fdc47e601d3764ac75077fb4d25c54b5f1322b2a8a|Data Flag Ops|InsertTwiceWithKeyTrigger|lethal.swap-modify-flag|1",
  "dd3aa023aa7fb2b7893efe181ccbf517d3ca97cbfacec07f3818c25c45c127dc|Data Key Probe|OnInsert|lethal.empty-block|1",
  "2d119c2ec73ab1ae52dbba9a46ff0f4bc4d1489684b7064c985ef4a94112ee7e|Data Key Probe|OnInsert|lethal.negate-conditional|1",
  "c88702df06dca2c0edbdf144edf99c2682ad63278023dbd7e46f42c9875e0364|Data Key Probe|OnInsert|lethal.toggle-blank-string|1",
  "0121538c88a9342b484d6597b43bf7bc9d138149790fb204378e0afae2086339|Data Key Probe|OnInsert|lethal.remove-assignment|1",
];

/**
 * The readings of alpha.5 (07342060e). The edge build `3.0.0-alpha.5+edge.20261024 (dcdf9e821)` was
 * measured IDENTICAL on every pinned reading (R756, evidence in /coord/handoff/R-756/), so both pins
 * share this one object and cannot drift. A later delta for either build must SPLIT this constant
 * into two first; never edit it in place (that would change the other build's pin).
 */
const ALPHA5_READINGS: Pick<V3BuildPin, "legC" | "legT" | "xb"> = {
  legC: {
    "none-selected-exit": {
      verdict: "gone",
      measured: pinPattern("exit 6, stdout 0 rows"),
      bc: "matches",
      evidence: "r7: the fix LethAL asked for in #5613 (a CLI shape, not a BC question)",
    },
    "quoted-name-unselectable": {
      verdict: "gone",
      measured: pinPattern("exit 0"),
      bc: "matches",
      evidence: "#5572 closed; LethAL selects by codeunit, never by name (design 2.1, S1)",
    },
    "refusal-cascade": {
      verdict: "gone",
      measured: pinPattern(
        `[${ROW(50654, "LaterFails")},"status":"fail","durationMs":{n},"message":"later","notRun":false}] exit 1`,
      ),
      bc: "matches",
      evidence: "#5610 closed: a plain Error() test fails with its own text, as BC does (r9 §4)",
    },
    "sleep-is-noop": {
      verdict: "gone",
      measured: pinPattern(
        `N=3: {n} ms [${ROW(50660, "ShortSleep")},"status":"pass","durationMs":{n},"notRun":false},${ROW(50660, "LongSleepA")},"status":"error","durationMs":{n},"message":"Test e{cut}; no flag: {n} ms`,
        { cut: true },
      ),
      extra: noFlagUnderASecond,
      bc: "matches",
      evidence:
        "verdict class only (r11 at 120 s); wall time and durationMs are not BC's (virtual clock; the backend guard keeps a virtual stop from being scored)",
    },
    "upstream-compile-errors": {
      verdict: "gone",
      measured: pinPattern("exit 3 null"),
      bc: "matches",
      evidence: "#5602 closed: BC never runs an app that does not compile (X (a), X (b))",
    },
    "refusal-row-shape": {
      verdict: "gone",
      measured: pinPattern(
        `[${ROW(50653, "HttpGet")},"status":"fail","durationMs":{n},"message":"${BC_HTTP_HUB_TEXT}","notRun":false}] exit 1`,
      ),
      bc: "matches",
      issue: `${REPO}/5700`,
      evidence: "R706 on bc1, owner ruling R712: the hub path is the oracle",
    },
    "duplicate-key-insert-raises": {
      verdict: "refused",
      measured: pinPattern(
        `[${ROW(50655, "DuplicateNamedKey")},"status":"error","durationMs":{n},"message":"NotRun: out-of-scope: the test ends while the error of a duplicate-key Insert into table Probe Row is deferred: whether the test runner raises it at the end of the test is not pinned","notRun":true}] exit 7`,
      ),
      bc: "differs",
      issue: `${REPO}/5788`,
      evidence:
        "BC fails the test at its end (r639 bc1 probe); v3 declines it: lost kills, never a wrong verdict",
    },
  },
  legT: {
    rows: T_KEYS.map((key) => ({
      key,
      verdict: "error" as const,
      errorClass: "runner-refused" as const,
      killingTest: null,
      issue: `${REPO}/5788`,
    })),
    // R975 (R-965): 6 Data Main rows survived -> no-coverage in the committed baseline (was 298/53/60).
    counts: { killed: 298, survived: 47, noCoverage: 66 },
    total: 418,
  },
  xb: { exitCode: 3, passed: 0, notRun: 0 },
};

// R771 addendum 1: the a157b2d34 pin overrides this fact's measured text only.
const { "duplicate-key-insert-raises": ALPHA5_DUPLICATE_KEY } = ALPHA5_READINGS.legC;
if (ALPHA5_DUPLICATE_KEY === undefined)
  throw new Error("al-runner-v3-pins: ALPHA5_READINGS has no duplicate-key-insert-raises fact");

/**
 * edge-8078bcf49's leg T: the 48 known differences (`TABLES_KNOWN_DIFFERENCES`) that now read BC's verdict.
 * 41 Commit rows (#5607) leave no-coverage; 7 duplicate-key rows (#5603) leave survived. From the update
 * gate's receipt at 4aa6ca6d, 2026-10-26 08:05Z (`/work/tools/al-runner-v3/failed/edge-8078bcf49@4aa6ca6d…`).
 */
const T_ROWS_8078BCF49: readonly TRowPin[] = [
  {
    key: "0121538c88a9342b484d6597b43bf7bc9d138149790fb204378e0afae2086339|Data Key Probe|OnInsert|lethal.remove-assignment|1",
    from: { verdict: "survived", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "DoubleInsertWithoutKeyTriggerRaises",
    issue: `${REPO}/5603`,
  },
  {
    key: "1b3e248d3e7bc05c1fdde76d54b76a1e545569932aa0ab4c88fc7b712b46c56c|Data Commit Ops|CommitThenFail|lethal.toggle-blank-string|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "1b3e248d3e7bc05c1fdde76d54b76a1e545569932aa0ab4c88fc7b712b46c56c|Data Commit Ops|CommitThenRunValueForm|lethal.toggle-blank-string|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "1b3e248d3e7bc05c1fdde76d54b76a1e545569932aa0ab4c88fc7b712b46c56c|Data Commit Ops|CommitThenRun|lethal.toggle-blank-string|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "21b9d09e6b335a9ea96efe2e73caa285daff8086160ab3e20da1f26d24269d6f|Data Commit Ops|CommitThenFail|lethal.void-method-call|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "21b9d09e6b335a9ea96efe2e73caa285daff8086160ab3e20da1f26d24269d6f|Data Commit Ops|CommitThenRunValueForm|lethal.void-method-call|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "21b9d09e6b335a9ea96efe2e73caa285daff8086160ab3e20da1f26d24269d6f|Data Commit Ops|CommitThenRun|lethal.void-method-call|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "251dd6161cf958c3f6113c2cd5b026ef28eea56795fffeae72fb0e4012b6bffe|Data Commit Ops|CommitThenFail|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "251dd6161cf958c3f6113c2cd5b026ef28eea56795fffeae72fb0e4012b6bffe|Data Commit Ops|CommitThenRunValueForm|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "251dd6161cf958c3f6113c2cd5b026ef28eea56795fffeae72fb0e4012b6bffe|Data Commit Ops|CommitThenRun|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "2c803bfacb04b831e6e6f26b4d200a42bad5b7cdb0014239df7d51bbeeb65aad|Data Commit Ops|CommitThenFail|lethal.remove-commit|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommittedWriteSurvivesFailure",
    issue: `${REPO}/5607`,
  },
  {
    key: "2c803bfacb04b831e6e6f26b4d200a42bad5b7cdb0014239df7d51bbeeb65aad|Data Commit Ops|CommitThenRunValueForm|lethal.remove-commit|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeValueFormCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "2c803bfacb04b831e6e6f26b4d200a42bad5b7cdb0014239df7d51bbeeb65aad|Data Commit Ops|CommitThenRun|lethal.remove-commit|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "2d119c2ec73ab1ae52dbba9a46ff0f4bc4d1489684b7064c985ef4a94112ee7e|Data Key Probe|OnInsert|lethal.negate-conditional|1",
    from: { verdict: "survived", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "DoubleInsertWithoutKeyTriggerRaises",
    issue: `${REPO}/5603`,
  },
  {
    key: "31c85a76e65c13426a668219969e39a8142b616aa307306f94a35e771add3abe|Data Commit Ops|CommitThenFail|lethal.flip-boolean-literal|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "31c85a76e65c13426a668219969e39a8142b616aa307306f94a35e771add3abe|Data Commit Ops|CommitThenRunValueForm|lethal.flip-boolean-literal|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "31c85a76e65c13426a668219969e39a8142b616aa307306f94a35e771add3abe|Data Commit Ops|CommitThenRun|lethal.flip-boolean-literal|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "31c85a76e65c13426a668219969e39a8142b616aa307306f94a35e771add3abe|Data Commit Target|OnRun|lethal.flip-boolean-literal|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "36aa6c656ce535d1f8e169d85419fcc897eec77e830ec1df81f4fe55b0704890|Data Commit Ops|CommitThenRunValueForm|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeValueFormCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "40277aa121cd95030531672f906db4dc1f238ef3179b8c58d7815e6a8fe957f5|Data Commit Ops|CommitThenRunValueForm|lethal.return-value|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeValueFormCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "4361e50c375e40305819b2dc3eae9e1dc245b3115684696da23bf724133c00aa|Data Commit Ops|CommitThenRun|lethal.empty-block|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "51c6e78adf06c3aa8581ffef24239e94d80d1bba49338f443290f9c3c885d01c|Data Commit Ops|CommitThenRunValueForm|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "62c04a6be11a180cf46d6c011b0700a891749b44dca1780ff2e501c6de19acb1|Data Commit Ops|CommitThenRun|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "637aa2af14e55ecf9861ea851a23f1ede61feeb72f8de7759d4fe738d201f242|Data Commit Target|OnRun|lethal.flip-boolean-literal|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "68807988b56909e3568b38e2441cfed9a27441ece816cf15fd358ffb9231098e|Data Commit Ops|CommitThenRun|lethal.shift-integer|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "69ab2635d97b4a033d6979b89c9577ff9099ed31bfcdea22e425161990f85c56|Data Commit Ops|CommitThenFail|lethal.void-method-call|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommittedWriteSurvivesFailure",
    issue: `${REPO}/5607`,
  },
  {
    key: "69ab2635d97b4a033d6979b89c9577ff9099ed31bfcdea22e425161990f85c56|Data Commit Ops|CommitThenRunValueForm|lethal.void-method-call|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeValueFormCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "69ab2635d97b4a033d6979b89c9577ff9099ed31bfcdea22e425161990f85c56|Data Commit Ops|CommitThenRun|lethal.void-method-call|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "82190937ce0dbddcf71b05b35fd9eb0f09f2a141e69489fc6a34db4db510a3b7|Data Commit Ops|CommitThenRunValueForm|lethal.shift-integer|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "835565180cc5c8787adf0255e105ebb308eeb1338b48576812c5b5c9fdebb0d3|Data Commit Ops|CommitThenFail|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommittedWriteSurvivesFailure",
    issue: `${REPO}/5607`,
  },
  {
    key: "84c847b650bf8648e34378707b482a1468e5cc8759ea3b61e0c8b3057312314d|Data Commit Ops|CommitThenRunValueForm|lethal.empty-block|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeValueFormCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "89a8f14203bc6c1a5b29130d054755d7cefe81df70216cb61972f009ff752f23|Data Commit Ops|CommitThenFail|lethal.void-method-call|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommittedWriteSurvivesFailure",
    issue: `${REPO}/5607`,
  },
  {
    key: "93bd96d69f211dd205aecc3b89564e852d93da1caa1d6eda69f4f3421b07c7a6|Data Commit Target|OnRun|lethal.empty-block|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "a811b46c95a74b761966dc4d0fd260793ba4c503b9cc6c7efd6e554acb7563d8|Data Flag Ops|InsertTwiceWithKeyTrigger|lethal.remove-assignment|1",
    from: { verdict: "survived", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "DoubleInsertWithoutKeyTriggerRaises",
    issue: `${REPO}/5603`,
  },
  {
    key: "b473f0f8762594047a5f52777f0ab590b94174b0b7816a51a572d18cad81f853|Data Commit Ops|CommitThenFail|lethal.empty-block|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommittedWriteSurvivesFailure",
    issue: `${REPO}/5607`,
  },
  {
    key: "b7639fc5337117f99a11c177444ce8ba186aec121acbabc26086c752caa4f696|Data Commit Ops|CommitThenFail|lethal.shift-integer|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "c26a0352dd867ea75f70b4b0bf99771e3bc838482b57fa9794099fafe15799ad|Data Commit Ops|CommitThenRunValueForm|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeValueFormCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "c26a0352dd867ea75f70b4b0bf99771e3bc838482b57fa9794099fafe15799ad|Data Commit Ops|CommitThenRun|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "c3ad0133a594bdcda453d6356d7f363351bede0c37c658750a3a22e227ba75fc|Data Commit Target|OnRun|lethal.void-method-call|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "c88702df06dca2c0edbdf144edf99c2682ad63278023dbd7e46f42c9875e0364|Data Flag Ops|InsertTwiceWithKeyTrigger|lethal.toggle-blank-string|1",
    from: { verdict: "survived", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "DoubleInsertWithoutKeyTriggerRaises",
    issue: `${REPO}/5603`,
  },
  {
    key: "c88702df06dca2c0edbdf144edf99c2682ad63278023dbd7e46f42c9875e0364|Data Key Probe|OnInsert|lethal.toggle-blank-string|1",
    from: { verdict: "survived", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "DoubleInsertWithoutKeyTriggerRaises",
    issue: `${REPO}/5603`,
  },
  {
    key: "ca03e7de5d868e018e122d4dac889646e338f75ed2cc3e073bed40be863c7bee|Data Commit Target|OnRun|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "cc8317f3018759ab8d5178fa9aff18f1c4de59a37d62241236cb641c95e55eca|Data Commit Ops|CommitThenRun|lethal.void-method-call|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "d15e08235aa3c09dd4023cff2d05ecdf0ddfad254da6c0f01337975c78c26724|Data Commit Ops|CommitThenFail|lethal.remove-assignment|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "survived",
    errorClass: null,
    killingTest: null,
    issue: `${REPO}/5607`,
  },
  {
    key: "d36581a980ee091d62faf54b2a4512ee7cb1db33aea2a4f417a5edde7ef9d79f|Data Commit Target|CommitRunNo|lethal.empty-block|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "dd3aa023aa7fb2b7893efe181ccbf517d3ca97cbfacec07f3818c25c45c127dc|Data Key Probe|OnInsert|lethal.empty-block|1",
    from: { verdict: "survived", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "DoubleInsertWithoutKeyTriggerRaises",
    issue: `${REPO}/5603`,
  },
  {
    key: "e315168a52168bfbb4fcedaf685fb51f456c87a33eb1879f610f29a75cfaebed|Data Commit Target|OnRun|lethal.remove-not|1",
    from: { verdict: "no-coverage", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "CommitBeforeCodeunitRunSucceeds",
    issue: `${REPO}/5607`,
  },
  {
    key: "e75f9a0967677be80d3659fdc47e601d3764ac75077fb4d25c54b5f1322b2a8a|Data Flag Ops|InsertTwiceWithKeyTrigger|lethal.swap-modify-flag|1",
    from: { verdict: "survived", errorClass: null, killingTest: null },
    verdict: "killed",
    errorClass: null,
    killingTest: "DoubleInsertWithoutKeyTriggerRaises",
    issue: `${REPO}/5603`,
  },
];

const O1_8078BCF49 = {
  cdoWorkDate: "2026-08-01",
  issue: `${REPO}/5743`,
  evidence:
    "O1's CDO set reads the login WorkDate 2026-08-01 in every Reader entry, as on a157b2d34 (8078bcf49 receipt at 4aa6ca6d)",
};

/**
 * The readings of edge-8078bcf49 (R804). edge-db0296678 was measured IDENTICAL on every pinned reading, so both
 * pins share this one object and cannot drift. A later delta for either build must SPLIT it first.
 */
const READINGS_8078BCF49: Omit<V3BuildPin, "id" | "version" | "binarySha256"> = {
  legC: {
    ...ALPHA5_READINGS.legC,
    "duplicate-key-insert-raises": {
      verdict: "gone",
      measured: pinPattern(
        // BC_END_OF_TEST_TEXT (al-runner-v3-contract imports this module, so it is written out; a test binds the two).
        `[${ROW(50655, "DuplicateNamedKey")},"status":"fail","durationMs":{n},"message":"The record in table Probe Row already exists. Identification fields and values: Key='K1'","notRun":false}] exit 1`,
      ),
      bc: "matches",
      issue: `${REPO}/5788`,
      evidence:
        "the duplicate-key Insert fails the test with BC's own end-of-test text (r639 bc1 probe)",
    },
    "commit-under-test-isolation": {
      verdict: "gone",
      measured: pinPattern(
        `[${ROW(50657, "CommitCall")},"status":"pass","durationMs":{n},"notRun":false}] exit 0`,
      ),
      bc: "matches",
      issue: `${REPO}/5607`,
      evidence: "a Commit under TestIsolation passes, as on BC (#5607 fixed upstream)",
    },
  },
  legT: {
    rows: T_ROWS_8078BCF49,
    // R975 (R-965 amendment 2): 6 Data Main OnValidate mutants survived -> no-coverage by line attribution.
    // PR-209 (amendment 6 item 4): +32 condition-true/blank-argument rows, their BC twins' 20 killed, 10 survived, 2
    // no-coverage; printed by the confirm run (/coord/handoff/PR-209/v3rec2/confirm-wr-t.log). Was 326 / 67 / 25 over 418.
    counts: { killed: 346, survived: 77, noCoverage: 27 },
    total: 450,
    refusedTests: 0,
  },
  xb: { exitCode: 3, passed: 0, notRun: 0 },
  serveRowFields: {
    issue: `${REPO}/5798`,
    evidence:
      "#5798 fixed upstream: the Dot.Step serve row carries codeunit 78850 and method Dot.Step (8078bcf49 receipt, leg N1E at 4aa6ca6d)",
  },
  o1: O1_8078BCF49,
  serveKeepMoved: {
    commit: "plain pass",
    onrunFailed: "no row",
    evidence:
      "R808: the commit test is a plain pass (#5607 fixed) and there is no row for the test method of a codeunit whose OnRun raises (alpha.7 gives a Codeunit<n>.OnRun fail row, alpha.12 no row at all; #5859); /coord/handoff/R-808/probe.md",
  },
};

export const V3_BUILD_PINS: readonly V3BuildPin[] = [
  {
    id: "alpha.5-07342060e",
    version: "al-runner 3.0.0-alpha.5 (07342060e)",
    binarySha256: "fd4d6d406a2f2170fccfe13413d51bbb1317b78b3ef5af3800ca9a6009b51db2",
    ...ALPHA5_READINGS,
  },
  {
    // Measured identical to alpha.5 on edge (R756). S5: a pin of a current build is never removed.
    id: "edge-dcdf9e821",
    version: "al-runner 3.0.0-alpha.5+edge.20261024 (dcdf9e821)",
    binarySha256: "0e3139359b37a7dd9c51377b64c0ae1acdcb208545f79075e4194571bbe03890",
    ...ALPHA5_READINGS,
  },
  {
    // Measured on the R-771 update gate at 55a1466b: alpha.5's readings plus N1E (#5798 fixed upstream).
    id: "edge-a157b2d34",
    version: "al-runner 3.0.0-alpha.5+edge.20261025 (a157b2d34)",
    binarySha256: "d9429e53a6938dbafb58108f61ce5408f65389bd9604ff94b4788ef26c8d17fb",
    ...ALPHA5_READINGS,
    // R771 addendum 1: a157b2d34 reads the same verdict with a new refusal message text.
    legC: {
      ...ALPHA5_READINGS.legC,
      "duplicate-key-insert-raises": {
        ...ALPHA5_DUPLICATE_KEY,
        measured: pinPattern(
          `[${ROW(50655, "DuplicateNamedKey")},"status":"error","durationMs":{n},"message":"NotRun: out-of-scope: the test ends while the error of a duplicate-key Insert into table Probe Row is deferred: whether the test runner raises it at the end of the test is measured only for TestIsolation = Codeunit and the default TransactionModel","notRun":true}] exit 7`,
        ),
      },
    },
    serveRowFields: {
      issue: `${REPO}/5798`,
      evidence:
        "#5798 fixed upstream: the Dot.Step serve row carries codeunit 78850 and method Dot.Step beside its name (R771 receipt, leg N1E on a157b2d34)",
    },
    o1: {
      cdoWorkDate: "2026-08-01",
      issue: `${REPO}/5743`,
      evidence:
        "upstream 5e1db1c7 runs LogInManagement.GetDefaultWorkDate at session open (as BC); BC 28.4.53241.53758's CRONUS demo company has 4178 G/L entries, the last on 2026-08-01 (R771 addendum 2 probe)",
    },
  },
  {
    // Measured on the update gate at 4aa6ca6d, 2026-10-26 08:05Z: every pinned defect fact reads gone
    // (duplicate-key as BC's end-of-test error, Commit under test isolation passes), and 48 of leg T's
    // known differences read BC's verdict. codeunit-runs-whole is still defect-present (as expected).
    id: "edge-8078bcf49",
    version: "al-runner 3.0.0-alpha.5+edge.20261026 (8078bcf49)",
    binarySha256: "614dc78c8513c6d5899fb402a121c2c6f910cbe255f56ab66a59f1a8f8d852d7",
    ...READINGS_8078BCF49,
  },
  {
    // Measured on the update gate at 242d770b, 2026-10-26 11:23Z: identical to edge-8078bcf49 on every
    // pinned reading (only the version line, timeout-is-cpu's text and O1's request count differ).
    id: "edge-db0296678",
    version: "al-runner 3.0.0-alpha.6+edge.20261026 (db0296678)",
    binarySha256: "4f9596510ececcfa5e5b235350e2b2658264abceb2d54d5fa01131e8ffab07db",
    ...READINGS_8078BCF49,
  },
  {
    // The v3.0.0-alpha.6 RELEASE (published 2026-10-26 10:36:50Z): the same commit as edge-db0296678, but another
    // binary (its own version line and sha256). Pinned on the same readings, as owner-ruled; its own update-gate
    // run is the measurement, and any reading off this table is a BLOCK (R804 addendum).
    id: "alpha.6-db0296678",
    version: "al-runner 3.0.0-alpha.6 (db0296678)",
    binarySha256: "92effe64d64dddcae98f80cc0e2e17a6429f977781ffe7b6b0f5eea6a231778d",
    ...READINGS_8078BCF49,
  },
  {
    // The v3.0.0-alpha.7 RELEASE (2026-10-26 20:55:26Z), gate-failed unpinned at 68568a19 with readings identical
    // to alpha.6 (only the version line and timeout-is-cpu's core number differ). Owner: "adopt if identical".
    id: "alpha.7-2c63a382e",
    version: "al-runner 3.0.0-alpha.7 (2c63a382e)",
    binarySha256: "af19368ded0c3f809877f6042bba1c40175c70fe418733178cbfb96ac7fcbb2d",
    ...READINGS_8078BCF49,
  },
  {
    // Edge 2c63a382e (20:53:56Z): the same commit as alpha.7, another binary; the same readings.
    id: "edge-2c63a382e",
    version: "al-runner 3.0.0-alpha.7+edge.20261026 (2c63a382e)",
    binarySha256: "31d2cf1fee463515c9bab5ba7a60d24845abacc5bb9709d89bb687b84423bbc6",
    ...READINGS_8078BCF49,
  },
  {
    // The v3.0.0-alpha.12 build (R807 pre-commitment, master 94b3337d): the same readings as alpha.7 (a masked diff of
    // the gate logs moved no verdict), except O1's partner set lists 18 package apps: alpha.12 adds `Application` (0 files,
    // from the folder). The update gate's own run is the measurement; any reading off this table is a BLOCK.
    id: "alpha.12-d4bc8d3a5",
    version: "al-runner 3.0.0-alpha.12 (d4bc8d3a5)",
    binarySha256: "c406b57f178066ebbca3a66d7f6436730b2a1956292a7ccb6120479a93ec12cf",
    ...READINGS_8078BCF49,
    o1: { ...O1_8078BCF49, cdoApps: 18 },
  },
  {
    // Edge d72d3197d (R-815 pre-commitment, master 7071d5c2): alpha.12's readings, by a masked diff of the two unpinned
    // gate logs. `current` follows edge (owner, 2026-11-05). The rejudge is the measurement of O1's CDO set and its seed
    // sub-check, which the unpinned run never reached; any reading off this table is a BLOCK.
    id: "edge-d72d3197d",
    version: "al-runner 3.0.0-alpha.13+edge.20261105 (d72d3197d)",
    binarySha256: "3e19dbec34826e2d057304d9e85859c04e87d69a5846bb738fe9567a00c22be4",
    ...READINGS_8078BCF49,
    o1: { ...O1_8078BCF49, cdoApps: 18 },
  },
  {
    // PR-255 (pre-commitment master a5ae23d6a, amendments 1 f7588531a and 2 f3e075564): upstream MAIN ccd0f823d (carries
    // #8365, kept sources), built here with upstream's recipe and gated as `current` (owner, q-20261120T084258-a6351212). It
    // replaces the superseded main-9835579c6 pin. The live root edge-d72d3197d's readings (the same constants, so it moves with
    // them) plus ONLY O1's partner-login refusal (PR-233, #8239: a known coverage loss, not BC's behaviour). The private gate
    // held on O1 alone.
    id: "main-ccd0f823d",
    version: "al-runner 3.0.0-alpha.14+main.20261120 (ccd0f823d)",
    binarySha256: "bc3595c4e2ff9c2ae63c7c02e1133155005414464f59ecd22dca9d4ab281ad7c",
    ...READINGS_8078BCF49,
    o1: {
      ...O1_8078BCF49,
      cdoApps: 18,
      partnerLoginRefusal: {
        // equal to the itest's O1_PARTNER_LOGIN_TEXT (pinned by pr255-main-pin.test.ts)
        text: "NotRun: out-of-scope: a read of a global of SingleInstance codeunit Server Setting Impl.: OnAfterLogin raised to the login subscribers of the partner dependency apps changed it before the first test, and it is not the one codeunit of the one subscriber's app with the measured globals (two Integer, a List of [Text], a Text): what BC leaves there is not pinned",
        issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/8239",
        evidence:
          "/coord/handoff/PR-255/root/private/ (main 9835579c6, 2026-11-20): the row inserts of O1's partner set refused with exactly this text, as PR-233 predicted; BC runs them (bc4, #8239 issuecomment-7014017475)",
      },
    },
  },
  {
    // R1161 (pre-commitment master 8277d49c4, docs/superpowers/specs/2026-11-22-r1161-main-ef9f6a222-pin.md): upstream MAIN
    // ef9f6a222, built here with upstream's recipe. It carries #8239's fix (PR #8622): O1's 16 partner-login row inserts run, as
    // on BC. So the pin is the live root edge-d72d3197d's readings EXACTLY, with NO o1.partnerLoginRefusal: O1 is judged
    // against BC's tables again. The first gate (judged on main-ccd0f823d's pin) failed on O1 alone, by those 16 rows passing.
    id: "main-ef9f6a222",
    version: "al-runner 3.0.0-alpha.14+main.20261122 (ef9f6a222)",
    binarySha256: "8d36889656d8152f5c84c17a47a2e22303744622390b717d5d646b04d0c53bfe",
    ...READINGS_8078BCF49,
    o1: { ...O1_8078BCF49, cdoApps: 18 },
  },
  {
    // PR-635 amendment 4 (docs/superpowers/specs/2026-12-03-pr635-ran-after-refused.md §7): upstream MAIN 10dd50ecb
    // (ADR-083, #10150). main-ef9f6a222's readings with ONE change: refusal-cascade's LaterFails now runs after the
    // refused HttpGetPublic and fails "later", carrying ranAfterRefused (receipt /coord/handoff/PR-635/root-10dd-s3/),
    // plus LethAL's own ranAfterHead (amendment 4.2; read /coord/handoff/PR-635/rc-measure-s3/rc.log).
    id: "main-10dd50ecb",
    version: "al-runner 3.0.0-alpha.16+main.20261203 (10dd50ecb)",
    binarySha256: "65b990312dc2c0567c00183d62811d0141b2e0f92d4cb0296a345a79a04a8fc6",
    ...READINGS_8078BCF49,
    legC: {
      ...READINGS_8078BCF49.legC,
      "refusal-cascade": {
        verdict: "gone",
        measured: pinPattern(
          `[${ROW(50654, "LaterFails")},"status":"error","durationMs":{n},"message":"NotRun: out-of-scope: ${RAN_AFTER_HTTP}; this failure is not trusted: later","notRun":true,"ranAfterRefused":"${RAN_AFTER_HTTP}","ranAfterHead":"HttpGetPublic"}] exit 1`,
        ),
        bc: "matches",
        issue: `${REPO}/10150`,
        evidence:
          "ADR-083 (#10150): the later test runs and fails with its own text, as on BC; LethAL withholds it (PR-635)",
      },
    },
    o1: { ...O1_8078BCF49, cdoApps: 18 },
  },
  {
    // main-10dd50ecb's readings with ONE change, in refusal-cascade's raw row: `"flagged":true`. Since upstream's b07595f3e8
    // (#9914) a failed, refused or skipped row says too that its test ran through an unprobed assumption; before, only a pass
    // did. LethAL decides by `flagged` on a pass only. Agreed for this build before its second gate, by kraken on the
    // owner's behalf (q-20261231T092055-2b533e2d).
    id: "edge-aebcadde0",
    version: "al-runner 3.0.0-alpha.18+edge.20261231 (aebcadde0)",
    binarySha256: "d038eaa35bde833a6678a873cb0acf1f1f86f1798775a13fc0cfe39d93d4486e",
    ...READINGS_8078BCF49,
    legC: {
      ...READINGS_8078BCF49.legC,
      "refusal-cascade": {
        verdict: "gone",
        measured: pinPattern(
          `[${ROW(50654, "LaterFails")},"status":"error","durationMs":{n},"message":"NotRun: out-of-scope: ${RAN_AFTER_HTTP}; this failure is not trusted: later","notRun":true,"flagged":true,"ranAfterRefused":"${RAN_AFTER_HTTP}","ranAfterHead":"HttpGetPublic"}] exit 1`,
        ),
        bc: "matches",
        issue: `${REPO}/10150`,
        evidence:
          "ADR-083 (#10150): the later test runs and fails with its own text, as on BC; LethAL withholds it (PR-635). #9914: the row is flagged",
      },
    },
    o1: { ...O1_8078BCF49, cdoApps: 18 },
  },
];

/**
 * PR-635 amendment 5: a hand pin's pre-committed leg C readings that differ from its root pin. A private gate may pass
 * on that pin only if `preCommitment` is an ancestor of the run's commit, the run's own receipt reads each fact as
 * pinned, and the pin less these facts IS the root (`privatePinRefusal`). Outside the pins, so no digest moves.
 */
export interface PrivatePinDelta {
  readonly root: string;
  readonly legC: readonly string[];
  readonly preCommitment: string;
}
export const PRIVATE_PIN_DELTAS: Readonly<Record<string, PrivatePinDelta>> = {
  // amendment 4 (fe3be1c46) pre-committed refusal-cascade's reading on 10dd50ecb (4.2 added LethAL's own field)
  "main-10dd50ecb": {
    root: "main-ef9f6a222",
    legC: ["refusal-cascade"],
    preCommitment: "fe3be1c4626d40a03f1f56e4da27b0f354494b27",
  },
};

/** The readings before PR-209 moved leg T's counts: master's own, byte for byte (digest e8ce7f40...). */
const READINGS_PRE_PR209: Omit<V3BuildPin, "id" | "version" | "binarySha256"> = {
  ...READINGS_8078BCF49,
  legT: {
    ...READINGS_8078BCF49.legT,
    counts: { killed: 326, survived: 67, noCoverage: 25 },
    total: 418,
  },
};

const frozenReason = (why: string): { readonly reason: string } => ({
  reason: `Frozen by PR-209 amendment 10 (owner ruling q-20261119T154107-12f69ed1) with the readings it was gated with, before PR-209 moved leg T's counts: ${why}. Per-row detail: docs/superpowers/specs/2026-11-19-pr209-optin-default-on.md section 0k.`,
});

/**
 * PR-209 amendment 10: pins kept only for the gate-manifest rows that cannot move to the new readings.
 * Reachable ONLY through a manifest row's `readingsFrom` (`handV3Pin`); never in `V3_BUILD_PINS`, so
 * `findV3Pin` never answers a build with one. A row moves to live readings by a deliberate edit with a pass.
 */
export const FROZEN_V3_PINS: readonly V3BuildPin[] = [
  {
    id: "edge-d72d3197d-frozen-pre-pr209",
    version: "al-runner 3.0.0-alpha.13+edge.20261105 (d72d3197d)",
    binarySha256: "3e19dbec34826e2d057304d9e85859c04e87d69a5846bb738fe9567a00c22be4",
    ...READINGS_PRE_PR209,
    o1: { ...O1_8078BCF49, cdoApps: 18 },
    frozen: frozenReason(
      "edge-42af5d384 fails leg C (serve-keep-reasons, R1000); the other rows were not re-gated",
    ),
  },
  {
    id: "alpha.12-d4bc8d3a5-frozen-pre-pr209",
    version: "al-runner 3.0.0-alpha.12 (d4bc8d3a5)",
    binarySha256: "c406b57f178066ebbca3a66d7f6436730b2a1956292a7ccb6120479a93ec12cf",
    ...READINGS_PRE_PR209,
    o1: { ...O1_8078BCF49, cdoApps: 18 },
    frozen: frozenReason("alpha.12 fails leg C (refuses strictOrder, PR-114a)"),
  },
];

/**
 * R814: one gated build. `readingsFrom` names a hand pin in `V3_BUILD_PINS`, never another entry, and
 * the strict parse refuses any other key: an entry cannot carry a reading, so it cannot move a verdict.
 * `readingsDigest` binds it to that pin's readings as they were gated: an edit of the hand pin fails
 * `r814-gated-builds.test.ts` until a person re-gates (a mechanical entry never moves with no run).
 * `track: "release"` is the manifest: what a user may install (`tag` names it). `track: "edge"` is
 * the record of what `current` was; a user cannot fetch one once edge moves. PR-255: `track: "main"` is a locally
 * built upstream main commit gated by `--main`: like edge, a record of what `current` was, never the manifest.
 */
export interface GatedBuildEntry {
  readonly id: string;
  readonly track: "edge" | "release" | "main";
  readonly tag?: string;
  readonly version: string;
  readonly binarySha256: string;
  readonly readingsFrom: string;
  readonly readingsDigest: string;
  readonly lethalCommit: string;
  readonly gatedAt: string;
  readonly warnFacts?: Readonly<Record<string, string>>;
  /** PR-117: leg C's capability readings, only from a gate whose DBM batched and passed. */
  readonly batchFacts?: Readonly<Record<string, string>>;
  /** PR-676: leg SC's readings, run on the build WITH its .NET sidecar (`GatedBuild.sidecarFacts`). */
  readonly sidecarFacts?: Readonly<Record<string, string>>;
  /** PR-676: the policy file's blob sha that reading was taken under (`GatedBuild.sidecarPolicySha`). */
  readonly sidecarPolicySha?: string;
  /** PR-679: leg ED's reading, only from a gate whose ED passed (`GatedBuild.echoDropFacts`). */
  readonly echoDropFacts?: Readonly<Record<string, string>>;
  /** PR-680: the sidecar's sha256 the `echo-drop:*` keys were measured under (`GatedBuild.echoDropSidecarSha`). */
  readonly echoDropSidecarSha?: string;
  /**
   * PR-680 (S1): sha256 of the ordered realpath list of the assembly folders leg EM measured under (one per line, joined
   * with "\n"; `GatedBuild.echoDropAssemblyDirsSha`). The list itself is a machine path and lives in `.gated` only.
   */
  readonly echoDropAssemblyDirsSha?: string;
  /** PR-680 (r5b): the folders' listing hash (`GatedBuild.echoDropAssemblyHash`). */
  readonly echoDropAssemblyHash?: string;
  /** PR-680 (r5b): the file count under them (`GatedBuild.echoDropAssemblyFiles`). */
  readonly echoDropAssemblyFiles?: number;
  /** PR-680 (r5b): the requests per daemon leg EM measured, the consumer's depth cap (`GatedBuild.echoDropRequests`). */
  readonly echoDropRequests?: number;
  /** PR-680: how many measured daemons ran at once (`GatedBuild.echoDropPool`), a positive integer. */
  readonly echoDropPool?: number;
  /** PR-680: its contents' sha256, or "missing" (`GatedBuild.echoDropConfigSha`). */
  readonly echoDropConfigSha?: string;
  /**
   * R886: the sha256 of the .NET sidecar dll built from this build's commit, or why it was not
   * built. A record only: nothing here moves a verdict, and the path is local, so it is not kept
   * here (`.gated` has it). The strict parse reads both, and no code acts on them yet.
   */
  readonly dotnetSidecarSha256?: string;
  readonly dotnetSidecarNote?: string;
}

const GATED_BUILD_KEYS = new Set([
  "dotnetSidecarSha256",
  "dotnetSidecarNote",
  "id",
  "track",
  "tag",
  "version",
  "binarySha256",
  "readingsFrom",
  "readingsDigest",
  "lethalCommit",
  "gatedAt",
  "warnFacts",
  "batchFacts",
  "sidecarFacts",
  "sidecarPolicySha",
  "echoDropFacts",
  "echoDropSidecarSha",
  "echoDropAssemblyDirsSha",
  "echoDropAssemblyHash",
  "echoDropAssemblyFiles",
  "echoDropRequests",
  "echoDropPool",
  "echoDropConfigSha",
]);

/** PR-680 (S1): machine paths `.gated` keeps and the committed ledger must never carry. */
const LEDGER_PATH_KEYS = ["echoDropAssemblyDirs", "echoDropConfigPath"] as const;

/** A digest of what a pin judges and changes, so an edit of a root pin cannot pass unseen. */
export function v3ReadingsDigest(pin: V3BuildPin): string {
  const { id: _id, version: _version, binarySha256: _sha, frozen: _frozen, ...readings } = pin;
  const text = JSON.stringify(readings, (_k, v: unknown) =>
    v instanceof RegExp || typeof v === "function" ? String(v) : v,
  );
  return createHash("sha256").update(text).digest("hex");
}

/** The fault in one raw entry, or undefined. */
function gatedBuildFault(e: Record<string, unknown>): string | undefined {
  for (const k of LEDGER_PATH_KEYS)
    if (k in e)
      return `"${k}" is a machine path: the committed ledger keeps its sha (echoDropAssemblyDirsSha, echoDropConfigSha), never the path`;
  for (const k of Object.keys(e)) if (!GATED_BUILD_KEYS.has(k)) return `unknown key "${k}"`;
  for (const k of ["id", "version", "readingsFrom", "gatedAt"])
    if (typeof e[k] !== "string" || e[k] === "") return `no ${k}`;
  if (e.track !== "edge" && e.track !== "release" && e.track !== "main")
    return "track must be edge, release or main";
  if (e.track === "release" && typeof e.tag !== "string") return "a release needs its tag";
  if (typeof e.binarySha256 !== "string" || !/^[0-9a-f]{64}$/.test(e.binarySha256))
    return "no binarySha256";
  if (typeof e.readingsDigest !== "string" || !/^[0-9a-f]{64}$/.test(e.readingsDigest))
    return "no readingsDigest";
  if (typeof e.lethalCommit !== "string" || !/^[0-9a-f]{40}$/.test(e.lethalCommit))
    return "no lethalCommit";
  const wf = e.warnFacts;
  if (
    wf !== undefined &&
    (typeof wf !== "object" || wf === null || Object.values(wf).some((v) => typeof v !== "string"))
  )
    return "warnFacts must map names to strings";
  const bf = e.batchFacts;
  if (
    bf !== undefined &&
    (typeof bf !== "object" || bf === null || Object.values(bf).some((v) => typeof v !== "string"))
  )
    return "batchFacts must map names to strings";
  const sf = e.sidecarFacts;
  if (
    sf !== undefined &&
    (typeof sf !== "object" || sf === null || Object.values(sf).some((v) => typeof v !== "string"))
  )
    return "sidecarFacts must map names to strings";
  const ef = e.echoDropFacts;
  if (
    ef !== undefined &&
    (typeof ef !== "object" || ef === null || Object.values(ef).some((v) => typeof v !== "string"))
  )
    return "echoDropFacts must map names to strings";
  if (
    e.echoDropSidecarSha !== undefined &&
    (typeof e.echoDropSidecarSha !== "string" || !/^[0-9a-f]{64}$/.test(e.echoDropSidecarSha))
  )
    return "bad echoDropSidecarSha";
  if (
    e.echoDropAssemblyDirsSha !== undefined &&
    (typeof e.echoDropAssemblyDirsSha !== "string" ||
      !/^[0-9a-f]{64}$/.test(e.echoDropAssemblyDirsSha))
  )
    return "bad echoDropAssemblyDirsSha";
  if (
    e.echoDropAssemblyHash !== undefined &&
    (typeof e.echoDropAssemblyHash !== "string" || !/^[0-9a-f]{64}$/.test(e.echoDropAssemblyHash))
  )
    return "bad echoDropAssemblyHash";
  for (const k of ["echoDropAssemblyFiles", "echoDropRequests"] as const) {
    const n = e[k];
    if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 0))
      return `bad ${k}`;
  }
  if (
    e.echoDropPool !== undefined &&
    (typeof e.echoDropPool !== "number" || !Number.isInteger(e.echoDropPool) || e.echoDropPool < 1)
  )
    return "bad echoDropPool";
  if (
    e.echoDropConfigSha !== undefined &&
    (typeof e.echoDropConfigSha !== "string" ||
      !/^(?:[0-9a-f]{64}|missing)$/.test(e.echoDropConfigSha))
  )
    return "bad echoDropConfigSha";
  if (
    e.sidecarPolicySha !== undefined &&
    (typeof e.sidecarPolicySha !== "string" || !/^[0-9a-f]{40}$/.test(e.sidecarPolicySha))
  )
    return "bad sidecarPolicySha";
  if (
    e.dotnetSidecarSha256 !== undefined &&
    (typeof e.dotnetSidecarSha256 !== "string" || !/^[0-9a-f]{64}$/.test(e.dotnetSidecarSha256))
  )
    return "bad dotnetSidecarSha256";
  if (
    e.dotnetSidecarNote !== undefined &&
    (typeof e.dotnetSidecarNote !== "string" || e.dotnetSidecarNote === "")
  )
    return "bad dotnetSidecarNote";
  return undefined;
}

/**
 * The strict parse of the gated-builds data; any fault throws by name. `handPinIds`: the hand pins
 * this checkout knows, so `readingsFrom` can never name an entry or nothing.
 */
export function parseGatedBuilds(
  raw: unknown,
  handPinIds: ReadonlySet<string>,
): readonly GatedBuildEntry[] {
  if (!Array.isArray(raw)) throw new Error("al-runner-v3-gated-builds: not an array");
  const ids = new Set<string>();
  const builds = new Set<string>();
  return raw.map((x: unknown) => {
    const e = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
    const fault = gatedBuildFault(e);
    if (fault !== undefined)
      throw new Error(`al-runner-v3-gated-builds: ${String(e.id)}: ${fault}`);
    const entry = e as unknown as GatedBuildEntry;
    if (!handPinIds.has(entry.readingsFrom))
      throw new Error(
        `al-runner-v3-gated-builds: ${entry.id}: readingsFrom "${entry.readingsFrom}" is no hand pin`,
      );
    const build = `${entry.version}|${entry.binarySha256}`;
    if (ids.has(entry.id) || builds.has(build))
      throw new Error(`al-runner-v3-gated-builds: ${entry.id}: a duplicate`);
    ids.add(entry.id);
    builds.add(build);
    return entry;
  });
}

/** Parsed on first use, so a bad row refuses on the v3 path, never at every importer's load. */
let gatedBuildsMemo: readonly GatedBuildEntry[] | undefined;
export function gatedBuilds(): readonly GatedBuildEntry[] {
  gatedBuildsMemo ??= parseGatedBuilds(RAW_GATED_BUILDS, new Set(allHandPinIds()));
  return gatedBuildsMemo;
}

/** Every hand pin id a manifest row may name: the live pins and the frozen ones. */
export function allHandPinIds(): string[] {
  return [...V3_BUILD_PINS, ...FROZEN_V3_PINS].map((p) => p.id);
}

/** The hand pin with this id (live or frozen), or undefined. */
export function handV3Pin(id: string): V3BuildPin | undefined {
  return [...V3_BUILD_PINS, ...FROZEN_V3_PINS].find((p) => p.id === id);
}

/** R814: this build's entry in the committed gated builds (version line AND sha256). */
export function findGatedBuild(version: string, binarySha256: string): GatedBuildEntry | undefined {
  return gatedBuilds().find((e) => e.version === version && e.binarySha256 === binarySha256);
}

/** The alpha number of a release tag, or -1. */
export function alphaOfEntry(e: { readonly tag?: string }): number {
  return Number(/^v3\.0\.0-alpha\.(\d+)$/.exec(e.tag ?? "")?.[1] ?? -1);
}

/** The newest gated release: what a user is told to install. */
export function newestGatedRelease(): GatedBuildEntry | undefined {
  return gatedBuilds()
    .filter((e) => e.track === "release")
    .reduce<GatedBuildEntry | undefined>(
      (best, e) => (best === undefined || alphaOfEntry(e) > alphaOfEntry(best) ? e : best),
      undefined,
    );
}

const adoptedPins = new Map<string, string>();

/**
 * R814: for this process, read this exact build by hand pin `from`. `checkGated` is the only caller:
 * a `.gated` that names `readingsFrom`, or a candidate with `LETHAL_V3_PIN_FROM`. It is why a lane
 * behind master still reads a build its checkout has no entry for. An unknown id throws by name.
 */
export function adoptV3Pin(version: string, binarySha256: string, from: string): void {
  const root = handV3Pin(from);
  if (root === undefined)
    throw new Error(
      `al-runner-v3-unknown-readings: "${from}" is no pin in this checkout; merge master`,
    );
  if (root.frozen !== undefined)
    throw new Error(
      `al-runner-v3-unknown-readings: "${from}" is a frozen pin (PR-209 amendment 10); a live run never judges by it`,
    );
  adoptedPins.set(`${version}|${binarySha256}`, from);
}

/** Tests only: `adoptV3Pin` is process state. */
export function resetAdoptedV3Pins(): void {
  adoptedPins.clear();
  measurePins.clear();
}

/** PR-739: `--al-runner-measure`'s facts value: no pin, or one live hand pin by id. */
export type V3MeasureFacts = "none" | `pin:${string}`;

/** PR-739: the hand pin id a facts value names, or `undefined` for `none`. */
export function measurePinOf(facts: V3MeasureFacts): string | undefined {
  return facts === "none" ? undefined : facts.slice("pin:".length);
}

/** PR-739: `--al-runner-measure`'s pin per build key; `null` is `none`. Wins over every other pin. */
const measurePins = new Map<string, string | null>();

/**
 * PR-739 (spec §3.2, review B1): in measure mode this build is read ONLY by the pin the facts value
 * names (`pin` for `pin:<id>`, `undefined` for `none`), never by its own hand pin or manifest row,
 * so two builds measured under one facts value take one path. `undefined` with `measure: false`
 * clears it, for a normal session of the same bytes in the same process.
 */
export function setV3MeasurePin(
  version: string,
  binarySha256: string,
  measure: { readonly on: boolean; readonly pin?: string },
): void {
  const key = `${version}|${binarySha256}`;
  if (!measure.on) {
    measurePins.delete(key);
    return;
  }
  const problem = measure.pin === undefined ? undefined : v3MeasurePinProblem(measure.pin);
  if (problem !== undefined) throw new Error(problem);
  measurePins.set(key, measure.pin ?? null);
}

/** PR-739: why hand pin `id` cannot be a `pin:` facts value, or `undefined` when it can. */
export function v3MeasurePinProblem(id: string): string | undefined {
  const root = handV3Pin(id);
  if (root !== undefined && root.frozen === undefined) return undefined;
  return `al-runner-v3-measure-pin: "${id}" is ${root === undefined ? "no pin in this checkout" : "a frozen pin (PR-209 amendment 10)"}; --al-runner-measure pin:<id> takes a live hand pin id`;
}

/**
 * The pin for this exact binary: the version line AND the sha256 must both be equal. A hand pin wins,
 * then a committed gated build, then an adopted one (R814). Those two answer with the hand pin's
 * readings, the same objects, under that hand pin's id. PR-739: a measure-mode build answers only
 * by its measure pin (`setV3MeasurePin`).
 */
export function findV3Pin(version: string, binarySha256: string): V3BuildPin | undefined {
  const key = `${version}|${binarySha256}`;
  if (measurePins.has(key)) {
    const from = measurePins.get(key);
    const root = from === undefined || from === null ? undefined : handV3Pin(from);
    return root === undefined ? undefined : { ...root, version, binarySha256 };
  }
  return ownV3Pin(version, binarySha256);
}

/** PR-739: the build's own pin, measure mode aside (for the "own pin ignored" notice). */
export function ownV3Pin(version: string, binarySha256: string): V3BuildPin | undefined {
  const hand = V3_BUILD_PINS.find((p) => p.version === version && p.binarySha256 === binarySha256);
  if (hand !== undefined) return hand;
  const from =
    findGatedBuild(version, binarySha256)?.readingsFrom ??
    adoptedPins.get(`${version}|${binarySha256}`);
  const root = from === undefined ? undefined : handV3Pin(from);
  return root === undefined ? undefined : { ...root, version, binarySha256 };
}

/**
 * R-762 B: is the §6 Sleep coverage rule retired for this session? True only when the build's pin
 * (`findV3Pin`: version line AND sha256) records `sleep-is-noop` as `gone` AND this session's own
 * probe reads it `gone` too. No pin, a pin that records anything else, a probe that did not run or
 * reads anything else: the rule stays.
 */
export function sleepRuleRetiredFor(
  contract: V3ContractResult | undefined,
  version: string,
  binarySha256: string,
): boolean {
  if (findV3Pin(version, binarySha256)?.legC["sleep-is-noop"]?.verdict !== "gone") return false;
  return contract?.facts.find((f) => f.fact === "sleep-is-noop")?.verdict === "gone";
}

/**
 * PR-114a: why baseline batching is OFF for this session, or `undefined` when it is allowed. Allowed
 * only when ALL hold: the build's own gate record (`.gated` or the manifest row) carries `batchFacts`
 * with every `V3_CAPABILITY_FACTS` fact `matches` (PR-117: written only by a gate whose DBM batched
 * and passed; no list, no candidate rule); this
 * session's probe reads every `V3_CAPABILITY_FACTS` fact `matches`; and `sleepRuleRetiredFor` is true
 * (§6 of draft 3).
 */
export function baselineBatchingOffReason(
  contract: V3ContractResult | undefined,
  version: string,
  binarySha256: string,
  gated: Pick<GatedBuild, "batchFacts" | "lethalCommit"> | undefined,
): string | undefined {
  const recorded = gated?.batchFacts;
  if (recorded === undefined)
    return `this build's gate record (lethalCommit ${gated?.lethalCommit || "none"}) has no batchFacts`;
  for (const name of V3_CAPABILITY_FACTS) {
    const was = recorded[name];
    if (was === undefined) return `${name} not recorded`;
    if (was !== "matches") return `the gate read ${name} ${was}`;
  }
  for (const name of V3_CAPABILITY_FACTS) {
    const read = contract?.facts.find((f) => f.fact === name)?.verdict;
    if (read !== "matches") return `${name} read ${read ?? "unmeasured"}`;
  }
  if (!sleepRuleRetiredFor(contract, version, binarySha256))
    return "the §6 Sleep rule is not retired";
  return undefined;
}

/**
 * PR-340 §4 (amendment 1): why the carry walk is OFF for this session, or `undefined` when it is allowed.
 * This session's probe must read `batch-sequential-carry` `matches`; the build's own gate record
 * (`batchFacts`) must not record it as anything else (a recorded `diverged` wins). A record WITHOUT the
 * fact does not block: no build could carry it before this change, and every session runs the probe.
 * Deliberately NOT part of `baselineBatchingOffReason`: the carry fact never moves batching.
 */
export function carryWalkOffReason(
  contract: V3ContractResult | undefined,
  gated: Pick<GatedBuild, "batchFacts" | "lethalCommit"> | undefined,
): string | undefined {
  const was = gated?.batchFacts?.[V3_CARRY_FACT];
  if (was !== undefined && was !== "matches") return `the gate read ${V3_CARRY_FACT} ${was}`;
  const read = contract?.facts.find((f) => f.fact === V3_CARRY_FACT)?.verdict;
  if (read !== "matches")
    return `this session's probe read ${V3_CARRY_FACT} ${read ?? "unmeasured"}`;
  return undefined;
}

/** PR-114a: may this session batch the baseline's test codeunits? False until the build's own gate record says so. */
export const baselineBatchingFor = (
  contract: V3ContractResult | undefined,
  version: string,
  binarySha256: string,
  gated: Pick<GatedBuild, "batchFacts" | "lethalCommit"> | undefined,
): boolean => baselineBatchingOffReason(contract, version, binarySha256, gated) === undefined;

/** PR-256 (rule 7): the leg-C capability fact `alRunnerV3.stopGroups` needs (upstream #8564). */
export const STOP_GROUPS_FACT = "stop-groups";

/** PR-402 (R1182): the capability fact `alRunnerV3.loginReplay` needs. Measured by the update gate (step 2); no record carries it yet. Before any gate writes it, read R1223 (a kill could rest on a replayed login alone) and R1226 (a mutant's login-time effect could be lost): neither is built, and this fact is the only lock. */
export const LOGIN_REPLAY_FACT = "login-replay";

/** PR-402: does this build's gate record read the `login-replay` fact `matches`? */
export function loginReplayFor(gated: Pick<GatedBuild, "batchFacts"> | undefined): boolean {
  return gated?.batchFacts?.[LOGIN_REPLAY_FACT] === "matches";
}

/**
 * PR-256 (rule 7): does this build's own gate record (`.gated` or the manifest row, as PR-117's capability
 * facts) read the `stop-groups` fact `matches`? No record carries it yet: the probe and the gate of the first
 * build with #8564 write it, so `alRunnerV3.stopGroups` is refused on every build until then.
 */
export function stopGroupsFor(gated: Pick<GatedBuild, "batchFacts"> | undefined): boolean {
  return gated?.batchFacts?.[STOP_GROUPS_FACT] === "matches";
}

/** R1201: did this build's own gate see it pass the repro of the stale-record raise BC does not make? Lifts `staleBufferGuard`. */
export function staleBufferServedFor(gated: Pick<GatedBuild, "batchFacts"> | undefined): boolean {
  return gated?.batchFacts?.[STALE_BUFFER_FACT] === "matches";
}

/** Did this build's gate see that a subscriber bound by hand is gone when its test codeunit ends? */
export function mocksEndWithCodeunitFor(
  gated: Pick<GatedBuild, "batchFacts"> | undefined,
): boolean {
  return (["batch-no-cross-subscriber", "entry-no-cross-manual-subscriber"] as const).every(
    (fact) => gated?.batchFacts?.[fact] === "matches",
  );
}

/** PR-679: the fact leg ED writes into a gate record whose ED passed. */
export const ECHO_DROP_FACT = "echo-drop-leg";

/**
 * PR-680 (r5b): leg EM's two facts, one per set of paths a mutant request can be on with a PASSED sidecar: the sidecar
 * (`echo-drop:sidecar+timeout-stop`), the sidecar and stop groups (`echo-drop:sidecar+stop`). A request drops its echoes
 * only when the key of its EXACT set reads `matches`. The sets `{}` and `{stop}` have no key: they never lift (the embedded
 * helper, PR-688), except `{}` under PR-679's own rule in a leg-ED or test session that rules the helper out.
 * PR-865 (R1413): the no-stop set's requests carry `stopAfterTimeout`, so its key is a new one (`ECHO_SIDECAR_OLD_KEY`).
 */
export const ECHO_MODE_FACTS = [
  "echo-drop:sidecar+timeout-stop",
  "echo-drop:sidecar+stop",
] as const;
export type EchoModeFact = (typeof ECHO_MODE_FACTS)[number];

/**
 * PR-865: the no-stop set's key in records written before it. Leg EM no longer measures it. A record that has only this
 * key keeps its behaviour: the echoes go, the request carries no `stopAfterTimeout`, and a cut is sent again with echoes.
 */
export const ECHO_SIDECAR_OLD_KEY = "echo-drop:sidecar";

/** PR-680: the key of a request's set; `undefined` for a set that has none (`{}` and `{stop}`: never lifted by a key). */
export function echoModeKeyFor(set: {
  readonly sidecar: boolean;
  readonly stop: boolean;
}): EchoModeFact | undefined {
  if (set.sidecar && set.stop) return "echo-drop:sidecar+stop";
  if (set.sidecar) return "echo-drop:sidecar+timeout-stop";
  return undefined;
}

/**
 * PR-679 (R1327 step 2), condition 1: why this build's own record does NOT let a session drop the group echoes,
 * or `undefined` when it does. All four must hold: leg C's `entry-no-cross-selector-cache`, leg SC's
 * `entry-no-cross-sidecar-static`, the policy sha leg SC read it under, and leg ED's own pass. A candidate's
 * bare record has none of them.
 */
export function echoDropOffReason(
  gated:
    | Pick<GatedBuild, "batchFacts" | "sidecarFacts" | "sidecarPolicySha" | "echoDropFacts">
    | undefined,
): string | undefined {
  const sel = gated?.batchFacts?.["entry-no-cross-selector-cache"];
  if (sel !== "matches")
    return `the build's record reads entry-no-cross-selector-cache ${sel ?? "absent"}, not matches`;
  const sc = gated?.sidecarFacts?.["entry-no-cross-sidecar-static"];
  if (sc !== "matches")
    return `the build's record reads entry-no-cross-sidecar-static ${sc ?? "absent"}, not matches`;
  if (gated?.sidecarPolicySha === undefined || !/^[0-9a-f]{40}$/.test(gated.sidecarPolicySha))
    return "the build's record has no sidecarPolicySha";
  const ed = gated.echoDropFacts?.[ECHO_DROP_FACT];
  if (ed !== "matches")
    return `the build's record reads ${ECHO_DROP_FACT} ${ed ?? "absent"}, not matches`;
  return undefined;
}

/** R782: does this exact build's pin record #5798 as fixed (version line AND sha256)? */
export function serveRowFieldsFor(version: string, binarySha256: string): boolean {
  return findV3Pin(version, binarySha256)?.serveRowFields !== undefined;
}

/**
 * R779: the receipt line `status()` prints once per session, for the decision it made (`retired`,
 * from `sleepRuleRetiredFor`), with the reason. The word comes from `retired` itself, so the line
 * cannot disagree with the behaviour; only the reason is looked up here.
 */
export function sleepRuleLine(
  retired: boolean,
  contract: V3ContractResult | undefined,
  version: string,
  binarySha256: string,
): string {
  const pin = findV3Pin(version, binarySha256);
  const pinned = pin?.legC["sleep-is-noop"]?.verdict;
  const probed = contract?.facts.find((f) => f.fact === "sleep-is-noop")?.verdict;
  let why: string;
  if (pin === undefined) why = "no pin names this build";
  else if (pinned !== "gone") why = `pin ${pin.id} reads sleep-is-noop ${pinned ?? "unrecorded"}`;
  else if (probed !== "gone")
    why = `pin ${pin.id} reads sleep-is-noop gone, but this session's probe read it ${probed ?? "unmeasured"}`;
  else why = `pin ${pin.id} and this session's probe read sleep-is-noop gone`;
  return `[lethal] al-runner-v3 §6 Sleep rule ${retired ? "retired" : "applies"} (${why}) (R768, R779)`;
}

/**
 * Does a leg-C reading equal the pin's entry for its fact? The gate (`classifyLegC`) and the
 * session's mute (`pinnedDefectCoverage`) both use this one function, so they cannot drift: the fact
 * is an own property of the pin, the verdict equals the pinned one, and the measured text matches
 * the pinned pattern (and its extra check, if any).
 */
export function pinnedFactMatches(
  pin: V3BuildPin["legC"],
  f: { readonly fact: string; readonly verdict: string; readonly measured?: string },
): boolean {
  if (!Object.hasOwn(pin, f.fact)) return false;
  const p = pin[f.fact];
  return (
    p !== undefined &&
    f.verdict === p.verdict &&
    f.measured !== undefined &&
    p.measured.test(f.measured) &&
    (p.extra === undefined || p.extra(f.measured))
  );
}

/**
 * R719: which of a session's `gone` / `refused` defect facts the running build's pin already covers.
 * A fact is covered only when the pin matches the binary (`findV3Pin`: version line AND sha256), the
 * pin names that fact with that outcome AND that measured text (`pinnedFactMatches`). `undefined` when nothing is
 * covered. `line` is the one summary a pinned session prints instead of the warnings.
 */
export function pinnedDefectCoverage(
  r: V3ContractResult,
  version: string,
  binarySha256: string,
): { readonly muted: ReadonlySet<string>; readonly line: string } | undefined {
  const pin = findV3Pin(version, binarySha256);
  if (pin === undefined) return undefined;
  const muted = new Set<string>();
  const issues = new Set<string>();
  for (const f of r.facts) {
    if (f.kind !== "defect" || (f.verdict !== "gone" && f.verdict !== "refused")) continue;
    if (!pinnedFactMatches(pin.legC, f)) continue;
    muted.add(v3MuteKey(f));
    const n = pin.legC[f.fact]?.issue?.split("/").at(-1);
    if (n !== undefined) issues.add(`#${n}`);
  }
  if (muted.size === 0) return undefined;
  return {
    muted,
    line: `[lethal] al-runner-v3 pin ${pin.id} covers ${muted.size} facts (${[...[...issues].sort(), "R586c"].join(", ")})`,
  };
}

/** The shape `applyTPin` reads and returns (the gate's normalized mutant, structurally). */
interface TRow {
  readonly key: string;
  readonly verdict: string;
  readonly killingTest: string | null;
  readonly errorClass: string | null;
}

/**
 * Leg T's pinned expectation: the committed baseline's rows with exactly the pinned keys overridden.
 * `undefined` when a pinned key is absent, repeated, or its baseline row is not the pin's `from`
 * (default survived/null/null, S4).
 */
export function applyTPin<T extends TRow>(
  own: readonly T[],
  pin: V3BuildPin["legT"],
): T[] | undefined {
  const pinned = new Map(pin.rows.map((r) => [r.key, r]));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of own) {
    const p = pinned.get(r.key);
    if (p === undefined) {
      out.push(r);
      continue;
    }
    if (seen.has(r.key)) return undefined;
    seen.add(r.key);
    const from = p.from ?? { verdict: "survived", errorClass: null, killingTest: null };
    if (
      r.verdict !== from.verdict ||
      r.killingTest !== from.killingTest ||
      r.errorClass !== from.errorClass
    )
      return undefined;
    out.push({
      ...r,
      verdict: p.verdict,
      errorClass: p.errorClass,
      killingTest: p.killingTest,
      // edge-8078bcf49: a row pinned out of no-coverage must not keep the flag the normalizer derives
      // from the verdict (mutant-equality.ts), or the pinned compare differs on it alone.
      ...("coverageFiltered" in r ? { coverageFiltered: p.verdict === "no-coverage" } : {}),
    });
  }
  return seen.size === pinned.size ? out : undefined;
}

/**
 * R810: the inverse of `applyTPin`. A pinned run's rows go back to the pin's `from` rows (default
 * survived/null/null), with `coverageFiltered` following the restored verdict. `undefined` when a
 * pinned key is absent, repeated, or does not read the pin's verdict, errorClass and killingTest.
 */
export function undoTPin<T extends TRow>(
  rows: readonly T[],
  pin: V3BuildPin["legT"],
): T[] | undefined {
  const pinned = new Map(pin.rows.map((r) => [r.key, r]));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of rows) {
    const p = pinned.get(r.key);
    if (p === undefined) {
      out.push(r);
      continue;
    }
    if (seen.has(r.key)) return undefined;
    seen.add(r.key);
    if (r.verdict !== p.verdict || r.killingTest !== p.killingTest || r.errorClass !== p.errorClass)
      return undefined;
    const from = p.from ?? { verdict: "survived", errorClass: null, killingTest: null };
    out.push({
      ...r,
      verdict: from.verdict,
      errorClass: from.errorClass,
      killingTest: from.killingTest,
      ...("coverageFiltered" in r ? { coverageFiltered: from.verdict === "no-coverage" } : {}),
    });
  }
  return seen.size === pinned.size ? out : undefined;
}
