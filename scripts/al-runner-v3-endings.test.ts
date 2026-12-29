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
    // 1 storage sentence, and 2 sentences x (3 endings + the same 3 in an earlier test); no rule takes the second sentence
    expect(cascadeEndingLines(PLAIN, PLAIN)).toEqual([
      "cascade refusals: 13 texts built from al-runner's source, 6 that no keep rule takes, 0 of them new (current's source has the others too; R1539)",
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
    expect(lines[4]).toContain("10 that no keep rule takes, 4 of them new");
    expect(cascadeEndingLines(NAP, NAP)).toEqual([
      expect.stringContaining("10 that no keep rule takes, 0 of them new"),
    ]);
  });

  test("a current that cannot be read hides nothing", () => {
    const lines = cascadeEndingLines(NAP, { sentences: "", endings: "" });
    expect(lines).toHaveLength(11);
    expect(lines[10]).toContain("current's source was not read, so each is printed: Error: read 0");
  });

  // Red: build the texts from a copy of the sentences instead of the source's own.
  test("a reworded sentence is unkept too, with every ending", () => {
    const reworded = { ...PLAIN, sentences: sentences("how the rollback of TestIsolation") };
    expect(cascadeEndingLines(reworded, PLAIN)).toHaveLength(7);
  });

  // Red: drop a throw: the check would then say 0 unkept about a source it did not read.
  test("a source of another shape throws and says what was not read", () => {
    const read = (s: string, e: string) => () =>
      cascadeEndingLines({ sentences: s, endings: e }, PLAIN);
    expect(read(sentences(), "enum Renamed {\n    Report,\n}")).toThrow("read 0 endings");
    expect(read(sentences(), endings("\n    Nap,"))).toThrow("without a text for: Nap");
    expect(read("", endings())).toThrow("read 0 sentence(s)");
    expect(
      read(sentences(), endings("\n    Nap,", '\n            NotKept::Nap => "a {thing}",')),
    ).toThrow("a placeholder this check does not know");
  });
});
