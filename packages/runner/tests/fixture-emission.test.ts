import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeInstrumentedProject } from "@lethal/schemata";
import { readTargetSource } from "../src/baseline-snapshot";
import {
  SLIM_OPTIONS,
  generateMutationSet,
  identityOrdinalsOf,
  operatorTiers,
} from "../src/orchestrator";
import { removeScratchDir } from "./helpers/scratch";

/**
 * R-297 review r1 (minor): the fixture byte-identity claim was a scratch comparison. RUST-03 S1.5
 * extends it to all five fixtures: every emitted file except `app.json`, by sha256, with a fixed
 * artifact id and per-fixture selector ids (the top three ids of that fixture's own `idRanges`, so
 * the emitted output is what a real run could produce). sandbox-app's hashes are the R-297 Task 0
 * BEFORE capture (base `2ab111a`), unchanged. The other four were captured under WASM at
 * `98876ffa`; the native switch (RUST-03 S3) must leave every value unchanged (pre-commitment Q3).
 *
 * R421: the five `mutant-manifest.json` pins were re-recorded in the one `/` form every platform
 * now writes for a discovered path (they were the Windows `\` form: 5db0c7e3, 0ae3b2f7, 3d4d0238,
 * 3c3f0bde and a6d004e2 for the five fixtures in the order below). No other pin moved, and the
 * R411 shim that rewrote `/` to `\` on other hosts is gone. Each fixture is also emitted from a
 * `\`-keyed snapshot (the shape a Windows read gives) and must give the same hashes.
 *
 * R926: the five `mutant-manifest.json` pins were re-recorded for the new `reachLine` field on
 * statement-grain entries (was 445fe1b9, 5621d39c, e0d56ec6, b1976c9f, 94d3a5fc). Every `.al` pin
 * is unchanged: the instrumented text did not move.
 *
 * R976: re-recorded again for `reachLine` on block-grain (`lethal.empty-block`) entries, their body's
 * first statement (was 6edb3f7e, 93541eea, 46c8966f, 12bcdc9d, 86338b48). Measured over all 16
 * fixtures: only `reachLine` added, only on `empty-block` entries; every `.al` pin unchanged.
 *
 * R984: re-recorded for `equivalenceRisk: compared-value` on comparison `shift-integer` entries (was
 * da2820b4, c147809e, 5bf7610a). Measured over all 16 fixtures: only that key added, only on those
 * entries (15); every `.al` pin unchanged.
 *
 * A deliberate emission change (a new operator finding a site here, say) re-pins these values in
 * the same commit, and says so. R196: sandbox-hang's `HangLogic.Codeunit.al` and manifest were
 * re-pinned because its line-104 `remove-assignment` and `shift-integer` sites are now refused as
 * hang-capable (they were 977eb7bb...ef67 and f7b49d85...86e6). R281: sandbox-data's manifest was
 * re-pinned because `Data Flag Ops.DeleteWithTrigger`'s `Delete(true)` mutant now carries
 * `platformKillMechanism: run-trigger-skipped-delete`, its only change (it was 90fa82e4...17ba).
 * R-457: sandbox-data's manifest re-pinned because seven mutants (M0034, M0045, M0056, M0065,
 * M0186, M0223, M0362) gained `run-trigger-forced`, its only change (it was 65d75386...e4ea).
 * R254: sandbox-data's `DataBandExt.ReportExt.al` (a reportextension) is instrumented, 15 mutants
 * as M0005..M0019, so every file after `DataAssertOps` and the manifest re-pinned (ids +15; the
 * manifest was 245847db...a603).
 * R459: sandbox-data's manifest re-pinned for provenance only: its 13 `flip-boolean-literal`
 * entries carry operatorVersion 1.1.0 (it was eda8a324...7379). No site, tag or id moved.
 * R470: `DataBandExt.ReportExt.al` re-pinned because its selector var is now
 * `MutationSelector79341` (its own object id), declared and called; its only change (it was
 * 758b11c9...74cb). The manifest is unchanged by R470.
 * R474: all five manifests re-pinned because every entry gains `memberHash`, the only change:
 * each manifest with that key removed hashes to its old pin (sandbox-app 24960578...5641,
 * sandbox-data 257d5dde...752e, sandbox-hang cdfb8da1...dd3b, sandbox-harden 71fe65be...94b4,
 * sandbox-coverage-probe da594088...3cc). No `.al` file moved.
 * R477: sandbox-data's and sandbox-harden's manifests re-pinned for provenance only: their
 * `validate-to-assign` entries carry operatorVersion 1.2.0 (at 1.1.0 both hash to their old pins,
 * e01e5bc8...c9c0 and 523f3eec...9e3e). No site, tag or id moved.
 * R276: all five manifests re-pinned because a gap's id now hashes its LINE span and LF-normalised
 * text instead of its byte offsets and raw text (one id across a CRLF and an LF checkout). Only
 * `gapId` values moved: with each id replaced by its first-seen index the old and new manifests are
 * byte-identical for all five (same gap partition). No `.al` file moved; gap ids are not in the AL.
 * Old pins: sandbox-app f763eb7d...8ee3, sandbox-data 12c9b7f0...5a41, sandbox-hang
 * 26cc971e...c469, sandbox-harden d3a1c187...0a7a, sandbox-coverage-probe 7056d12b...172b.
 * R-463: sandbox-data re-recorded for R-463's DataBandExt arm, ruling orchestrator 2026-10-09.
 * DataBandExt gains 4 mutants; ids +4 after DataBandExt, proven in id-shift-proof.txt
 * (/coord/handoff/R-463/): every later file and every later manifest entry is byte-equal after
 * shifting its ids by 4. Old pins: DataBandExt 2b82077f...b7, manifest e746b230...c0.
 * R830: sandbox-hang re-pinned because `OnAdvance()` replaced `Advance()`, so the gate's two hangs
 * stay unseen. Same 38 mutants, same lines. Old pins: HangLogic 2ccc5295...5746, manifest 40400e1a...5ba5.
 * R827 (2026-11-06): every `.al` pin re-pinned because a procedure body's `empty-block` mutant is now
 * one guard around the body (`if MutationSelector.Active(..) then begin .. end else begin BODY end`),
 * not a chain that repeats the body, and a loop mutant inside such a body is rooted at the outermost
 * loop. No manifest moved (all five unchanged), so no id, count or site moved. Old pins, first 8 hex:
 * sandbox-app SandboxLogic 07afac62, SandboxPricing 1e5744a5; sandbox-data DataAssertOps ab73e45d,
 * DataBandExt 025ae45e, DataBlankOps f533a3a7, DataBuilder b9de376e, DataCaseOps 3f030ad6,
 * DataCommitOps 99eb5191, DataCommitTarget 3d800d0e, DataFilterOps b7adf2fd, DataFindOps 0bc7e137,
 * DataFlagOps a7950aef, DataKeyProbe 1bd2c8d3, DataLoader 1df7ee23, DataMain 397e4ce9, DataMainExt
 * 36d5d31c, DataMainListExt f05ff067, DataNoTrigger e01beb62, DataOps 0092f7e5, DataReachOps
 * 86b232cc, DataScopeProbe.Page 63474c13, DataScopeProbe.Table 8537eac8, DataSetOps 2802bdbb,
 * DataShadow 1ac5a1a1, DataShiftOps aeeaa486, DataSwapOps 5967a188, DataTemporalOps a88dce47,
 * DataTriggerProbe afd58b9a, DataValidateOps 22735e25, DataValidator 3723407e, DataValueCard
 * 21636922, DataValueSource 409a0625; sandbox-hang HangLogic 20cbe37f; sandbox-harden HardenEntry
 * fd355c9c, HardenLogic 151acc80; sandbox-coverage-probe CoverageCapabilityProbe 1ad0b031,
 * FrameAndResetProbe 1bcb1b8a, TwoObjects 7f36f6c3.
 * R828 O1 (2026-11-06): 15 `.al` pins re-pinned because a statement with its own mutants copies
 * itself plain and its nested mutants are their own components. No manifest moved. Old pins, first 8
 * hex: sandbox-app SandboxLogic f60c3c53; sandbox-data DataBandExt 42be1415, DataBlankOps 688ee8d2,
 * DataCaseOps 7df95074, DataFindOps 4caf98b9, DataKeyProbe 9da48241, DataMainListExt 325a3213,
 * DataReachOps 9ce8dbe1, DataScopeProbe.Table f5d07daf, DataSetOps bcd9d83f, DataShiftOps 77bfaa33;
 * sandbox-hang HangLogic 91301c66; sandbox-harden HardenLogic 94ff487e; sandbox-coverage-probe
 * CoverageCapabilityProbe 06f39e04, FrameAndResetProbe c0d079d6.
 * R855: new delete-additive/logical mutants and swap-call-arguments 1.1.0. sandbox-app, sandbox-data
 * and sandbox-coverage-probe re-pinned (manifest included). In sandbox-data the project-wide M-codes
 * of later mutants shift (DataBlankOps M0024 -> M0025), so files with no new mutant moved too.
 * PR-576 (R1255): re-pinned because the selector is a local of each guarded routine: the object-level
 * declaration lines hold the R1255 note, and each guarded routine declares the local on its own line;
 * no line moved. No manifest moved, and no MutationSelector/Register/Upgrade file. Old pins, first 8
 * hex: sandbox-app SandboxLogic 81b6685f, SandboxPricing 60b12340; sandbox-data DataAssertOps
 * 27000641, DataBandExt 818930df, DataBlankOps ec70e12f, DataBuilder da1f87d9, DataCaseOps 5a9e3a2f,
 * DataCommitOps fd1492d9, DataCommitTarget 0ad5e79e, DataFilterOps 599874b7, DataFindOps b1c53670,
 * DataFlagOps e661e06c, DataKeyProbe.Table 0d1e8125, DataLoader 016b83ed, DataMain.Table f3cb8e59,
 * DataMainExt bf59c859, DataMainListExt be0e1b5a, DataNoTrigger 3220d66d, DataOps 6d334f4d,
 * DataReachOps d8fc1149, DataScopeProbe.Page 8ea6e5a4, DataScopeProbe.Table aabc3b1d, DataSetOps
 * 38011386, DataShadow f40b7126, DataShiftOps 37761b18, DataSwapOps 557893e8, DataTemporalOps
 * d1ab937b, DataTriggerProbe f722703a, DataValidateOps 4838404b, DataValidator fca3aa76,
 * DataValueCard 7d1b26be, DataValueSource 84a943a3; sandbox-hang HangLogic 88c32694; sandbox-harden
 * HardenEntry 2a8e9896, HardenLogic bf5f852b; sandbox-coverage-probe CoverageCapabilityProbe
 * 0b1167b0, FrameAndResetProbe 75d46e4b, TwoObjects 23476d02. The note was then made a block comment
 * (a `//` comment would swallow a closing brace that follows on the last member's line in the
 * trailing placement), so these were re-pinned once more (was sandbox-app SandboxLogic b418df9c,
 * SandboxPricing addd53d8; sandbox-data DataAssertOps 31ed81c4, DataBandExt 59554568, DataBlankOps
 * adc31944, DataBuilder 8711b247, DataCaseOps 2b4ea131, DataCommitOps 807b066b, DataCommitTarget
 * 070bed90, DataFilterOps 8f18d404, DataFindOps 474c5ebd, DataFlagOps c28ac08f, DataKeyProbe.Table
 * 348fd49b, DataLoader 8820b7c0, DataMain.Table b595e5ba, DataMainExt 011cbf6f, DataMainListExt
 * 6369193a, DataNoTrigger 22806f0c, DataOps 6ff39fcf, DataReachOps bc2a8a2b, DataScopeProbe.Page
 * 608a20b4, DataScopeProbe.Table 52d8c40d, DataSetOps 5749d614, DataShadow 30e88127, DataShiftOps
 * b5ea686d, DataSwapOps 5f948be7, DataTemporalOps 331d7492, DataTriggerProbe 0d1e0f6b,
 * DataValidateOps 57f570e0, DataValidator 07300c06, DataValueCard c69089a9, DataValueSource
 * 68bf3cfc; sandbox-hang HangLogic fd4bff8e; sandbox-harden HardenEntry 37f9be64, HardenLogic
 * 75809d37; sandbox-coverage-probe CoverageCapabilityProbe 47d2d341, FrameAndResetProbe 0b5b86e7,
 * TwoObjects 18e5d2d5).
 */
// PR-586 (R1290): manifests gained `bcReachLine` (a number, or null where the rule's node kind is off the measured
// list; at PR-586 `call_expression` and `foreach_statement` were off it, PR-588 put them on); re-pinned (was e4e6ba1e, 55878a20, ec34067f,
// 579cc93a, 3852938b for sandbox-app, -data, -hang, -harden, -coverage-probe: master's pins). Each old pin is the new
// manifest with `bcReachLine` removed.
// PR-588: call/foreach/exit joined the measured list (was d77ea7c1, 871d690a, bd7e6aa4, 70acb4f1, e0d17498, the
// PR-586 pins; the pre-586 pins above still equal the new manifests with `bcReachLine` removed).
// R979: each fixture's MutationSelector.Codeunit.al re-pinned for its one new line, `InherentPermissions = X;`; no other
// file moved.
// R1521: `memberHash` now holds where the member stands (its owners' headers, the object's type). All five manifests
// re-pinned (was 378b515c, 4fadbddf, f88ec46b, bb544810, 18dc0ab8). Measured entry by entry: only `memberHash` moved, on
// every entry, one new value for each old one; no `.al` file moved.
// R1477: sandbox-hang's `HangLogic.Codeunit.al` re-pinned because three comment lines were reworded at equal UTF-16 length
// (was a9df23d1), and so are sandbox-data's `DataCaseOps`, `DataSetOps` and `DataTemporalOps`, one comment line each (was
// e6416095, 885f0492, 4ff5de7b). No manifest moved.
const PINNED: Record<
  string,
  {
    selectorIds: { selectorId: number; controlId: number; tableId: number };
    hashes: Record<string, string>;
  }
> = {
  "sandbox-app": {
    selectorIds: { selectorId: 79199, controlId: 79198, tableId: 79197 },
    hashes: {
      "MutationRegister.Codeunit.al":
        "f53090ac30665fb4a555c7908a59480b27edd7c2de5b4211567611ef83c821bd",
      "MutationSelector.Codeunit.al":
        "446a30f346c22cdbb61a142714553a1e2b36011d054fb1526f93626bdc3903d2",
      "MutationUpgrade.Codeunit.al":
        "185c89c06210c95fd6b0d5cd920f7b4fcf48f39e8877477ebb69a6ead72a9482",
      "SandboxLogic.Codeunit.al":
        "a43cc904b79ce2152ce9532c87fce1930edca893841e183fb657e95966c4c406",
      "SandboxPricing.Codeunit.al":
        "035508583347b28f48a159981a506eb0d836ef6e31a58c68ae3b1392ae849317",
      "mutant-manifest.json": "260e81dac6027b4116d1a4bc33bfaf5eec53d8ca020646f03b0cb078b87e114a",
    },
  },
  "sandbox-data": {
    selectorIds: { selectorId: 79399, controlId: 79398, tableId: 79397 },
    hashes: {
      "DataAssertOps.Codeunit.al":
        "407643702d28d8d467fe49aa3e84bf9b964e0aa200b523ec2ab8a7d6db86ee2e",
      "DataBandExt.ReportExt.al":
        "40c676385f496805ba88f7940a6b0c3ec3169786602b200b4fdb4d1230f99138",
      "DataBlankOps.Codeunit.al":
        "6df4e39d32fb9908869f5f7496cf36d65b2f32250d471f4e25a10a8d716e47cc",
      "DataBuilder.Codeunit.al": "41f1a3e723e3008f86a3c6a5f5e0d9d39862181b61b45af92d7740a0cb26e965",
      "DataCaseOps.Codeunit.al": "d316906fa6f6d3085e4a3637ca7e6519d85efcb8fdf4399a450c7b2cb0dff4ce",
      "DataCommitOps.Codeunit.al":
        "73bec2a9ad2cecc2f8f02963b36d0d7ec582fae91f1efc32f96658f0f2a48dec",
      "DataCommitTarget.Codeunit.al":
        "19eaae1f86023504b915d5f2bfafbb591f30020b8f097444f21b7682eaf6a299",
      "DataFilterOps.Codeunit.al":
        "dc9f65e64e0cef44ee82786e5bf0aaa6d1e93645f889926de41828d138f4a42d",
      "DataFindOps.Codeunit.al": "1bf93379228a0a618f3d6f2ffe56781a053e3db9ecfe275a11e034d478b7b562",
      "DataFlagOps.Codeunit.al": "7da2bbdb870940b35089ba3813c6eb3d8f3019aca19f95bd7dd5cd8139e1c35d",
      "DataKeyProbe.Table.al": "54b403ea061fbc7f227f37fd88f202b9311ba0afd8f049d9e34e571b219cb3b2",
      "DataLoader.Codeunit.al": "c5f3665b6a4d63f0c5e36b5b32db813aa28294b4b11052f40b519b516209d6bf",
      "DataMain.Table.al": "79a0fd81352c597fd4b2e7a3c675459a79f3a46890feb81d6b850857a2d8c897",
      "DataMainExt.TableExt.al": "75d470a73a0af15b3fa2bf69590249bfff5c50d8da2f306aaca84550174ddcd9",
      // R750: re-pinned (was c5e2fd4c...30acf, ruling orchestrator 2026-10-25): its header
      // comment, rewritten at the same length. R1477: again, no figure beside a partner name (was 58997b89...4b90,
      // ruling orchestrator 2026-12-18).
      "DataMainListExt.PageExt.al":
        "0b8b32bf5f5db79117419336fb2dac6e28093100650d1f34aa0764e076e470ac",
      "DataNoTrigger.Table.al": "4d98913dc372419c8eaeaf86b32025ff1f62e02a0350e161f1b157a6c60ed2b8",
      "DataOps.Codeunit.al": "5bbd7d2757a140b270355e33325713bedcadcda03683bf3c1147daad6e5af9ae",
      "DataReachOps.Codeunit.al":
        "80bf7630ceec0f204fe31efc5b2a473c3e4431367daf27c1b451bf5216bbbfb1",
      "DataScopeProbe.Page.al": "15684d61fd258663152d6e86d54b67504e9864100063d592a5c65e3934d7445d",
      "DataScopeProbe.Table.al": "bb68cb3da170332582e0510a164bb6865fb426c949b558525c2080ab4bbfaac1",
      "DataSetOps.Codeunit.al": "5b2b599de30db9228a8c8983aa541ea7c9441f3755c54b5b01af989d322e7134",
      "DataShadow.Table.al": "e974229096eaf59b0ec7290afc13de4e9a3de0d48a2c0775d0c0071a704c8c0e",
      "DataShiftOps.Codeunit.al":
        "0cee9bdb59d86d7bfd34c53a512db42cfa62ba7287c8d9c2c09dff7733841444",
      // R1477: two comments rewritten at the same length, no figure beside a partner name (was 84f019a6...92ab,
      // ruling orchestrator 2026-12-18).
      "DataSwapOps.Codeunit.al": "33810224ca48874c5e878fd7b627103dced9d780ff9034420cd37623dce6a479",
      // R985: the Date/DateTime stand-in 17530101D -> 17540102D (was f40de380...e742).
      "DataTemporalOps.Codeunit.al":
        "8b556f61900075675e8e45b87abbefbc793135d0b0f97b8729e8fc1b4c0dc53e",
      "DataTriggerProbe.Table.al":
        "05731a426ed28e7da754e643d5509f7a8879f8b7d8635ac9fcfb0d9fd0e924f2",
      "DataValidateOps.Codeunit.al":
        "64a12b99ba08af168ac15b92f7bbe0523ae22425c37b59aaa8b86e090dce053b",
      "DataValidator.Codeunit.al":
        "a34dbbcf2cd214d5a1935a19b5a82baefdcd465be092506f82142cb530f6c27d",
      "DataValueCard.Page.al": "2f1fed0188fda7ed664bf9d1d1306c2ae925bc97f5c9e619b5594515a655a743",
      "DataValueSource.Codeunit.al":
        "20838ac1943520f8bfd46ca382aaff293473c05af2cc7efbc832cc3a22561edf",
      "MutationRegister.Codeunit.al":
        "bcaa8ed28992b8e244a4174e2235c57575f3677c37de65fd7318c3b41b891830",
      "MutationSelector.Codeunit.al":
        "e91a2054b3d343a3167427f857a9b8ce40c744923b5d0f6252940b314dd9461b",
      "MutationUpgrade.Codeunit.al":
        "eb4fb1455bd9f0a1bbc15dda24fd1c61669959332c36c8861d66a56daf44ebe8",
      // R983: comparison blank toggles gain `equivalenceRisk` (was 71d0df78...eaa3).
      // R985: toggle-blank-temporal 2.0.0 and its 17540102D texts, the only change (was 7348aff7...4db8).
      // R14: `ClassifyLevel`'s `empty-block` astHash, the only change (was 23221b92...2658).
      // R1564: two deleted `SetLoadFields` gain `equivalenceRisk`, the only change (was 4344a64b...3d17).
      "mutant-manifest.json": "bc39fbb009e5d3b2f10562a49794a5be96cfa379a1fde18b230cf69e5f77edbd",
    },
  },
  "sandbox-hang": {
    selectorIds: { selectorId: 79449, controlId: 79448, tableId: 79447 },
    hashes: {
      "HangLogic.Codeunit.al": "843f35ee892999a3e61383f5a25540b4d9618dac732e5ca058b61e88b6768f4e",
      "MutationRegister.Codeunit.al":
        "5dc811a3a1661531502dd68b7da0849c7973a76bb2fb04486ccb595b0e7acbab",
      "MutationSelector.Codeunit.al":
        "91db5782e095e250389e0367a19b933f4e14ed147e040970a4085c4a4c4c84e2",
      "MutationUpgrade.Codeunit.al":
        "ecc6b99d40ce7e6bf92be1e73c0c8609cffa268684613158cb32e8513e317f59",
      "mutant-manifest.json": "8d22c1322bc62c31e7616d0ade09935c39b02408ee50554289dce73ca3cda081",
    },
  },
  "sandbox-harden": {
    selectorIds: { selectorId: 79549, controlId: 79548, tableId: 79547 },
    hashes: {
      "HardenEntry.Table.al": "9bc12343b53ccda2cd9e3b9a63dc20becbb7e95a47c4fefffd591af34ff5450d",
      "HardenLogic.Codeunit.al": "8067ce6c6feb6151dbe0598d32252869dfbc04bfc754b170def8a1914a66ddc4",
      "MutationRegister.Codeunit.al":
        "d5323d90636f04e1f396e0ee09abbda22c3f73f2b54c87d8486f84b1277d9a05",
      "MutationSelector.Codeunit.al":
        "84adcb52cad3e21a121f74e84361895869efeeddc576499b0c21ff004598f7c3",
      "MutationUpgrade.Codeunit.al":
        "4a52c84af5a27079132374f5737fb95f13d9721f616e70c2b62f83e6d90d7378",
      "mutant-manifest.json": "e49ea290ae27ec16a65f32a7c16a2ff524c2f56605c522486c9d854bc78bfbef",
    },
  },
  "sandbox-coverage-probe": {
    selectorIds: { selectorId: 79329, controlId: 79328, tableId: 79327 },
    hashes: {
      "CoverageCapabilityProbe.Codeunit.al":
        "1ddb3e7eaacc8d0ec2ce0b9be4a10698a5eb71553b6cada0f8b628d67caa4e84",
      "FrameAndResetProbe.Codeunit.al":
        "2b5611d7cb26dc5f8cc75f90056cf7508562f572150d1bd0bd5d4bc58032bbc3",
      "MutationRegister.Codeunit.al":
        "1aa4b2864eb595876331cc2243269bff718b4416cc6857a3a50f279d4f73b4d6",
      "MutationSelector.Codeunit.al":
        "84e7b616ad0d5a102711e748de055aab4e710622d6ab477dc1f9ee9b9d5a043c",
      "MutationUpgrade.Codeunit.al":
        "42b5f8d119d822359366db5b0c776be4c7c03690f9ab04ae8d5ebfa219370dd1",
      "TwoObjects.Codeunit.al": "0c7bb246a068661665c5890aec73504768c4d5d332985a4b8619097ec25a310e",
      // R983: comparison blank toggles gain `equivalenceRisk` (was 5693e720...c6af).
      "mutant-manifest.json": "9a974a6c5663844a92d460c8ea640785913db0d97e0387e9031bae8c2a23f328",
    },
  },
};

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) removeScratchDir(d);
});

for (const [fixture, { selectorIds, hashes }] of Object.entries(PINNED)) {
  test(`${fixture}'s emitted files are byte-identical to the WASM capture, and its ids lie inside its idRanges`, async () => {
    const fixtureDir = join(import.meta.dir, "../../../fixtures", fixture);
    const appJson = JSON.parse(await readFile(join(fixtureDir, "app.json"), "utf8")) as {
      idRanges: ReadonlyArray<{ from: number; to: number }>;
    };
    for (const id of [selectorIds.selectorId, selectorIds.controlId, selectorIds.tableId]) {
      expect(appJson.idRanges.some((r) => id >= r.from && id <= r.to)).toBe(true);
    }

    const emitHashes = async (
      options?: Parameters<typeof generateMutationSet>[1],
    ): Promise<Record<string, string>> => {
      const targetDir = await mkdtemp(join(tmpdir(), "lethal-fixture-emission-"));
      dirs.push(targetDir);
      // PR-209: the pinned hashes are the OLD default set's, which is `--profile slim`. The capture
      // pins the parser and the emitter, not the operators; slim equal to it, byte for byte, is the
      // proof that slim is the old set.
      const set = await generateMutationSet(fixtureDir, { ...SLIM_OPTIONS, ...options });
      await writeInstrumentedProject({
        targetDir,
        files: set.files,
        identityOrdinals: identityOrdinalsOf(set),
        selectorIds,
        artifactId: "0123456789abcdef0123456789abcdef",
        targetAppId: "00000000-0000-0000-0000-000000000000",
        operatorTiers,
      });
      const got: Record<string, string> = {};
      for (const name of (await readdir(targetDir, { recursive: true })).map(String).sort()) {
        if (name === "app.json") continue;
        const bytes = await readFile(join(targetDir, name));
        got[name.split("\\").join("/")] = createHash("sha256").update(bytes).digest("hex");
      }
      return got;
    };

    expect(await emitHashes()).toEqual(hashes);

    // R421: the same files read the way Windows reads them (every key written with `\`) must
    // give the same bytes, so one expected value holds for both input forms on any host.
    const winSource = new Map<string, Buffer>();
    for (const [k, v] of await readTargetSource(fixtureDir)) {
      winSource.set(k.split("/").join("\\"), v);
    }
    expect(await emitHashes({ source: winSource, platform: "win32" })).toEqual(hashes);
  });
}
