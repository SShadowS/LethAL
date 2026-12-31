/**
 * R1541: what one file of the test app says that no object's or procedure's own hash holds. The one
 * reader of it, for `--changed-tests` and for verify's test digests, so the two cannot disagree
 * about what counts as a change. Taken in the test-app model's own parse (testpage-scan.ts).
 */
import type { ALSyntaxNode } from "@lethal/engine";

/** R-278's normalisation: line endings and trailing spaces and tabs only, and R-372's BOM. */
export const normalizeSource = (text: string): string =>
  text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "");

export const sha256 = (text: string): string =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

export interface FileFacts {
  /** Hash of the text outside the file's objects, and of the places of a codeunit's members among
   *  its `#if` and pragma lines. Empty for most files. */
  readonly around: string;
  /** Hash of its `dotnet` declarations, or empty. */
  readonly dotnet: string;
  /** An object whose header is split by `#if`: the model does not hold it. */
  readonly splitHeader: boolean;
  /** Codeunit id -> whether its subscribers surely run only while a test holds it bound. */
  readonly handBound: ReadonlyMap<number, boolean>;
  /** The ids of the codeunits that say `[EventSubscriber(` anywhere. */
  readonly subscribing: ReadonlySet<number>;
}

const SILENT = /comment$|^preproc_(end)?region$/;
const isSilent = (n: ALSyntaxNode): boolean =>
  SILENT.test(n.rawKind) || (n.rawKind === "pragma" && /^#pragma\s+warning\b/i.test(n.text));

/**
 * `node`'s text without its `member`s and without comments, regions and `#pragma warning`. A
 * member leaves its mark only where its place says something: inside an `#if`, and everywhere when
 * there is another pragma, which holds for what follows it.
 */
function textAround(
  source: string,
  node: ALSyntaxNode,
  member: (n: ALSyntaxNode) => string | undefined,
): { text: string; placed: boolean } {
  const cuts: Array<{ from: number; to: number; mark: string; inArm: boolean }> = [];
  let pragma = false;
  let arms = false;
  const walk = (n: ALSyntaxNode, inArm: boolean): void => {
    for (const c of n.namedChildren) {
      const mark = isSilent(c) ? "" : member(c);
      if (mark !== undefined) {
        cuts.push({ from: c.startIndex, to: c.endIndex, mark, inArm });
        continue;
      }
      const conditional = c.rawKind.startsWith("preproc_conditional");
      pragma ||= c.rawKind === "pragma";
      arms ||= conditional;
      walk(c, inArm || conditional);
    }
  };
  walk(node, false);
  let out = "";
  let at = node.startIndex;
  for (const c of cuts) {
    out += `${source.slice(at, c.from)} ${pragma || c.inArm ? c.mark : ""}\n`;
    at = c.to;
  }
  const lines = normalizeSource(out + source.slice(at, node.endIndex)).split("\n");
  return {
    text: lines
      .map((l) => l.trim())
      .filter((l) => l !== "")
      .join("\n"),
    placed: pragma || arms,
  };
}

const nameOf = (n: ALSyntaxNode): string | undefined =>
  n.namedChildren.find((c) => c.rawKind === "identifier" || c.rawKind === "quoted_identifier")
    ?.text;

/**
 * Stricter than `Unit.subscriber`, which searches the text: a comment or one `#if` arm must not
 * make an always-on subscriber look like a mock. The property stands directly in the object, says
 * exactly `Manual`, and the codeunit is not single-instance, whose binding could outlive the test
 * codeunit.
 */
function isHandBound(codeunit: ALSyntaxNode): boolean {
  const body = codeunit.namedChildren.find((c) => c.rawKind === "declaration_body");
  const manual = body?.namedChildren.some(
    (c) =>
      c.rawKind === "property" && /^\s*EventSubscriberInstance\s*=\s*Manual\s*;?\s*$/i.test(c.text),
  );
  let maybeSingle = false;
  const walk = (n: ALSyntaxNode): void => {
    for (const c of n.namedChildren) {
      if (c.rawKind === "property")
        maybeSingle ||=
          /SingleInstance/i.test(c.text) &&
          !/^\s*SingleInstance\s*=\s*false\s*;?\s*$/i.test(c.text);
      else if (c.rawKind.startsWith("preproc_")) walk(c);
    }
  };
  if (body !== undefined) walk(body);
  return manual === true && !maybeSingle;
}

/** `root`: the tree of `source`. */
export function factsOf(source: string, root: ALSyntaxNode): FileFacts {
  const inner: string[] = [];
  const dotnet: string[] = [];
  const handBound = new Map<number, boolean>();
  const subscribing = new Set<number>();
  let splitHeader = false;
  const outer = textAround(source, root, (n) => {
    if (n.rawKind === "preproc_split_declaration") splitHeader = true;
    if (n.rawKind === "dotnet_declaration") {
      dotnet.push(normalizeSource(n.text));
      return "<dotnet>"; // shown only among `#if` or pragma lines, where its place counts
    }
    const name = nameOf(n);
    // An object the model holds is hashed there. One without a readable name stays as text.
    if (!n.rawKind.endsWith("_declaration") || n.rawKind === "namespace_declaration") return;
    if (n.rawKind === "preproc_split_declaration" || name === undefined) return;
    const id = n.namedChildren.find((c) => c.rawKind === "integer")?.text ?? "";
    if (n.rawKind === "codeunit_declaration") {
      handBound.set(Number(id), isHandBound(n) && handBound.get(Number(id)) !== false);
      if (/\[\s*EventSubscriber\s*\(/i.test(n.text)) subscribing.add(Number(id));
      // Everything but the procedures is in the codeunit's own hash, but not where they stand.
      const members = textAround(source, n, (m) => {
        if (m.rawKind === "attribute_item") return "";
        if (m.rawKind !== "procedure" && m.rawKind !== "trigger_declaration") return undefined;
        return `<${m.rawKind} ${nameOf(m) ?? ""}>`;
      });
      if (members.placed) inner.push(members.text);
    }
    return `<${n.rawKind} ${id} ${name}>`;
  });
  const hashOf = (texts: readonly string[]): string => {
    const text = texts.filter((t) => t !== "").join("\n");
    return text === "" ? "" : sha256(text);
  };
  return {
    around: hashOf([outer.text, ...inner]),
    dotnet: hashOf(dotnet),
    splitHeader,
    handBound,
    subscribing,
  };
}
