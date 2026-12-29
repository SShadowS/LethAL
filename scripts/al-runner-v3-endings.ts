/**
 * R1539: al-runner's refusals about a number sequence or storage key that an earlier test of the codeunit changed, built
 * from its SOURCE and read by LethAL's keep rules. A new ending that no rule keeps closes the daemon and cuts the codeunit's
 * later tests; leg C's probe meets only one ending, so it missed four rewordings. A report for whoever runs the update,
 * never a verdict.
 */
import { V3_SERVE_SAFE_REFUSALS } from "../packages/runner/src/al-runner-server";

/** The al-runner files the check reads: the sentences, and the endings (`enum NotKept`). */
export const CASCADE_SOURCES = {
  sentences: "crates/al-testrun/src/isolation.rs",
  endings: "crates/al-vm/src/storage_checkpoint/runner_rollback.rs",
} as const;

/** The text of each file of `CASCADE_SOURCES` at one al-runner commit. */
export interface CascadeSource {
  readonly sentences: string;
  readonly endings: string;
}

/**
 * The candidate's unkept texts that `current`'s source does not have, one line each, then the count of all of them. A
 * current that cannot be read hides nothing: every unkept text is then printed.
 */
export function cascadeEndingLines(candidate: CascadeSource, current: CascadeSource): string[] {
  const { read, unkept } = unkeptCascadeTexts(candidate);
  let known: readonly string[] = [];
  let note = "current's source has the others too";
  try {
    known = unkeptCascadeTexts(current).unkept;
  } catch (err) {
    note = `current's source was not read, so each is printed: ${String(err)}`;
  }
  const fresh = unkept.filter((r) => !known.includes(r));
  return [
    ...fresh.map((r) => `NEW UNKEPT cascade refusal: ${r}`),
    `cascade refusals: ${read} texts built from al-runner's source, ${unkept.length} that no keep rule takes, ${fresh.length} of them new (${note}; R1539)`,
  ];
}

/**
 * Every such refusal the source can give, and those no rule keeps. Throws, with what it could not read, when the source has
 * another shape than this reads: "0 unkept" is never said about a source that was not read.
 */
export function unkeptCascadeTexts(src: CascadeSource): {
  readonly read: number;
  readonly unkept: readonly string[];
} {
  // A `\` at a line's end joins a Rust string literal over the line break.
  const [sentences, endings] = [src.sentences, src.endings].map((s) => s.replace(/\\\n\s*/g, ""));
  const variants = [
    ...(/enum NotKept \{([\s\S]*?)\n\}/.exec(endings ?? "")?.[1]?.matchAll(/^ {4}([A-Z]\w*)/gm) ??
      []),
  ].map((m) => m[1] ?? "");
  const shown =
    /impl std::fmt::Display for NotKept \{([\s\S]*?)\n\}/.exec(endings ?? "")?.[1] ?? "";
  const texts = [
    ...shown.matchAll(
      /NotKept::(\w+)(?:\([^)]*\))?\s*=>\s*\{?\s*(?:return write!\(f, )?"([^"]+)"/g,
    ),
  ].map((m) => ({ variant: m[1] ?? "", text: m[2] ?? "" }));
  const unread = variants.filter((v) => !texts.some((t) => t.variant === v));
  if (variants.length === 0 || unread.length > 0)
    throw new Error(
      `read ${variants.length} endings in ${CASCADE_SOURCES.endings}, without a text for: ${unread.join(", ") || "any"}`,
    );
  // "{why}, in an earlier test, {test}" wraps any other ending.
  const plain = texts
    .filter((t) => !t.text.includes("{why}"))
    .flatMap((t) =>
      t.text.includes("{method}")
        ? [t.text.includes("IsolatedStorage") ? "Set" : "Insert", "Delete"].map((m) =>
            t.text.replace("{method}", m),
          )
        : [t.text],
    );
  const all = [
    ...plain,
    ...texts
      .filter((t) => t.text.includes("{why}"))
      .flatMap((t) =>
        plain.map((why) => t.text.replace("{why}", why).replace("{test}", "T1_First")),
      ),
  ];
  const heads = [
    ...(sentences ?? "").matchAll(/"(an earlier test of this codeunit[^"]* changed [^"]*)"/g),
  ].map((m) => (m[1] ?? "").replaceAll("{routine}", "T2_Second").replace(/'\{\w*\}'/, "'LETHAL'"));
  if (heads.filter((h) => h.includes("{}")).length < 2)
    throw new Error(
      `read ${heads.length} sentence(s) in ${CASCADE_SOURCES.sentences}, fewer than two of them with an ending`,
    );
  const refusals = heads.flatMap((h) =>
    h.includes("{}") ? all.map((e) => h.replace("{}", e)) : [h],
  );
  const odd = refusals.find((r) => /[{}]/.test(r));
  if (odd !== undefined) throw new Error(`a placeholder this check does not know: ${odd}`);
  const unkept = refusals.filter(
    (r) =>
      !Object.values(V3_SERVE_SAFE_REFUSALS).some((re) => re.test(`NotRun: out-of-scope: ${r}`)),
  );
  return { read: refusals.length, unkept };
}
