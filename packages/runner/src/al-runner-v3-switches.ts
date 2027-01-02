/**
 * Every `LETHAL_V3_*` environment switch, in ONE list. A switch that can let a mutant survive which a run without it would
 * kill (or the other way round) has a `tag`: `lendingRunnerBuild` writes it into the lending key when the switch is not at its
 * default, so no resume or reused baseline crosses it. Every other switch has the reason why it cannot.
 * `al-runner-v3-switches.test.ts` reads the source and fails on a switch that is not here.
 *
 * A survivor's row is lent only when it faced every test that covers it now (`facedEveryCoveringTest`), so a switch that only
 * changes the covering tests needs no tag.
 */
export const V3_SWITCHES = {
  LETHAL_V3_REACH_PRUNE: {
    tag: "reach-prune",
    why: "leaves test codeunits out, and the row names all of them (R1519)",
  },
  LETHAL_V3_CARRY_WALK: {
    tag: "carry-walk-off",
    why: "the walk can turn a survivor into a kill; without it the survivor stays",
  },
  LETHAL_V3_CARRY_SKIP: {
    tag: "carry-skip-off",
    why: "changes what the walk sends and when it stops",
  },
  LETHAL_V3_KILL_CHECK_ALONE: {
    tag: "kill-check-alone",
    why: "a kill that the whole pair would not confirm can pass its check alone, and one that passes alone must be confirmed twice",
  },
  LETHAL_V3_CHECK_BESIDE_REQUEST: {
    tag: "check-beside-request",
    why: "a weaker check: a file changed before the request and changed back within the check is missed, and a survivor is not sent again (R1619)",
  },
  LETHAL_V3_PREFETCH_STEPS: {
    why: "the rest is left out only after a confirmed kill; a survivor faces every codeunit",
  },
  LETHAL_V3_PREFETCH_STEPS_OUT: { why: "names the file the count is written to" },
  LETHAL_V3_PACK_ENTRIES: {
    why: "puts several units in one request; the same entries run (they do not affect each other: R1520)",
  },
  LETHAL_V3_UNIT_ORDER: { why: "order of whole blocks only (R1520)" },
  LETHAL_V3_EARLY_LAST_BLOCKS: { why: "order of whole blocks only (R1520)" },
  LETHAL_V3_HANG_NEIGHBOURS_FIRST: { why: "order of whole blocks only (R1520, R1620)" },
  LETHAL_V3_LOOKAHEAD: { why: "order of whole blocks only (R1520)" },
  LETHAL_V3_KNOWN_HANGS: { why: "order of whole blocks only (R1520)" },
  LETHAL_V3_TEST_WINDOW_METHODS: { why: "test-only: cuts the windows elsewhere (R1520)" },
  LETHAL_V3_TEST_WINDOW_CAP_S: { why: "retired: refused by name" },
  LETHAL_V3_BASELINE_BATCHING: { why: "how the baseline is made: the covering tests at most" },
  LETHAL_V3_PERTEST_LANES: { why: "how the baseline is made: the covering tests at most" },
  LETHAL_V3_SPECULATE_BASELINE: { why: "how the baseline is made: the covering tests at most" },
  LETHAL_V3_SEQUENTIAL_SAMPLES: { why: "when the baseline's cross-check samples run" },
  LETHAL_V3_SAMPLE_PREFETCH: { why: "when the baseline's cross-check samples run" },
  LETHAL_V3_FRESH_SERVE_SAMPLES: {
    tag: "fresh-serve-samples",
    why: "a weaker check of the baseline: a test that fails only in serve mode can stay failed, and its mutants survive (R1606)",
  },
  LETHAL_V3_FRESH_PROBE: { why: "probes the build again instead of using the stored answer" },
  LETHAL_V3_PIN_FROM: {
    why: "names the pin the update gate judges a build by; the build's sha256 is in the key",
  },
} as const satisfies Readonly<Record<string, { readonly tag?: string; readonly why: string }>>;

type Switches = typeof V3_SWITCHES;
/** The switches with a tag: the ones that can change a verdict. */
export type VerdictSwitch = {
  [K in keyof Switches]: Switches[K] extends { readonly tag: string } ? K : never;
}[keyof Switches];
/** `true`: the switch is NOT at its default. Every verdict switch must be said, so a new one cannot be forgotten at a caller. */
export type VerdictSwitchState = Readonly<Record<VerdictSwitch, boolean>>;

/** Every verdict switch at its default: the key of a run without any. */
export const DEFAULT_VERDICT_SWITCHES: VerdictSwitchState = {
  LETHAL_V3_REACH_PRUNE: false,
  LETHAL_V3_CARRY_WALK: false,
  LETHAL_V3_CARRY_SKIP: false,
  LETHAL_V3_KILL_CHECK_ALONE: false,
  LETHAL_V3_CHECK_BESIDE_REQUEST: false,
  LETHAL_V3_FRESH_SERVE_SAMPLES: false,
};

/** ` <tag>` for each verdict switch that is not at its default, in the list's order; "" when all are. */
export function verdictSwitchTags(state: VerdictSwitchState): string {
  return Object.entries(V3_SWITCHES)
    .flatMap(([name, s]) => ("tag" in s && state[name as VerdictSwitch] ? [` ${s.tag}`] : []))
    .join("");
}
