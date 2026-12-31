import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  onlyAloneNoteOf,
  refusedNearbyNoteOf,
  refusedReachedNoteOf,
} from "../src/al-runner-v3-backend";
import { SURVIVOR_MARKS, UNSURE, marksIn, survivorDoubt } from "../src/survivor-doubt";

const SRC = join(import.meta.dir, "../src");

test("R1553: every mark in the source is decided: `unsure`, `beside` or `none`", () => {
  const found = new Set(
    readdirSync(SRC)
      .filter((f) => f.endsWith(".ts") && f !== "survivor-doubt.ts")
      .flatMap((f) => marksIn(readFileSync(join(SRC, f), "utf8"))),
  );
  // Red here: a new mark. Does it say that a survivor may be false (`unsure`), or only stand beside it?
  expect([...found].sort()).toEqual(Object.keys(SURVIVOR_MARKS).sort());
});

describe("survivorDoubt", () => {
  test("no note, a note without a mark, a mark that says nothing against a survivor", () => {
    for (const note of [undefined, "some text", "[singleinstance-carry-walked] survived"])
      expect(survivorDoubt(note)).toBeUndefined();
  });
  test.each([
    onlyAloneNoteOf(["C.T"]),
    `${refusedReachedNoteOf(["C.T"])} [v3-echo-only-cut] a covering test's pass`,
    `[v3-nobody-decided-this] x ${refusedReachedNoteOf(["C.T"])}`,
    "[v3-refused-reader-before-covering] C.T ran before",
    "[v3-echo-only-cut] a covering test's pass",
    "[singleinstance-carry-unobservable] survived",
    "[singleinstance-carry-walk-failed: skipped]",
    "[v3-nobody-decided-this] x",
  ])("no answer: %s", (note) => {
    expect(survivorDoubt(note)).toEqual({ why: `${UNSURE}${note}` });
  });
  test("R1570: a refused test that reaches it, and no other mark against it: the caller may still answer", () => {
    const reached = refusedReachedNoteOf(["C.T"]);
    for (const note of [
      reached,
      `${refusedNearbyNoteOf(["C.T"])} ${reached}`,
      `[singleinstance-carry-walked] ${reached}`,
    ])
      expect(survivorDoubt(note)).toEqual({ why: `${UNSURE}${note}`, reached: note });
  });
  test("a refused test nearby stands beside the answer, and does not hide a stronger mark", () => {
    const near = refusedNearbyNoteOf(["C.T"]);
    expect(survivorDoubt(near)).toEqual({ beside: near });
    const both = `${near} ${onlyAloneNoteOf(["C.T"])}`;
    expect(survivorDoubt(both)).toEqual({ why: `${UNSURE}${both}` });
  });
});
