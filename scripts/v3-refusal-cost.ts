/**
 * PR-492: rank al-runner v3's refusal families (each mapped to its upstream issue) by what they cost a real run, so
 * alrunner can order fixes by value. Built on PR-490's join (`scripts/bc-v3-join.ts`).
 *
 *   bun scripts/v3-refusal-cost.ts run --name <label> --v3 <report.json> --v3-store <db> [--bc <report.json> ...]
 *                                     --out <costs.json>
 *   bun scripts/v3-refusal-cost.ts render --out <priority.md> --unmapped-out <private.txt> <costs.json> [...]
 *
 * Per family, for one v3 run:
 * - `testsRefused`: tests not run at v3's baseline (the store's latest run) with that family's refusal text;
 * - `errorMutants`: mutants whose final v3 verdict is `error` because of this family's refusal of the MUTANT itself
 *   (its own note matches; a non-refusal error note is not counted);
 * - `cascadeErrors`: mutants v3 ends as `error` because an EARLIER test of the codeunit was refused while it ran: the
 *   note names that test by method, and the error is credited to that test's own family (not to whatever the note's
 *   truncated quote happens to match);
 * - with BC reports (joined on the full site key), over the joined keys only:
 *   - `killsLost`: BC killed it, and BC's killing test is refused at v3's baseline with that family's text;
 *   - `reachedOnlyByRefused`: every one of BC's covering tests is refused on v3, at least one by this family (a mutant
 *     reached by tests of two families counts in both).
 * Ranked by killsLost + errorMutants + cascadeErrors, then testsRefused. Families mapped to no issue are listed as `unmapped` with a
 * normalised text, so a new class is never silently dropped. `render` writes counts, issue numbers and family labels
 * only: no project source, object, file or test name, so the file can go to alrunner.
 */

import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { SessionReport } from "../packages/runner/src/report";
import { resolveKiller, scoredVerdict, siteKey } from "./bc-v3-join.ts";
import { loadReport } from "./report-summary.ts";

export interface Family {
  readonly id: string;
  /** upstream issue (`#nnnn`), or why there is none (`by design`, `LethAL`, `culture`) */
  readonly issue: string;
  readonly label: string;
  readonly pattern: RegExp;
}

/** Order matters: the first match wins, so the narrower text comes first. */
export const FAMILIES: readonly Family[] = [
  {
    id: "deferred-duplicate-insert",
    // PR-669: filed as #10317 (#8267 is closed as not planned; #8289 is asserterror exit/break/continue)
    issue: "#10317",
    label:
      "a duplicate-key Insert still deferred when a test under a non-default TransactionModel ends",
    pattern: /error of a duplicate-key Insert .* is deferred/,
  },
  {
    id: "xml-attribute-collection",
    issue: "#8486",
    label: "an XmlAttributeCollection method on something else",
    pattern: /XmlAttributeCollection method/,
  },
  {
    id: "xml-readfrom",
    issue: "#10603",
    label: "XmlDocument.ReadFrom of something that is not a created InStream",
    pattern: /XmlDocument\.ReadFrom of/,
  },
  {
    id: "isolated-storage",
    issue: "#8036",
    label: "IsolatedStorage.Get of a missing Guid key",
    pattern: /IsolatedStorage\.Get of a missing Guid key/,
  },
  {
    id: "unpinned-error-text",
    issue: "by design",
    label: "the test result of an error whose text is not pinned (ADR-059)",
    pattern: /error whose text is not pinned/,
  },
  // PR-493: the five families PR-492 left unfiled, each found filed upstream (searched read-only; the refusal text of
  // the first cites its issue itself), so none needed a new repro.
  {
    id: "subscriber-by-id",
    issue: "#8470",
    label: "an event subscriber bound to its publisher by object id",
    pattern: /subscribes to its publisher by the id/,
  },
  {
    id: "gotokey-descending",
    // PR-668: #8172 closed as a duplicate of #9500
    issue: "#9500",
    label: "GoToKey on a list opened on the last row of a descending view",
    pattern: /GoToKey on a list/,
  },
  {
    id: "datacaption-no-source",
    // PR-668: #8004 closed as a duplicate of #9508
    issue: "#9508",
    label: "the caption of a page with DataCaptionExpression and no source table",
    pattern: /DataCaptionExpression and no source table/,
  },
  {
    id: "text-to-blob",
    issue: "#8213",
    label: "a conversion of Text to Blob (through a FieldRef)",
    pattern: /conversion of Text .* to Blob/,
  },
  {
    // #8203 is the "no collation weight" family; a non-Latin letter's order is collation data, which on Linux BC is
    // culture data (R1210), so its BC answer is not a filing reason by itself
    id: "collation-no-weight",
    issue: "#8203",
    label: "ordering of a character with no collation weight (collation data)",
    pattern: /no collation weight/,
  },
  {
    id: "number-sequence",
    issue: "#10628",
    label:
      "an earlier test changed a number sequence that existed before it (TestIsolation = Function rollback not measured)",
    // #8002 covers both forms: a NumberSequence or an IsolatedStorage key that existed before the test
    pattern: /changed (number sequence|IsolatedStorage key)/,
  },
  {
    // PR-691: #8592 is closed; DO's three Base Application fields (source tables keyed off the probes' keys) are #10396
    id: "relationfieldno",
    issue: "#10396",
    label: "Field.RelationFieldNo of a TableRelation without a field, unmeasured shape",
    pattern: /RelationFieldNo/,
  },
  {
    // PR-691 (U1): a plain owner's store shared through a by-value Interface parameter and never called, as System
    // Application's Rest Client Impl. Initialize() does; the open item of #9657 (BC 28.4 reading posted there)
    id: "clearall-shared-store",
    issue: "#10622",
    label: "ClearAll of a global codeunit store another variable shares, unmeasured shape",
    pattern: /ClearAll of a global codeunit variable whose instance another variable shares/,
  },
  {
    // PR-683: #9266 (closed) fixed chains; DO's report, a tree that branches below the top, is #10378 (PR-682, BC-measured)
    id: "saveas-pdf-tree",
    issue: "#10378",
    label: "Report.SaveAs as Pdf, data items another tree / one inside one",
    pattern: /SaveAs as Pdf .*(another tree|one inside one)/,
  },
  {
    id: "decimal-overflow",
    issue: "#9267",
    label: "Decimal arithmetic overflow",
    pattern: /decimal overflow/,
  },
  {
    // R1342: the 4 BC.History tests the GetTable row (#8596) held on e5176a9fd now stop here. #9656 named it and closed
    // without the `<>%1&<>%2` shape, which #10834 holds; filter-number-field's #9263 is a Code or Text into a number field
    id: "filter-text-guid",
    issue: "#10834",
    label: "SetRange/SetFilter of Text into a Guid field",
    pattern: /SetRange or SetFilter of Text .* into a Guid field/,
  },
  {
    id: "filter-number-field",
    issue: "#9263",
    label: "SetRange/SetFilter of a non-numeric Code/Text into a number field",
    pattern: /SetRange or SetFilter of (Code|Text) .* into a \w+ field/,
  },
  {
    id: "integer-to-date",
    issue: "#9264",
    label: "conversion of Integer to Date",
    pattern: /conversion of Integer -?\d+ to Date/,
  },
  {
    // PR-673: #7964 names SetRange and SetFilter. Other never-assigned FieldRef members (Value, Class) are #7760's:
    // "FieldRef on a field that was never assigned" is still open there
    id: "fieldref-unassigned-setfilter",
    issue: "#7964",
    label: "FieldRef.SetFilter or FieldRef.SetRange on an unassigned FieldRef",
    pattern: /FieldRef\.(SetFilter|SetRange) on a FieldRef that was never assigned/,
  },
  {
    id: "fieldref-enumvaluecount",
    issue: "#10647",
    label: "FieldRef.EnumValueCount on an unassigned FieldRef",
    pattern: /FieldRef\.EnumValueCount/,
  },
  {
    // PR-673: #7997 names this text; invented BinaryReader and ZipArchive cells still give it on edge-2dc353892
    id: "dotnet-untouched-handle-arg",
    issue: "#7997",
    label: "an untouched AL stream handle passed to a .NET call",
    pattern: /an AL library value \(an untouched handle\) passed to \.NET/,
  },
  {
    id: "untouched-handle",
    issue: "#7760",
    label: "untouched or uncreated stream/handle, unassigned FieldRef, undeclared report id",
    pattern: /untouched handle|never created|never assigned|which no report declares/,
  },
  {
    // PR-670: split by what each shape emits on edge-c15a53a36. A lone '..' gives "after .." (#8213); '@' in an OR
    // list or before a range ('A|@', '@..B') gives "after @" (#8928, which carries #8256's shape). 'A..', 'A..|B',
    // '@' and '@*' run. Repro: /coord/handoff/PR-670/repro (private).
    id: "setfilter-value-expected",
    issue: "#8213",
    label: "SetFilter value expected after `..`",
    pattern: /SetFilter: value expected after \.\./,
  },
  {
    id: "setfilter-at-sign",
    issue: "#8928",
    label: "SetFilter value expected after `@` (in an OR list or before a range)",
    pattern: /SetFilter: value expected after @/,
  },
  {
    // #8219's title names it: "Evaluate of a comparison filter into Decimal"
    id: "evaluate-comparison-decimal",
    issue: "#8219",
    label: "Evaluate of a comparison filter into Decimal",
    pattern: /Evaluate of .* into Decimal/,
  },
  {
    id: "setfilter-empty-term",
    issue: "#7764",
    label: "SetFilter empty filter term",
    pattern: /SetFilter: empty filter term/,
  },
  {
    id: "format-region",
    issue: "#8094",
    label: "Format under CurrReport.FormatRegion",
    pattern: /FormatRegion/,
  },
  {
    id: "recordref-not-open",
    issue: "#10647",
    label: "RecordRef method on a RecordRef that is not open; Page.Run with RecordRef",
    pattern: /on a RecordRef that is not open|Page\.Run with RecordRef/,
  },
  {
    id: "json-writer",
    issue: "#8219",
    label: "Newtonsoft JsonTextWriter exceptions; Boolean/Code to BigInteger conversions",
    pattern: /JsonTextWriter|JsonWriterException|conversion of (Boolean|Code) .* to BigInteger/,
  },
  {
    id: "zip-archive",
    // PR-874: the write over an AL stream's bytes was #8360 (fixed on edge-c45721d7d); the exceptions are #10601's
    issue: "#10601 / #8360",
    label: ".NET ZipArchive exceptions and writes over an AL stream",
    // PR-673: a ZipArchive member on no object is dotnet-null-instance's text (#8036), and the new ZipArchive
    // "has no overload" is zip-archive-no-overload's; both are still given on edge-2dc353892 by invented cells
    pattern:
      /^(?!.*is an instance member and the variable holds no object)(?!.*new System\.IO\.Compression\.ZipArchive has no overload taking).*ZipArchive/,
  },
  {
    // PR-673: the open #7997 quotes this text for new ZipArchive. #8268 (the unassigned value-type argument) is closed,
    // yet an invented `new ZipArchive(MemoryStream, <unassigned mode>, true)` still gives it on edge-2dc353892
    id: "zip-archive-no-overload",
    issue: "#7997",
    label: "new ZipArchive with an unassigned value-type argument (no overload)",
    pattern: /new System\.IO\.Compression\.ZipArchive has no overload taking/,
  },
  {
    id: "saveas-error-calcfield",
    issue: "#8486",
    label:
      "an error inside SaveAs of a report with a layout/extension; FieldRef.CalcField of a non-FlowField",
    pattern: /an error in a SaveAs of report|FieldRef\.CalcField/,
  },
  {
    id: "rowversion",
    // PR-668: #8993 closed as a duplicate of #10074
    issue: "#10600",
    label: "SystemRowVersion of a row the open transaction inserted",
    pattern: /SystemRowVersion/,
  },
  {
    id: "page-row-state",
    issue: "#7821",
    label: "a page action leaving another row, or a list losing its only row",
    pattern: /action left another row|lost its only row/,
  },
  {
    id: "parameters-xml",
    // PR-668: #7908 closed as a duplicate of #9502
    issue: "#9502",
    label: "request-page parameters without the XML declaration form",
    pattern: /parameters string without the XML declaration/,
  },
  {
    // PR-673: #7760 carries the open shape (AddFirst, u7760-addfirst still refused on edge-2dc353892); #8036's
    // XmlElement shapes (SetAttribute) run on edge-2dc353892
    id: "xml-element",
    issue: "#7760",
    label: "an unassigned XmlElement",
    pattern: /unassigned XmlElement/,
  },
  {
    id: "xml-node",
    issue: "#8084",
    label: "an unassigned XmlNode; XmlNode as XML content; CalcDate out of range",
    pattern: /unassigned XmlNode|XmlNode as XML content|CalcDate result outside/,
  },
  {
    id: "by-value-view",
    issue: "#8596",
    label: "Record.SetFilter on a record handed by value, unmeasured view",
    pattern: /a record handed by value/,
  },
  {
    id: "http",
    issue: "by design",
    label: "an outbound HTTP request no handler answers (ADR-027)",
    pattern: /outbound HTTP request/,
  },
  {
    id: "download",
    issue: "by design",
    label: "File.DownloadFromStream needs a client",
    pattern: /DownloadFromStream/,
  },
  {
    id: "placeholder-pdf",
    issue: "by design",
    label: "reading a placeholder Pdf's content",
    pattern: /placeholder Pdf/,
  },
  {
    id: "reach-cascade",
    issue: "LethAL",
    label: "a cascade: part of a test's reach is not known",
    pattern: /reach is not known|reach not known/,
  },
  // PR-499: the families of the NEW causes of the BC.History re-sweep on edge e5176a9fd, each with the issue the
  // refusal ledger gives it. Causes the ledger holds as unexamined (no issue) stay unmapped on purpose.
  // Before `testpage`: al-runner's --no-client refusals name TestPage too, and they are #8028, not the fenced session.
  {
    id: "no-client-login-events",
    issue: "#10683",
    label: "which login events BC raises in a session without a client",
    pattern: /the login: which login events BC raises/,
  },
  {
    id: "no-client-session",
    issue: "#8028",
    label:
      "a TestPage, a page handler, a Notification or CurrentClientType in a session without a client (--no-client)",
    pattern: /in a session without a client \(--no-client\)/,
  },
  {
    id: "current-transaction-type",
    issue: "#8800",
    label: "CurrentTransactionType after a test method that did not run to its end",
    pattern: /CurrentTransactionType after a test method/,
  },
  {
    id: "xrec-table-procedure",
    issue: "#9498",
    label: "xRec in a table procedure called through other code",
    pattern: /xRec in a table procedure called through other code/,
  },
  {
    id: "geturl-web-service",
    issue: "#7586",
    label: "GetUrl of an object published as a web service",
    pattern: /GetUrl\(ClientType::OData\w*\) of an object published as a web service/,
  },
  {
    id: "option-member-list",
    issue: "#9458",
    label: "an Option variable handed to an Option parameter with another member list",
    pattern: /an Option variable handed (directly )?to .*Option parameter with another member list/,
  },
  {
    id: "relation-platform-field",
    issue: "#8592",
    label: "a platform table's field value for a TableRelation without a field",
    pattern: /is not known for field .+ of table .+, a TableRelation without a field/,
  },
  {
    id: "request-page",
    issue: "#8976",
    label: "a processing-only report's request page; an Update report run without it",
    pattern: /the request page of report|TransactionType = Update report/,
  },
  {
    id: "guarded-run-consistent",
    issue: "#9469",
    label: "a guarded Codeunit.Run ending a transaction under Consistent(false)",
    pattern: /A guarded Codeunit\.Run ends a transaction while Consistent\(false\)/,
  },
  {
    id: "worksheet-caption",
    issue: "#9508",
    label: "a Worksheet with DataCaptionExpression opened by AL code",
    pattern: /a Worksheet with DataCaptionExpression/,
  },
  {
    // PR-673: split by text. "refused by policy" is #8012's step 1 (u8012-timezone-dst still gives it on
    // edge-2dc353892); the undefined date is #9646's (PR-668: #9480 closed as its duplicate)
    id: "timezone-policy",
    issue: "#10613",
    label: "TimeZoneInfo zone data refused by policy",
    pattern: /TimeZoneInfo\.\w+: refused by policy/,
  },
  {
    id: "timezone-undefined-date",
    issue: "#10613",
    label: "an undefined date handed to TimeZoneInfo",
    pattern: /TimeZoneInfo\.\w+: an undefined Date/,
  },
  {
    id: "dotnet-exception-text",
    issue: "#10601",
    label: "a .NET exception whose AL text is not pinned",
    pattern: /raised the \.NET exception/,
  },
  {
    id: "dotnet-null-instance",
    issue: "#8036",
    label: "a DotNet instance member on a variable that holds no object",
    pattern: /is an instance member and the variable holds no object|on an unassigned DotNet value/,
  },
  {
    // PR-673: #7934 §4 names GptTokenCount; u7934-refusals' C04 is still refused on edge-2dc353892
    id: "dotnet-registry-gpttokencount",
    issue: "#7934",
    label: "Copilot GptTokenCount, a registry-type member the runtime does not implement",
    pattern: /GptTokenCount: a member the runtime does not implement for a registry type/,
  },
  {
    id: "dotnet-registry-member",
    issue: "#7997",
    label: "a registry-type DotNet member the runtime does not implement; GZipStream.CopyTo",
    pattern: /a member the runtime does not implement for a registry type|GZipStream\.CopyTo/,
  },
  {
    id: "dotnet-platform-type",
    issue: "#7934",
    label: "a platform DotNet type (business chart, client capabilities); Blob to BigInteger",
    pattern:
      /BusinessChart\.BusinessChartData member|Capabilities\.Location\.Status|conversion of Blob to BigInteger/,
  },
  {
    id: "autoformat-type",
    issue: "#10575",
    label: "an AutoFormatType resolved through AutoFormatTranslate",
    pattern: /AutoFormatType (N|\d+) (\(a type outside|while codeunit)/,
  },
  {
    id: "fieldref-blob-setview",
    issue: "#8213",
    label: "a FieldRef value into a Blob; SetView with no value after ..",
    pattern: /into a Blob \(not pinned\)|SetView: value expected after/,
  },
  {
    id: "report-layout-file",
    issue: "#10595",
    label: "a built-in report layout file the app does not hold",
    pattern: /Media\.ExportStream of the Layout of a Report Layout List row/,
  },
  {
    id: "tenant-permission-delete",
    issue: "#7854",
    label: "the delete of a Tenant Permission Set with App ID zero",
    pattern: /the delete of a Tenant Permission Set with App ID zero/,
  },
  {
    id: "permissions-property-read",
    issue: "#8093",
    label: "a denied read by code whose Permissions property grants it",
    pattern: /a denied read .* by code whose Permissions property grants it/,
  },
  {
    id: "descending-deleteall",
    issue: "#9439",
    label: "DeleteAll with row code over a record sorted descending",
    pattern: /over two or more rows of a record sorted descending/,
  },
  {
    id: "setvalue-text-relation",
    issue: "#9336",
    label: "SetValue of a text into a Text page variable with a TableRelation",
    pattern: /SetValue of a text into a Text page variable with a TableRelation/,
  },
  {
    // PR-596 (PR-572 c8): v3 refuses the mutant, not the test.
    id: "modify-after-failed-insert",
    issue: "#10598",
    label: "a Modify after a failed Insert, on a row version the open transaction wrote or locked",
    pattern: /Modify after a failed Insert of /,
  },
  {
    // PR-596 (PR-597): SetView of a malformed view; the probe's two texts.
    id: "setview-malformed",
    issue: "#9990",
    label: "SetView of a malformed view (a view field or view condition v3 cannot parse)",
    pattern: /view (?:field|condition) `/,
  },
  {
    // PR-596 (PR-597): #7854's family, on a system table (40 rows in PR-597's split).
    id: "permission-denial-2000000095",
    issue: "#7854",
    label: "a read permission denial on system table 2000000095",
    pattern: /a permission denial \(read permission on object type 0 id 2000000095\)/,
  },
  {
    // PR-608 (R1303, xml-dom XPath.ListGetPastEnd): BC raises `Index out of bounds.`
    id: "xmlnodelist-get-past-end",
    issue: "#10044",
    label: "XmlNodeList.Get past the end of the list",
    pattern: /XmlNodeList\.Get out of range/,
  },
  {
    // PR-608 (R1303, xml-dom Read.StreamUtf8 and StreamUtf16)
    id: "xml-writeto-outstream-encoding",
    issue: "#10603",
    label: "XmlDocument.WriteTo(OutStream) of a document that does not declare encoding utf-8",
    pattern: /WriteTo\(OutStream\) of a document that does not declare encoding/,
  },
  {
    // PR-608 (R1303, xml-dom Port.ImportNoSource; R1275's shape)
    id: "xmlport-import-no-source",
    issue: "#8024",
    label: "XmlPort import without SetSource (a file dialog is not supported)",
    pattern: /XmlPort import without SetSource/,
  },
  {
    // PR-609 (hash-guid-recordid Variant.List): BC gives '' for Format(List, 0, 9)
    id: "format-of-list",
    issue: "#10609",
    label: "Format of a List (any standard format)",
    pattern: /Format of a List \(standard format \d+\) is not pinned yet/,
  },
  {
    // PR-610 (enums-options Option/Enum.FormatString Number): BC gives the ordinal
    id: "format-number-option-enum",
    issue: "#10055",
    label: "Format of an Option or Enum with the format string <Number>",
    pattern: /format string `<Number>`: code `<Number>` on (?:Option member|Enum value)/,
  },
  {
    // PR-610 (enums-options Option.SetFilterCaption): BC filters by the member the caption names. The text cannot
    // tell a caption (#10056) from a value that is no member at all (#8197's shape, now in #10649), so both issues are named.
    id: "setfilter-option-not-member",
    issue: "#10056 / #10649",
    label:
      "SetFilter on an Option field by text that is not a member's name (a caption, #10056; no member, #10649)",
    pattern: /SetFilter: `[^`]*` is not an option member/,
  },
  {
    // PR-610 (enums-options Option.FieldRefValidateText): BC raises "can't be evaluated into type Option"
    id: "fieldref-validate-option-text",
    issue: "#10058",
    label: "FieldRef.Validate on an Option field with a Text value",
    pattern: /conversion of Text '[^']*' to Option/,
  },
  {
    // PR-610 (enums-options Iso.LockTableWaitVersion): BC raises "Wait parameter of FALSE is not supported"
    id: "record-locktable-wait-version",
    issue: "#10059",
    label: "Record.LockTable(true, true)",
    pattern: /Record\.LockTable\(true, true\)/,
  },
  {
    // PR-611 (captions-languages Control.CaptionML, Caption.CaptionML DAN): BC answers the CaptionML text
    id: "translated-field-caption",
    issue: "#10066",
    label: "a field's caption under a translated language (CaptionML beside a translation file)",
    pattern: /translations are not supported: the caption of field /,
  },
  {
    // PR-611 (captions-languages Enum.FieldRef * DAN): BC answers the translated captions
    id: "translated-enum-captions",
    issue: "#10067",
    label: "an enum's captions read through a FieldRef under a translated language",
    pattern: /translations are not supported: the captions of enum /,
  },
  {
    // PR-611 (captions-languages Option.Evaluate English caption DAN, member name DAN): BC rejects the source caption
    // and accepts the member name
    id: "evaluate-option-translated-caption",
    issue: "#10068",
    label: "Evaluate into an Option field whose OptionCaption a translation file changes",
    pattern: /into an Option field whose OptionCaption a translation file changes/,
  },
  {
    id: "testpage",
    issue: "LethAL",
    label: "a TestPage refused in the fenced session",
    pattern: /TestPage/,
  },
  {
    id: "culture",
    issue: "culture",
    label: "words of another GlobalLanguage",
    pattern: /GlobalLanguage/,
  },
];

/** A refusal text's family; `unmapped:<normalised text>` when no family matches; null when it is not a refusal. */
export function familyOf(text: string): string | null {
  // a known family counts even without the NotRun marker (LethAL's reach cascades carry none)
  const f = FAMILIES.find((x) => x.pattern.test(text));
  if (f !== undefined) return f.id;
  if (!/NotRun|out-of-scope|not run/i.test(text)) return null;
  const norm = text
    .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, "<x>")
    .replace(/\d+/g, "N")
    .replace(/\s+/g, " ")
    .slice(0, 120);
  return `unmapped:${norm}`;
}

export interface FamilyCost {
  testsRefused: number;
  errorMutants: number;
  cascadeErrors: number;
  /** of cascadeErrors, those whose note names another family too: fixing this family alone does not free them */
  cascadeShared: number;
  killsLost: number;
  reachedOnlyByRefused: number;
}
const ZERO: FamilyCost = {
  testsRefused: 0,
  errorMutants: 0,
  cascadeErrors: 0,
  cascadeShared: 0,
  killsLost: 0,
  reachedOnlyByRefused: 0,
};
/** LethAL's cascade note: an earlier test of the codeunit, named by method, was refused while it ran. */
const CASCADE = /an earlier test of this codeunit was refused while it ran \(([^:()]+): /;
/** al-runner's cascade note names EACH earlier refused test: `ran after refused test A (<reason>), refused test B (<reason>); ...` */
const AL_CASCADE = /ran after refused test /;
/** The note's earlier tests as `{ method, reason }`; the reason is the text after `<method> (`, cut at the next test or the note's tail. */
export function alCascadeTests(note: string): { method: string; reason: string }[] {
  const at = note.search(AL_CASCADE);
  if (at < 0) return [];
  const list = note.slice(at).split("; the missing state may cause this")[0] ?? "";
  return list
    .split(/(?:^ran after|,) refused test /)
    .slice(1)
    .map((seg) => {
      const open = seg.indexOf(" (");
      return open < 0
        ? { method: seg.trim(), reason: "" }
        : { method: seg.slice(0, open), reason: seg.slice(open + 2) };
    });
}
export interface RunCost {
  readonly name: string;
  readonly v3Mutants: number;
  readonly joined: number;
  readonly families: Record<string, FamilyCost>;
}

/** The latest run's baseline rows that did not pass, with their messages, as `<codeunit>.<method>` -> message. */
export function baselineRefusals(storePath: string): Map<string, string> {
  const db = new Database(storePath, { readonly: true });
  try {
    const rows = db
      .query(
        "select codeunit_name as c, method as m, coalesce(failure_message, '') as f from test_results where mutant_row_id is null and outcome <> 'pass' and run_id = (select max(run_id) from test_results where mutant_row_id is null)",
      )
      .all() as { c: string | null; m: string; f: string }[];
    const out = new Map<string, string>();
    for (const r of rows) {
      if (r.c === null)
        throw new Error(`${storePath}: a baseline row for ${r.m} has no codeunit name`);
      out.set(`${r.c}.${r.m}`, r.f);
    }
    return out;
  } finally {
    db.close();
  }
}

type M = SessionReport["mutants"][number] & {
  failureNote?: string;
  killingTest?: string;
  coveringTests?: readonly string[];
};

export function costOf(
  name: string,
  v3: SessionReport,
  refused: ReadonlyMap<string, string>,
  bcReports: readonly SessionReport[] = [],
): RunCost {
  const families: Record<string, FamilyCost> = {};
  const of = (id: string): FamilyCost => {
    families[id] ??= { ...ZERO };
    return families[id];
  };
  const testFamily = new Map<string, string>();
  for (const [test, msg] of refused) {
    const f = familyOf(msg);
    if (f === null) continue;
    testFamily.set(test, f);
    of(f).testsRefused++;
  }
  /** a cascade note's earlier test (a method name) -> that refused test's family, when exactly one refused test has it */
  const cascadeFamily = (method: string): string | undefined => {
    const hits = [...testFamily].filter(([t]) => t.endsWith(`.${method}`));
    return hits.length === 1 ? hits[0]?.[1] : undefined;
  };
  const v3Verdict = new Map<string, string>();
  for (const m of v3.mutants as M[]) {
    v3Verdict.set(siteKey(m), scoredVerdict(m.verdict));
    if (m.verdict !== "error") continue;
    const note = m.failureNote ?? "";
    const earlier = alCascadeTests(note);
    if (earlier.length > 0) {
      // credit every earlier test's family; a reason that maps to no family stays an unmapped text, listed
      const fams = new Set<string>();
      for (const e of earlier) {
        const f = cascadeFamily(e.method) ?? familyOf(`NotRun: ${e.reason}`);
        if (f !== null) fams.add(f);
      }
      for (const f of fams) {
        of(f).cascadeErrors++;
        if (fams.size > 1) of(f).cascadeShared++;
      }
      continue;
    }
    const cascade = CASCADE.exec(note);
    if (cascade?.[1] !== undefined) {
      // credit the earlier test's own refusal; fall back to the note's quote only when that test is not resolvable
      const f = cascadeFamily(cascade[1]) ?? familyOf(note);
      if (f !== null) of(f).cascadeErrors++;
      continue;
    }
    const f = familyOf(note);
    if (f !== null) of(f).errorMutants++;
  }
  let joined = 0;
  for (const rep of bcReports)
    for (const m of rep.mutants as M[]) {
      const v = v3Verdict.get(siteKey(m));
      if (v === undefined) continue;
      joined++;
      const covering = m.coveringTests ?? [];
      // a kill is LOST only when v3 did not kill the mutant at all (another test may still kill it)
      if (scoredVerdict(m.verdict) === "killed" && v !== "killed") {
        const f = testFamily.get(resolveKiller(m.killingTest ?? "", covering));
        if (f !== undefined) of(f).killsLost++;
      }
      if (covering.length > 0 && covering.every((t) => testFamily.has(t)))
        for (const f of new Set(covering.map((t) => testFamily.get(t) as string)))
          of(f).reachedOnlyByRefused++;
    }
  return { name, v3Mutants: v3.mutants.length, joined, families };
}

const score = (c: FamilyCost) => c.killsLost + c.errorMutants + c.cascadeErrors;

/** The unmapped texts, as `U<n>\t<text>`, numbered as `render` numbers them. PRIVATE: they may name project objects. */
export function unmappedTexts(runs: readonly RunCost[]): string[] {
  return [...new Set(runs.flatMap((r) => Object.keys(r.families)))]
    .filter((id) => id.startsWith("unmapped:"))
    .sort()
    .map((id, i) => `U${i + 1}\t${id.slice("unmapped:".length)}`);
}

export function render(runs: readonly RunCost[]): string {
  const ids = new Set(runs.flatMap((r) => Object.keys(r.families)));
  const total = (id: string): FamilyCost =>
    runs.reduce(
      (t, r) => {
        const c = r.families[id];
        if (c === undefined) return t;
        return {
          testsRefused: t.testsRefused + c.testsRefused,
          errorMutants: t.errorMutants + c.errorMutants,
          cascadeErrors: t.cascadeErrors + (c.cascadeErrors ?? 0),
          cascadeShared: t.cascadeShared + (c.cascadeShared ?? 0),
          killsLost: t.killsLost + c.killsLost,
          reachedOnlyByRefused: t.reachedOnlyByRefused + c.reachedOnlyByRefused,
        };
      },
      { ...ZERO },
    );
  const ranked = [...ids].sort(
    (a, b) =>
      score(total(b)) - score(total(a)) ||
      total(b).testsRefused - total(a).testsRefused ||
      a.localeCompare(b),
  );
  // an unmapped text can name the project's objects, so the shared file withholds it (renderUnmapped lists it privately)
  const unmapped = [...ids].filter((id) => id.startsWith("unmapped:")).sort();
  const label = (id: string) => {
    const f = FAMILIES.find((x) => x.id === id);
    return f === undefined
      ? {
          issue: "none",
          label: `unmapped text U${unmapped.indexOf(id) + 1} (withheld: may name project objects)`,
        }
      : f;
  };
  const head = [
    "# al-runner refusal families ranked by what they cost a real project",
    "",
    "Counts only: no project source, object, file or test name. Generated by LethAL's `scripts/v3-refusal-cost.ts`.",
    "",
    "Runs:",
    ...runs.map(
      (r) =>
        `- **${r.name}**: ${r.v3Mutants} v3 mutants${r.joined > 0 ? `, ${r.joined} joined with BC verdicts` : " (no BC verdicts joined)"}`,
    ),
    "",
    "Columns, per run:",
    "- **tests**: tests refused at v3's baseline;",
    "- **errors**: mutants v3 ends as `error` because of this family's refusal of the mutant itself;",
    "- **cascade**: mutants v3 ends as `error` because an earlier test of the codeunit was refused while it ran,",
    "  credited to that earlier test's own family; when al-runner's note names several earlier tests, every family",
    "  they name is credited, and `(n shared)` counts those a fix of this family alone does not free;",
    "- **kills lost**: BC kills whose killing test v3 refused while v3 did not kill the mutant (joined runs only);",
    "- **only-refused**: mutants BC reaches only through tests v3 refused (joined runs only; a mutant reached by",
    "  two families' tests counts in both).",
    "",
    "Ranked by kills lost + errors + cascade, summed over the runs. Read the rank as an order, not a total:",
    "- the runs can overlap (an area run is part of a whole-project run), so a sum counts the same test twice;",
    "- kills lost exist only for a run with BC verdicts joined; a run without them shows `-` and cannot add any;",
    "- one mutant can count in two families (a kill lost under one, an error under another).",
    "",
  ];
  const cols = runs.map((r) => r.name);
  const table = [
    `| rank | issue | family | ${cols.map((c) => `${c}: tests / errors / cascade / kills lost / only-refused`).join(" | ")} |`,
    `|---|---|---|${cols.map(() => "---").join("|")}|`,
    ...ranked.map((id, i) => {
      const l = label(id);
      const cells = runs.map((r) => {
        const c = r.families[id];
        if (c === undefined) return "";
        const bc = r.joined > 0 ? ` / ${c.killsLost} / ${c.reachedOnlyByRefused}` : " / - / -";
        const shared = (c.cascadeShared ?? 0) > 0 ? ` (${c.cascadeShared} shared)` : "";
        return `${c.testsRefused} / ${c.errorMutants} / ${c.cascadeErrors ?? 0}${shared}${bc}`;
      });
      return `| ${i + 1} | ${l.issue} | ${l.label} | ${cells.join(" | ")} |`;
    }),
  ];
  return `${[...head, ...table].join("\n")}\n`;
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "run") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        name: { type: "string" },
        v3: { type: "string" },
        "v3-store": { type: "string" },
        bc: { type: "string", multiple: true },
        out: { type: "string" },
      },
    });
    if (
      values.name === undefined ||
      values.v3 === undefined ||
      values["v3-store"] === undefined ||
      values.out === undefined
    )
      throw new Error(
        "usage: v3-refusal-cost.ts run --name <label> --v3 <report> --v3-store <db> [--bc <report> ...] --out <costs.json>",
      );
    const cost = costOf(
      values.name,
      loadReport(values.v3),
      baselineRefusals(values["v3-store"]),
      (values.bc ?? []).map(loadReport),
    );
    writeFileSync(values.out, `${JSON.stringify(cost, null, 2)}\n`);
    console.log(render([cost]));
  } else if (mode === "render") {
    const { values, positionals } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: { out: { type: "string" }, "unmapped-out": { type: "string" } },
    });
    if (
      values.out === undefined ||
      values["unmapped-out"] === undefined ||
      positionals.length === 0
    )
      throw new Error(
        "usage: v3-refusal-cost.ts render --out <priority.md> --unmapped-out <private.txt> <costs.json> ...",
      );
    const runs = positionals.map((p) => JSON.parse(readFileSync(p, "utf8")) as RunCost);
    const md = render(runs);
    writeFileSync(values.out, md);
    // PRIVATE: the withheld texts, numbered as U1, U2, ... in the shared file; never sent with it
    writeFileSync(values["unmapped-out"], `${unmappedTexts(runs).join("\n")}\n`);
    console.log(md);
  } else throw new Error("usage: v3-refusal-cost.ts run|render ...");
}
