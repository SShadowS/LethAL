// R1539: the check on invented Rust in the shape al-runner's source has.
import { describe, expect, test } from "bun:test";
import { cascadeEndingLines } from "./al-runner-v3-endings";

const sentences = (head = "what the \\\n                 rollback of TestIsolation") => `
    format!(
        "an earlier test of this codeunit, {routine}, changed isolated storage key '{name}' that existed before it: what \\
         the rollback of TestIsolation = Function leaves of it is not measured (only a new key is)"
    )
    format!(
        "an earlier test of this codeunit, {routine}, changed number sequence '{}' that existed before it: ${head} = Function leaves of it is not measured; no cell has {}",
        sequence.key.1, sequence.shape
    )
    format!(
        "an earlier test of this codeunit changed number sequence '{}', and then {routine} ran: what the later tests read \\
         of it is not measured; no cell of the assumption that served it has {} between the draws and a read",
    )`;
const endings = (variant = "", arm = "") => `
pub(crate) enum NotKept {
    /// A comment.
    Report,
    Change(Kind, &'static str),
    EarlierTest(String, Box<NotKept>),${variant}
}

impl std::fmt::Display for NotKept {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let text = match self {
            NotKept::Report => {
                "a report \\
                 run"
            }
            NotKept::Change(Kind::Sequence, method) => return write!(f, "a NumberSequence.{method}"),
            NotKept::EarlierTest(test, why) => return write!(f, "{why}, in an earlier test, {test}"),${arm}
        };
        f.write_str(text)
    }
}
`;

const PLAIN = { sentences: sentences(), endings: endings() };

describe("R1539: al-runner's cascade refusals against the keep rules", () => {
  test("every ending in every sentence is built and read; nothing new is one line with the counts", () => {
    // 1 storage sentence, and 2 sentences x (4 endings + the same 4 in an earlier test); no rule takes the second sentence
    expect(cascadeEndingLines(PLAIN, PLAIN)).toEqual([
      "cascade refusals: 17 texts built from al-runner's source, 8 that no keep rule takes, 0 of them new (current's source has the others too; R1539)",
    ]);
  });

  const NAP = {
    sentences: sentences(),
    endings: endings("\n    Nap,", '\n            NotKept::Nap => "a Sleep() of any length",'),
  };
  test("a new ending that no rule takes is named in each sentence; one that current has too is only counted", () => {
    const lines = cascadeEndingLines(NAP, PLAIN);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toStartWith(
      "NEW UNKEPT cascade refusal: an earlier test of this codeunit, T2",
    );
    expect(lines[0]).toEndWith("no cell has a Sleep() of any length");
    expect(lines[4]).toContain("12 that no keep rule takes, 4 of them new");
    expect(cascadeEndingLines(NAP, NAP)).toEqual([
      expect.stringContaining("12 that no keep rule takes, 0 of them new"),
    ]);
  });

  test("a current that cannot be read hides nothing", () => {
    const lines = cascadeEndingLines(NAP, { sentences: "", endings: "" });
    expect(lines).toHaveLength(13);
    expect(lines[12]).toContain("current's source was not read, so each is printed: Error: read 0");
  });

  // Red: build the texts from a copy of the sentences instead of the source's own.
  test("a reworded sentence is unkept too, with every ending", () => {
    const reworded = { ...PLAIN, sentences: sentences("how the rollback of TestIsolation") };
    expect(cascadeEndingLines(reworded, PLAIN)).toHaveLength(9);
  });

  // Red: drop a throw: the check would then say 0 unkept about a source it did not read.
  test("a source of another shape throws and says what was not read", () => {
    const read = (s: string, e: string) => () =>
      cascadeEndingLines({ sentences: s, endings: e }, PLAIN);
    expect(read(sentences(), "enum Renamed {\n    Report,\n}")).toThrow("read 0 endings");
    expect(read(sentences(), endings("\n    Nap,"))).toThrow("without a text for: Nap");
    expect(read("", endings())).toThrow("read 0 sentence(s)");
    // An arm, a sentence or the rest of a text that the patterns skip must not pass as "0 new".
    const guard = '\n            NotKept::Report if self.nested() => "a (hidden) run",';
    expect(read(sentences(), endings("", guard))).toThrow("read 3 text(s) of 4 arms");
    const quote = '\n            NotKept::Nap => "a \\"(hidden)\\" run",';
    expect(read(sentences(), endings("\n    Nap,", quote))).toThrow("cut at an escaped quote");
    const third = `"an earlier test of this codeunit altered number sequence '{}'; no cell has {}"`;
    expect(read(sentences() + third, endings())).toThrow("read 3 sentence(s) of 4");
    expect(
      read(sentences(), endings("\n    Nap,", '\n            NotKept::Nap => "a {thing}",')),
    ).toThrow("a placeholder this check does not know");
  });
});
