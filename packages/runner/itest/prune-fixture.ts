/**
 * PR-671 step 5: `itest:bcdev-prune`'s fixture (`fixtures/sandbox-prune` + `-tests`) and its hand table.
 *
 * The table is the pre-commitment's §5 (docs/superpowers/specs/2026-12-06-pr671-step5-bcdev-prune-precommit.md,
 * master aa1bcd0a3 plus its §6 amendments), copied row for row by a script that parsed the committed doc. It was
 * written BEFORE any run of any leg; it is never edited toward a live run without a new pre-commitment.
 *
 * Kept out of the itest so its predicates (the test-app pin, criterion 2's population and killer join, the layout,
 * criterion 5's audit checks) are unit-tested (tests/pr671-prune-fixture.test.ts) without a server, on rows keyed by
 * the orchestrator's own `pruneTestKey`.
 */
import { join } from "node:path";
import { pruneTestKey } from "../src/bc-reach-prune";

const FIXTURES = join(import.meta.dir, "..", "..", "..", "fixtures");
export const PRUNE_PROJECT_DIR = join(FIXTURES, "sandbox-prune");
export const PRUNE_TEST_DIR = join(FIXTURES, "sandbox-prune-tests");
/** Inside the target's id range 75100-75149: the default 79199 would be refused by alc (AL0297). */
export const PRUNE_SELECTOR_IDS = { selectorId: 75149, controlId: 75148, tableId: 75147 };
/** The fixture's one test codeunit: a bare `killingTest` qualifies to `pruneKey(<name>)` (no other codeunit to confuse). */
export const PRUNE_TEST_CODEUNIT = 75150;

/** What an `on` leg does with a mutant (§5's last three columns). */
export type PruneLegTag =
  | "plan" // its file does not act: no prune decision
  | "full" // its file acts, but the decision prunes nothing
  | "stopped" // a pruned survivor: the walk stopped
  | "stopped+batch-end" // stopped, then the batch-end audit ran its full S (evidence only)
  | "walk-audit" // hash-picked: the walk ran its full S as an audit, not stopped
  | "killed-in-cr"; // a decided SUFFIX-C, killed in the kept calls before the stop

export interface PruneRow {
  readonly code: string;
  /** `file|startLine|operator|startIndex|endIndex`, as the orchestrator builds `pruneSiteKey`. */
  readonly siteKey: string;
  readonly verdict: "killed" | "survived";
  readonly killer: string | null;
  readonly killPosition: number | null;
  readonly decision: "E0" | "SUFFIX-C" | "none" | "ineligible";
  readonly on: PruneLegTag;
  readonly onAudit: PruneLegTag;
  readonly onMin: PruneLegTag;
}

type Raw = readonly [
  string,
  string,
  PruneRow["verdict"],
  string | null,
  number | null,
  PruneRow["decision"],
  PruneLegTag,
  PruneLegTag,
  PruneLegTag,
];

const RAW: readonly Raw[] = [
  [
    "M0001",
    "src/PruneCarry.al|11|lethal.empty-block|319|352",
    "survived",
    null,
    null,
    "none",
    "plan",
    "plan",
    "plan",
  ],
  [
    "M0002",
    "src/PruneCarry.al|12|lethal.remove-assignment|333|343",
    "survived",
    null,
    null,
    "none",
    "plan",
    "plan",
    "plan",
  ],
  [
    "M0003",
    "src/PruneCarry.al|16|lethal.empty-block|389|423",
    "survived",
    null,
    null,
    "none",
    "plan",
    "plan",
    "plan",
  ],
  [
    "M0004",
    "src/PruneCarry.al|17|lethal.return-value|403|414",
    "survived",
    null,
    null,
    "none",
    "plan",
    "plan",
    "plan",
  ],
  [
    "M0005",
    "src/PruneLogic.al|9|lethal.empty-block|363|691",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0006",
    "src/PruneLogic.al|10|lethal.negate-conditional|380|388",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0007",
    "src/PruneLogic.al|10|lethal.shift-integer|387|388",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0008",
    "src/PruneLogic.al|10|lethal.empty-block|394|569",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0009",
    "src/PruneLogic.al|11|lethal.remove-assignment|412|432",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0010",
    "src/PruneLogic.al|11|lethal.delete-additive-right|422|432",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0011",
    "src/PruneLogic.al|11|lethal.swap-additive|422|432",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0012",
    "src/PruneLogic.al|12|lethal.condition-true|449|457",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0013",
    "src/PruneLogic.al|12|lethal.negate-conditional|449|457",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0014",
    "src/PruneLogic.al|12|lethal.shift-integer|456|457",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0015",
    "src/PruneLogic.al|12|lethal.empty-block|463|522",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped+batch-end",
  ],
  [
    "M0016",
    "src/PruneLogic.al|13|lethal.remove-assignment|485|505",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0017",
    "src/PruneLogic.al|13|lethal.delete-additive-right|495|505",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0018",
    "src/PruneLogic.al|13|lethal.swap-additive|495|505",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0019",
    "src/PruneLogic.al|15|lethal.remove-assignment|536|556",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0020",
    "src/PruneLogic.al|16|lethal.empty-block|575|660",
    "survived",
    null,
    null,
    "E0",
    "walk-audit",
    "walk-audit",
    "stopped",
  ],
  [
    "M0021",
    "src/PruneLogic.al|17|lethal.remove-assignment|593|613",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0022",
    "src/PruneLogic.al|17|lethal.delete-additive-right|603|613",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0023",
    "src/PruneLogic.al|17|lethal.swap-additive|603|613",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0024",
    "src/PruneLogic.al|18|lethal.remove-assignment|627|647",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0025",
    "src/PruneLogic.al|20|lethal.return-value|670|682",
    "killed",
    "T01ScoreMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0026",
    "src/PruneLogic.al|26|lethal.empty-block|784|1027",
    "killed",
    "T02BigMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0027",
    "src/PruneLogic.al|27|lethal.negate-conditional|801|809",
    "killed",
    "T02BigMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0028",
    "src/PruneLogic.al|27|lethal.shift-integer|808|809",
    "killed",
    "T02BigMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0029",
    "src/PruneLogic.al|27|lethal.empty-block|815|946",
    "killed",
    "T02BigMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0030",
    "src/PruneLogic.al|28|lethal.remove-assignment|833|848",
    "killed",
    "T02BigMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0031",
    "src/PruneLogic.al|28|lethal.conditional-boundary|842|848",
    "killed",
    "T02BigMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0032",
    "src/PruneLogic.al|29|lethal.condition-true|865|873",
    "killed",
    "T02BigMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0033",
    "src/PruneLogic.al|29|lethal.negate-conditional|865|873",
    "killed",
    "T02BigMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0034",
    "src/PruneLogic.al|29|lethal.shift-integer|872|873",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0035",
    "src/PruneLogic.al|29|lethal.empty-block|879|933",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0036",
    "src/PruneLogic.al|30|lethal.remove-assignment|901|916",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0037",
    "src/PruneLogic.al|30|lethal.conditional-boundary|910|916",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0038",
    "src/PruneLogic.al|32|lethal.empty-block|952|997",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0039",
    "src/PruneLogic.al|33|lethal.remove-assignment|970|984",
    "survived",
    null,
    null,
    "E0",
    "walk-audit",
    "walk-audit",
    "stopped",
  ],
  [
    "M0040",
    "src/PruneLogic.al|33|lethal.conditional-boundary|979|984",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0041",
    "src/PruneLogic.al|35|lethal.return-value|1007|1018",
    "killed",
    "T02BigMode1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0042",
    "src/PruneLogic.al|41|lethal.empty-block|1122|1578",
    "killed",
    "T03TallyKind1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0043",
    "src/PruneLogic.al|44|lethal.empty-block|1180|1395",
    "killed",
    "T03TallyKind1",
    1,
    "ineligible",
    "full",
    "full",
    "full",
  ],
  [
    "M0044",
    "src/PruneLogic.al|45|lethal.remove-assignment|1206|1224",
    "killed",
    "T03TallyKind1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0045",
    "src/PruneLogic.al|45|lethal.delete-additive-left|1215|1224",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0046",
    "src/PruneLogic.al|45|lethal.delete-additive-right|1215|1224",
    "killed",
    "T03TallyKind1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0047",
    "src/PruneLogic.al|45|lethal.swap-additive|1215|1224",
    "killed",
    "T03TallyKind1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0048",
    "src/PruneLogic.al|46|lethal.condition-true|1249|1254",
    "killed",
    "T03TallyKind1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0049",
    "src/PruneLogic.al|46|lethal.conditional-boundary|1249|1254",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0050",
    "src/PruneLogic.al|46|lethal.empty-block|1260|1334",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0051",
    "src/PruneLogic.al|47|lethal.remove-assignment|1290|1309",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0052",
    "src/PruneLogic.al|47|lethal.delete-additive-right|1299|1309",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0053",
    "src/PruneLogic.al|47|lethal.swap-additive|1299|1309",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0054",
    "src/PruneLogic.al|49|lethal.remove-assignment|1356|1374",
    "killed",
    "T03TallyKind1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0055",
    "src/PruneLogic.al|52|lethal.empty-block|1428|1535",
    "survived",
    null,
    null,
    "ineligible",
    "full",
    "full",
    "full",
  ],
  [
    "M0056",
    "src/PruneLogic.al|53|lethal.remove-assignment|1454|1472",
    "survived",
    null,
    null,
    "E0",
    "walk-audit",
    "walk-audit",
    "stopped",
  ],
  [
    "M0057",
    "src/PruneLogic.al|53|lethal.delete-additive-right|1463|1472",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0058",
    "src/PruneLogic.al|53|lethal.swap-additive|1463|1472",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0059",
    "src/PruneLogic.al|54|lethal.remove-assignment|1494|1514",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0060",
    "src/PruneLogic.al|54|lethal.delete-additive-right|1503|1514",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0061",
    "src/PruneLogic.al|54|lethal.swap-additive|1503|1514",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0062",
    "src/PruneLogic.al|57|lethal.return-value|1558|1569",
    "killed",
    "T03TallyKind1",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0063",
    "src/PruneLogic.al|63|lethal.empty-block|1659|1828",
    "killed",
    "T04ClampPositive",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0064",
    "src/PruneLogic.al|64|lethal.condition-true|1676|1681",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0065",
    "src/PruneLogic.al|64|lethal.conditional-boundary|1676|1681",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0066",
    "src/PruneLogic.al|64|lethal.empty-block|1687|1797",
    "killed",
    "T04ClampPositive",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0067",
    "src/PruneLogic.al|65|lethal.remove-assignment|1705|1716",
    "killed",
    "T04ClampPositive",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0068",
    "src/PruneLogic.al|66|lethal.remove-assignment|1730|1750",
    "killed",
    "T04ClampPositive",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0069",
    "src/PruneLogic.al|66|lethal.delete-additive-right|1740|1750",
    "killed",
    "T04ClampPositive",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0070",
    "src/PruneLogic.al|66|lethal.swap-additive|1740|1750",
    "killed",
    "T04ClampPositive",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0071",
    "src/PruneLogic.al|67|lethal.remove-assignment|1764|1784",
    "killed",
    "T04ClampPositive",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0072",
    "src/PruneLogic.al|69|lethal.return-value|1807|1819",
    "killed",
    "T04ClampPositive",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0073",
    "src/PruneLogic.al|76|lethal.empty-block|1947|2097",
    "killed",
    "T06LateArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0074",
    "src/PruneLogic.al|77|lethal.condition-true|1964|1979",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0075",
    "src/PruneLogic.al|77|lethal.negate-guard|1964|1979",
    "killed",
    "T06LateArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0076",
    "src/PruneLogic.al|77|lethal.empty-block|1985|2066",
    "killed",
    "T06LateArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0077",
    "src/PruneLogic.al|78|lethal.remove-assignment|2003|2019",
    "killed",
    "T06LateArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0078",
    "src/PruneLogic.al|78|lethal.delete-additive-right|2013|2019",
    "killed",
    "T06LateArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0079",
    "src/PruneLogic.al|78|lethal.swap-additive|2013|2019",
    "killed",
    "T06LateArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0080",
    "src/PruneLogic.al|79|lethal.remove-assignment|2033|2053",
    "killed",
    "T06LateArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0081",
    "src/PruneLogic.al|81|lethal.return-value|2076|2088",
    "killed",
    "T06LateArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0082",
    "src/PruneLogic.al|88|lethal.empty-block|2219|2368",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0083",
    "src/PruneLogic.al|89|lethal.condition-true|2236|2251",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0084",
    "src/PruneLogic.al|89|lethal.negate-guard|2236|2251",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0085",
    "src/PruneLogic.al|89|lethal.empty-block|2257|2337",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0086",
    "src/PruneLogic.al|90|lethal.remove-assignment|2275|2290",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0087",
    "src/PruneLogic.al|90|lethal.delete-additive-right|2285|2290",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0088",
    "src/PruneLogic.al|90|lethal.swap-additive|2285|2290",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0089",
    "src/PruneLogic.al|91|lethal.remove-assignment|2304|2324",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0090",
    "src/PruneLogic.al|91|lethal.delete-additive-left|2314|2324",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0091",
    "src/PruneLogic.al|91|lethal.delete-additive-right|2314|2324",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0092",
    "src/PruneLogic.al|91|lethal.swap-additive|2314|2324",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0093",
    "src/PruneLogic.al|93|lethal.return-value|2347|2359",
    "killed",
    "T07LateMixArmed",
    1,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0094",
    "src/PruneStamp.al|11|lethal.empty-block|414|611",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0095",
    "src/PruneStamp.al|12|lethal.condition-true|431|439",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0096",
    "src/PruneStamp.al|12|lethal.negate-conditional|431|439",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0097",
    "src/PruneStamp.al|12|lethal.shift-integer|438|439",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0098",
    "src/PruneStamp.al|12|lethal.empty-block|445|532",
    "survived",
    null,
    null,
    "SUFFIX-C",
    "stopped+batch-end",
    "stopped",
    "stopped+batch-end",
  ],
  [
    "M0099",
    "src/PruneStamp.al|13|lethal.remove-assignment|463|469",
    "killed",
    "P2Read",
    2,
    "SUFFIX-C",
    "killed-in-cr",
    "killed-in-cr",
    "killed-in-cr",
  ],
  [
    "M0100",
    "src/PruneStamp.al|13|lethal.shift-integer|468|469",
    "killed",
    "P2Read",
    2,
    "SUFFIX-C",
    "killed-in-cr",
    "killed-in-cr",
    "killed-in-cr",
  ],
  [
    "M0101",
    "src/PruneStamp.al|14|lethal.remove-assignment|483|493",
    "killed",
    "P2Read",
    2,
    "SUFFIX-C",
    "killed-in-cr",
    "killed-in-cr",
    "killed-in-cr",
  ],
  [
    "M0102",
    "src/PruneStamp.al|14|lethal.delete-additive-right|488|493",
    "killed",
    "P2Read",
    2,
    "SUFFIX-C",
    "killed-in-cr",
    "killed-in-cr",
    "killed-in-cr",
  ],
  [
    "M0103",
    "src/PruneStamp.al|14|lethal.swap-additive|488|493",
    "killed",
    "P2Read",
    2,
    "SUFFIX-C",
    "killed-in-cr",
    "killed-in-cr",
    "killed-in-cr",
  ],
  [
    "M0104",
    "src/PruneStamp.al|15|lethal.void-method-call|507|519",
    "survived",
    null,
    null,
    "SUFFIX-C",
    "stopped",
    "walk-audit",
    "stopped",
  ],
  [
    "M0105",
    "src/PruneStamp.al|15|lethal.blank-argument|517|518",
    "survived",
    null,
    null,
    "SUFFIX-C",
    "stopped",
    "walk-audit",
    "stopped",
  ],
  [
    "M0106",
    "src/PruneStamp.al|17|lethal.condition-true|545|553",
    "killed",
    "P2Read",
    2,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0107",
    "src/PruneStamp.al|17|lethal.negate-conditional|545|553",
    "killed",
    "P2Read",
    2,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0108",
    "src/PruneStamp.al|17|lethal.shift-integer|552|553",
    "survived",
    null,
    null,
    "none",
    "full",
    "full",
    "full",
  ],
  [
    "M0109",
    "src/PruneStamp.al|17|lethal.empty-block|559|602",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0110",
    "src/PruneStamp.al|18|lethal.void-method-call|577|589",
    "survived",
    null,
    null,
    "E0",
    "stopped",
    "stopped",
    "stopped",
  ],
  [
    "M0111",
    "src/PruneState.al|9|lethal.empty-block|116|152",
    "killed",
    "T05ArmState",
    1,
    "none",
    "plan",
    "plan",
    "plan",
  ],
  [
    "M0112",
    "src/PruneState.al|10|lethal.remove-assignment|130|143",
    "killed",
    "T05ArmState",
    1,
    "none",
    "plan",
    "plan",
    "plan",
  ],
  [
    "M0113",
    "src/PruneState.al|10|lethal.flip-boolean-literal|139|143",
    "killed",
    "T05ArmState",
    1,
    "none",
    "plan",
    "plan",
    "plan",
  ],
  [
    "M0114",
    "src/PruneState.al|14|lethal.empty-block|192|226",
    "killed",
    "T05ArmState",
    1,
    "none",
    "plan",
    "plan",
    "plan",
  ],
  [
    "M0115",
    "src/PruneState.al|15|lethal.return-value|206|217",
    "killed",
    "T05ArmState",
    1,
    "none",
    "plan",
    "plan",
    "plan",
  ],
];

export const PRUNE_TABLE: readonly PruneRow[] = RAW.map(
  ([code, siteKey, verdict, killer, killPosition, decision, on, onAudit, onMin]) => ({
    code,
    siteKey,
    verdict,
    killer,
    killPosition,
    decision,
    on,
    onAudit,
    onMin,
  }),
);

/** The report's full site key for a mutant, in the orchestrator's `pruneSiteKey` form. */
export function siteKeyOf(m: {
  readonly file: string;
  readonly line: number;
  readonly operatorName: string;
  readonly startIndex?: number;
  readonly endIndex?: number;
}): string {
  if (m.startIndex === undefined || m.endIndex === undefined)
    throw new Error(
      `${m.file}:${m.line} ${m.operatorName}: a mutant without offsets has no site key`,
    );
  return `${m.file.replaceAll("\\", "/")}|${m.line}|${m.operatorName}|${m.startIndex}|${m.endIndex}`;
}

/**
 * The gate's lease, as the CLI wires it (`leaseSessionFor`): the generation and the database id come from the SAME
 * harness read. Reuse (PR-653) keys on the database id, so a lease without the reader leaves SEED seeding nothing
 * (bc1, 2026-12-06: `replay-reuse-off`, "the database id is not known").
 */
export function pruneLease<C>(
  client: C,
  verifier: {
    verify(): Promise<{ readonly serverGeneration: string; readonly databaseId: string }>;
  },
) {
  let last: { readonly serverGeneration: string; readonly databaseId: string } | undefined;
  return {
    client,
    serverGeneration: async () => {
      last = await verifier.verify();
      return last.serverGeneration;
    },
    databaseId: async () => (last ?? (await verifier.verify())).databaseId,
  };
}

export class PruneTestAppRefusedError extends Error {}

/**
 * Condition 1 (orchestrator, 2026-12-06): the gate measures only the hand-built tests app its page records. R56's
 * `StaleTestAppError` refuses only a tests app MISSING a test; a changed body of an existing test would slip through
 * and the gate would measure it. So the run's proven test-app identity (`appContentIdentity` of the published package,
 * stable across a recompile of unchanged source) must equal the pinned one, or the gate refuses by name.
 */
export function assertPruneTestApp(
  run: { readonly testAppHash: string | null; readonly testAppProven: boolean } | null,
  pinned: string,
  leg: string,
): void {
  if (run === null) throw new PruneTestAppRefusedError(`${leg}: the run has no row in its store`);
  if (!run.testAppProven || run.testAppHash === null)
    throw new PruneTestAppRefusedError(
      `${leg}: the run did not prove which tests app it measured (testAppProven ${run.testAppProven}); the gate measures only the pinned build ${pinned}`,
    );
  // A closed-world run records the identity with the guard's CONFIRMED tag (`guardedTestAppHash`): a fact about the
  // app's dependents, not its content. A pending or revoked tag is not a confirmed identity and is refused.
  const confirmed = [
    pinned,
    `${pinned}|closed-world:public`,
    `${pinned}|closed-world:public+internal`,
  ];
  if (!confirmed.includes(run.testAppHash))
    throw new PruneTestAppRefusedError(
      `${leg}: the published tests app is ${run.testAppHash}, not the pinned hand build ${pinned} (docs/gates/bcdev-prune.md). Publish the recorded build, or pre-commit a new one`,
    );
}

/**
 * A test of the fixture in the prune's own key form (`pruneTestKey`: `75150.P1Stamp`), the form of every test in a
 * prune row (`tests`, `droppedC`, `acting.prunedTests`) and a batch-end audit's `tests`. Built by the real function,
 * so the gate's joins cannot drift from the orchestrator's spelling (review B1).
 */
export const pruneKey = (method: string): string =>
  pruneTestKey({ codeunitId: PRUNE_TEST_CODEUNIT, codeunitName: "Prune Tests", method });

/** One `bc_prune_shadow` row as the gate reads it (the payload is the orchestrator's prune row, JSON). */
export interface ShadowRowRead {
  readonly mutantId: string;
  readonly siteKey: string;
  readonly payload: unknown;
}

/**
 * The per-mutant rows only (review B2): a run also writes its `(run)` marker and, in `on`, one `(reuse-audit)|<key>`
 * row per audited reuse key, all with an empty `mutantId`; the orchestrator's own seeding filter drops them the same way.
 */
export function mutantPruneRows(rows: readonly ShadowRowRead[]): ShadowRowRead[] {
  return rows.filter((r) => r.mutantId !== "");
}

/**
 * Every leg's layout (pre-commitment amendment 5, spec §6): exactly one prune row per table mutant, by site key; no row
 * names an order-dependent test (`od` empty); and SC's pair shares M0099's first planned call while P4 is in a later
 * one. Returns the problems, empty when it holds.
 */
export function layoutProblems(rows: readonly ShadowRowRead[]): string[] {
  const out: string[] = [];
  const mine = mutantPruneRows(rows);
  const keys = mine.map((r) => r.siteKey).sort();
  const want = PRUNE_TABLE.map((r) => r.siteKey).sort();
  if (JSON.stringify(keys) !== JSON.stringify(want))
    out.push(`prune rows: ${keys.length} by site key, not the table's ${want.length}`);
  for (const r of mine) {
    const od = (r.payload as { od?: unknown } | null)?.od;
    if (Array.isArray(od) && od.length > 0) out.push(`${r.siteKey}: od ${JSON.stringify(od)}`);
  }
  const sc = mine.find((r) => r.siteKey === PRUNE_TABLE.find((x) => x.code === "M0099")?.siteKey);
  const p = (sc?.payload ?? {}) as { tests?: unknown; calls?: unknown };
  const tests = Array.isArray(p.tests) ? p.tests : [];
  const calls = Array.isArray(p.calls) ? (p.calls as unknown[]) : [];
  const callOf = (m: string) =>
    calls.findIndex((c) => Array.isArray(c) && c.some((i) => tests[i as number] === pruneKey(m)));
  if (!(callOf("P1Stamp") === 0 && callOf("P2Read") === 0 && callOf("P4Fill") > 0))
    out.push(`M0099's plan is not [P1, P2, ...], [... P4]: ${JSON.stringify(p)}`);
  return out;
}

/**
 * Criterion 2's second half: no REF killer is among an `on` row's `prunedTests`. Returns the problems and how many
 * (pruned walk, REF killer) pairs were compared, so a 0 is printed and never read as a result (review M2): every
 * stopped mutant is a REF survivor here, so the pairs are expected to be 0 and the population is
 * `suffixCKillPopulation`'s.
 */
/**
 * An `on` row's dropped tests. `pruneRowOf` spreads the acting fields at the payload's top level (bc1, 2026-12-06: the
 * gate read `payload.acting.prunedTests`, found none on every row, and criterion 2 failed as "checked nothing").
 */
export function prunedTestsOf(payload: unknown): readonly string[] {
  const t = (payload as { prunedTests?: unknown } | null)?.prunedTests;
  return Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : [];
}

export function prunedKillers(
  onRows: readonly ShadowRowRead[],
  refKiller: ReadonlyMap<string, string>,
): { readonly problems: string[]; readonly pruned: number; readonly pairs: number } {
  const problems: string[] = [];
  let pruned = 0;
  let pairs = 0;
  for (const r of mutantPruneRows(onRows)) {
    const raw = (r.payload as { prunedTests?: unknown } | null)?.prunedTests;
    const tests: readonly unknown[] = Array.isArray(raw) ? raw : [];
    if (tests.length === 0) continue;
    pruned += tests.length;
    const foreign = tests.filter((t) => typeof t !== "string" || !t.startsWith(pruneKey("")));
    if (foreign.length > 0)
      problems.push(`${r.siteKey}: pruned tests outside the codeunit ${JSON.stringify(foreign)}`);
    const killer = refKiller.get(r.siteKey);
    if (killer === undefined) continue;
    pairs++;
    if (tests.includes(pruneKey(killer)))
      problems.push(`${r.siteKey}: its REF killer ${killer} was pruned`);
  }
  return { problems, pruned, pairs };
}

/**
 * Criterion 5's tripwire: the `test_results` methods written under a batch-end-audited mutant's code must not include
 * any of its dropped tests (the audit is evidence only). `ran` holds bare method names, as `test_results.method` does.
 */
export function leakedDropped(dropped: readonly string[], ran: readonly string[]): string[] {
  return dropped.filter((t) => ran.some((m) => pruneKey(m) === t));
}

/** Each batch-end audit's full S, as the hand table orders it (§5): every test must pass under the mutant. */
export const BATCH_END_S: Readonly<Record<string, readonly string[]>> = {
  M0015: ["T01ScoreMode1"],
  M0098: ["P1Stamp", "P2Read", "P3Fill", "P4Fill"],
};

/** A batch-end audit row's tests must be its mutant's full S, every one a pass (review MINOR 2: "match" on nothing). */
export function batchEndProblems(code: string, tests: unknown): string[] {
  const want = BATCH_END_S[code];
  if (want === undefined) return [`${code}: no expected S for a batch-end audit`];
  const got = Array.isArray(tests) ? (tests as { test?: unknown; outcome?: unknown }[]) : [];
  const ran = got.map((t) => String(t.test)).sort();
  const out: string[] = [];
  if (JSON.stringify(ran) !== JSON.stringify(want.map(pruneKey).sort()))
    out.push(`${code}: the audit ran ${JSON.stringify(ran)}, not its full S`);
  const notPass = got
    .filter((t) => t.outcome !== "pass")
    .map((t) => `${String(t.test)}=${String(t.outcome)}`);
  if (notPass.length > 0) out.push(`${code}: audit tests not passing: ${notPass.join(", ")}`);
  return out;
}

/** Rule 2's reason, word for word (bc-prune-qualification.ts): the only `act: false` criterion 6 accepts. */
export const NEVER_ACTED_WHY = "no E0 or SUFFIX-C row: never acted on";

/**
 * Criterion 2's population (review MINOR 2): REF kills whose ON row decided SUFFIX-C with a non-empty dropped tail.
 * Read from the row's `decisionC` and `droppedC`, NEVER from `acting.prunedTests`: a walk that ends at its kill in the
 * kept calls never reaches the stop, so its `prunedTests` is empty, and a population built from it would be empty and
 * the check would pass on nothing (the empty-vs-empty trap).
 */
export function suffixCKillPopulation(
  onRows: readonly ShadowRowRead[],
  refKilled: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const r of onRows) {
    const p = r.payload as { decisionC?: unknown; droppedC?: unknown } | null;
    if (p === null || typeof p !== "object") continue;
    const dropped = Array.isArray(p.droppedC) ? p.droppedC : [];
    if (p.decisionC === "SUFFIX" && dropped.length > 0 && refKilled.has(r.siteKey))
      out.push(r.siteKey);
  }
  return out.sort();
}
