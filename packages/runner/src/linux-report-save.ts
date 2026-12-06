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
 * `Report` or on a `Report` variable, in an expression position (assigned, tested, passed, exited), or
 * in any position inside a `[TryFunction]` (which catches the statement form's error; not measured).
 * Only `SaveAs` was measured; the others render a layout the same way. `SaveAsXml` writes the dataset
 * and renders nothing. The tag is DROPPED only when the saved report resolves (by `Report::X`, an id,
 * or the variable's declared type) to a report in this project that declares no RDLC layout, and no
 * reportextension in this project adds one. Anything else keeps it: a report outside the project, an id
 * computed at run time, a project without its file list.
 *
 * WHAT IT CANNOT SEE: a mutant elsewhere whose path reaches the save (a caller of the saving procedure,
 * or a statement-form save whose error a CALLER catches, by a TryFunction or `if Codeunit.Run(...)`);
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

/** An object reference as AL compares it: an id as written, else the LAST dotted segment (a namespace
 *  dropped), unquoted and lower-cased. Dropping the namespace can only match MORE objects, which keeps
 *  the tag (the safe side). */
function refKey(text: string): string {
  const t = text.trim();
  if (/^\d+$/.test(t)) return t;
  const segments = t.match(/"[^"]*"|[^."\s]+/g) ?? [t];
  return normalizeAlName(segments[segments.length - 1] ?? t);
}

/** Every report and reportextension declaration in the project, wherever it sits (inside a
 *  `#if`-wrapped object too). One walk per context. */
const declarationCache = new WeakMap<SemanticContext, ALSyntaxNode[]>();
function declarationsOf(ctx: SemanticContext, kind: ALNodeKind): ALSyntaxNode[] {
  let all = declarationCache.get(ctx);
  if (all === undefined) {
    const found: ALSyntaxNode[] = [];
    for (const f of ctx.files ?? [])
      visit(f.root, (n) => {
        if (n.kind === ALNodeKind.report || n.kind === ALNodeKind.reportextension) found.push(n);
      });
    declarationCache.set(ctx, found);
    all = found;
  }
  return all.filter((n) => n.kind === kind);
}

/**
 * True only when `written` names a report in this project, every report it can name has no RDLC layout,
 * and no reportextension here whose base can be that report adds one (a base by id, by name, quoted or
 * namespace-qualified, in a `#if` arm or not). No file list: false.
 */
function rdlcFree(written: string, ctx: SemanticContext): boolean {
  if (ctx.files === undefined) return false;
  const key = refKey(written);
  const reports = declarationsOf(ctx, ALNodeKind.report).filter(
    (r) =>
      refKey(r.childForFieldName("object_id")?.text ?? "") === key ||
      refKey(r.childForFieldName("object_name")?.text ?? "") === key,
  );
  if (reports.length === 0 || reports.some(declaresRdlc)) return false;
  const keys = new Set(
    reports.flatMap((r) => [
      refKey(r.childForFieldName("object_id")?.text ?? ""),
      refKey(r.childForFieldName("object_name")?.text ?? ""),
    ]),
  );
  return !declarationsOf(ctx, ALNodeKind.reportextension).some(
    (ext) =>
      keys.has(refKey(ext.childForFieldName("base_object")?.text ?? "")) && declaresRdlc(ext),
  );
}

/** `member` carries `[TryFunction]`: an error raised in it is caught, so even the statement form of a
 *  save fails silently there. */
function isTryFunction(member: ALSyntaxNode): boolean {
  const siblings = member.parent?.namedChildren ?? [];
  let i = siblings.findIndex((s) => s.startIndex === member.startIndex) - 1;
  for (; i >= 0; i--) {
    const s = siblings[i];
    if (s === undefined || s.rawKind !== "attribute_item") break;
    const name = s.childForFieldName("attribute")?.childForFieldName("name")?.text ?? "";
    if (normalizeAlName(name) === "tryfunction") return true;
  }
  return false;
}

/** Does `member` hold a silently failing report save whose report can render an RDLC layout? */
function holdsSilentFalseSave(member: ALSyntaxNode, ctx: SemanticContext): boolean {
  const tryFunction = isTryFunction(member);
  let found = false;
  visit(member, (n) => {
    if (found || armOfNode(ctx, n) === "inactive") return;
    const written = savedReport(n, ctx);
    if (written === undefined || (isStatementSlot(n) && !tryFunction)) return;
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
