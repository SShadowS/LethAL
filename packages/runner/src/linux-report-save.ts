/**
 * R1359 (PR-702): tag the mutants that sit beside a report save BC for Linux answers with a silent false.
 *
 * MEASURED on bc1 (BC 28.4 W1 on Linux, 2026-12-06; three invented reports, one layout each):
 *   - RDLC, result used (`Ok := Report.SaveAs(...)`): false, 0 bytes, nothing raised; the last error
 *     holds the RDLC stub text, code `Report`.
 *   - RDLC, statement (`Report.SaveAs(...);`): raises the stub text. R1121's failure-text screen already
 *     sees a kill through it, so it is not tagged here.
 *   - Word (to PDF and to Word) and Excel: render, in both forms.
 * So a test reaching the used form on an RDLC report sees "the save failed" on Linux where Windows saves
 * the document, and nothing in its failure text has to say so: a kill, or a survival, can be the platform.
 *
 * WHAT IS TAGGED: a mutant (any operator, one whose operator set no tag of its own) inside a procedure
 * or trigger that holds a `SaveAs`, `SaveAsPdf`, `SaveAsWord`, `SaveAsExcel` or `SaveAsHtml` call on
 * `Report` or on a `Report` variable, in an expression position (assigned, tested, passed, exited).
 * Only `SaveAs` was measured; the others render a layout the same way. `SaveAsXml` writes the dataset
 * and renders nothing. The tag is DROPPED only when the saved report resolves (by `Report::X`, an id,
 * or the variable's declared type) to a report in this project that declares no RDLC layout, and no
 * reportextension in this project adds one. Anything else keeps it: a report outside the project, an id
 * computed at run time, a project without its file list.
 *
 * WHAT IT CANNOT SEE: a mutant elsewhere whose path reaches the save (a caller of the saving procedure);
 * a save in a dependency; an RDLC layout chosen at run time (report layout selection, a custom layout);
 * a `Report` variable the semantic layer cannot resolve. A mutant whose operator already tagged it
 * keeps that operator's tag alone, so it is listed under one mechanism, not both.
 *
 * Like every R72 tag it never moves a verdict: the report lists the killed ones, "read these".
 */
import {
  ALNodeKind,
  type ALSyntaxNode,
  type MutationSpec,
  type PlatformKillMechanism,
  type SemanticContext,
  armOfNode,
  isProcedureLike,
  isStatementSlot,
  normalizeAlName,
  resolveVarRef,
  visit,
} from "@lethal/engine";

export const LINUX_REPORT_SAVE: PlatformKillMechanism = "linux-report-save";

const SAVE_METHODS = new Set(["saveas", "saveaspdf", "saveasword", "saveasexcel", "saveashtml"]);
const REPORT_TYPE = /^\s*report\s+(.+?)\s*$/i;

/** The procedure or trigger around `node`, or null. */
function enclosingMember(node: ALSyntaxNode): ALSyntaxNode | null {
  let n: ALSyntaxNode | null = node.parent;
  while (n !== null && !isProcedureLike(n) && n.kind !== ALNodeKind.trigger) n = n.parent;
  return n;
}

/**
 * For a report save call: the report as written (`"Name"`, `Name` or an id), or `null` when the call
 * saves a report this cannot name. `undefined` when `call` is not a report save at all.
 */
function savedReport(call: ALSyntaxNode, ctx: SemanticContext): string | null | undefined {
  if (call.kind !== ALNodeKind.procedure_call) return undefined;
  const callee = call.childForFieldName("function");
  if (callee === null || callee.kind !== ALNodeKind.field_access) return undefined;
  const object = callee.childForFieldName("object");
  const member = callee.childForFieldName("member");
  if (object === null || member === null) return undefined;
  if (!SAVE_METHODS.has(normalizeAlName(member.text))) return undefined;
  if (object.rawKind === "keyword_identifier" && normalizeAlName(object.text) === "report") {
    const first = call.childForFieldName("arguments")?.namedChildren[0];
    if (first === undefined) return null;
    if (first.rawKind === "integer") return first.text;
    if (first.rawKind === "database_reference") {
      const keyword = first.childForFieldName("keyword");
      const name = first.childForFieldName("table_name");
      if (keyword !== null && normalizeAlName(keyword.text) === "report" && name !== null)
        return name.text;
    }
    return null;
  }
  const v = resolveVarRef(object, ctx);
  if (v === null) return undefined;
  const m = REPORT_TYPE.exec(v.typeText);
  return m?.[1] ?? undefined;
}

/** A `layout` of `Type = RDLC`, an `RDLCLayout` property, or `DefaultLayout = RDLC` anywhere in `obj`. */
function declaresRdlc(obj: ALSyntaxNode): boolean {
  let found = false;
  visit(obj, (n) => {
    if (found || n.rawKind !== "property") return;
    const name = normalizeAlName(n.childForFieldName("name")?.text ?? "");
    const value = normalizeAlName(n.childForFieldName("value")?.text ?? "");
    if (name === "rdlclayout") found = true;
    else if (name === "defaultlayout" && value === "rdlc") found = true;
    else if (
      name === "type" &&
      value === "rdlc" &&
      n.parent?.parent?.rawKind === "rendering_layout"
    )
      found = true;
  });
  return found;
}

/** True only when `written` is a report in this project with no RDLC layout, its extensions included. */
function rdlcFree(written: string, ctx: SemanticContext): boolean {
  const report = ctx.symbols.resolveObject({ kind: "report", idOrName: written });
  if (report === null || ctx.files === undefined) return false;
  if (declaresRdlc(report.node)) return false;
  const name = normalizeAlName(report.name);
  for (const f of ctx.files) {
    for (const ext of f.root.namedChildren) {
      if (ext.kind !== ALNodeKind.reportextension) continue;
      const base = ext.childForFieldName("base_object")?.text ?? "";
      if (normalizeAlName(base) === name && declaresRdlc(ext)) return false;
    }
  }
  return true;
}

/** Does `member` hold a used report save whose report can render an RDLC layout? */
function holdsSilentFalseSave(member: ALSyntaxNode, ctx: SemanticContext): boolean {
  let found = false;
  visit(member, (n) => {
    if (found || armOfNode(ctx, n) === "inactive") return;
    const written = savedReport(n, ctx);
    if (written === undefined || isStatementSlot(n)) return;
    if (written === null || !rdlcFree(written, ctx)) found = true;
  });
  return found;
}

/**
 * The tagger for ONE file's specs (members are cached by start offset, which is unique only within a
 * file). Returns `spec` itself when nothing changes.
 */
export function linuxReportSaveTagger(ctx: SemanticContext): (spec: MutationSpec) => MutationSpec {
  const byMember = new Map<number, boolean>();
  return (spec) => {
    if (spec.platformKillMechanism !== undefined) return spec;
    const member = enclosingMember(spec.before);
    if (member === null) return spec;
    let tagged = byMember.get(member.startIndex);
    if (tagged === undefined) {
      tagged = holdsSilentFalseSave(member, ctx);
      byMember.set(member.startIndex, tagged);
    }
    return tagged ? { ...spec, platformKillMechanism: LINUX_REPORT_SAVE } : spec;
  };
}
