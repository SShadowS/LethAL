/**
 * R1586: the builds that `current` was moved BACK from (`al-runner-v3-update.ts --back`), one JSON line each in
 * `<root>/left-builds.jsonl`. Lines are only added. While one mark is open, every candidate is held: the build that was
 * left had passed its gate, so the gate does not see why it was left, and a newer build would bring the fault back unseen.
 * `--forward-again <commit>` adds the line that closes a mark.
 */
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const LEFT_BUILDS_FILE = "left-builds.jsonl";

/** Why, on whose word (the id of a kraken question) and when. */
export interface Word {
  readonly reason: string;
  readonly answer: string;
  readonly at: string;
}

export interface LeftBuild extends Word {
  /** The build that was left: its version line, commit and binary. */
  readonly version: string;
  readonly left: string;
  readonly binarySha256: string;
  /** The folder of the build gone back to. */
  readonly to: string;
}

/** The marks that are still open, oldest first. Throws on a line it cannot read: a broken file must never read as "none". */
export async function openMarks(root: string): Promise<LeftBuild[]> {
  const file = join(root, LEFT_BUILDS_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return [];
    throw err;
  }
  const open = new Map<string, LeftBuild>();
  for (const [i, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    let e: Partial<Record<string, unknown>> | null;
    try {
      e = JSON.parse(line);
    } catch {
      throw new Error(`${file} line ${i + 1} is not JSON`);
    }
    const has = (...keys: string[]) => keys.every((k) => typeof e?.[k] === "string" && e[k] !== "");
    if (has("closes", "reason", "answer", "at") && open.delete(String(e?.closes))) continue;
    if (!has("left", "version", "binarySha256", "to", "reason", "answer", "at"))
      throw new Error(`${file} line ${i + 1} is neither a left build nor the close of an open one`);
    open.set(String(e?.left), e as unknown as LeftBuild);
  }
  return [...open.values()];
}

/** Adds one line, by a new file renamed over the old one: a write that stops half way leaves the old list whole. The caller
 * holds the gate lock, so there is one writer. */
export async function addMark(
  root: string,
  line: LeftBuild | ({ readonly closes: string } & Word),
): Promise<void> {
  const file = join(root, LEFT_BUILDS_FILE);
  const old = existsSync(file) ? await readFile(file, "utf8") : "";
  const gap = old === "" || old.endsWith("\n") ? "" : "\n"; // a list repaired by hand can lack its last newline
  await writeFile(`${file}.tmp`, `${old}${gap}${JSON.stringify(line)}\n`);
  await rename(`${file}.tmp`, file);
}

/** One mark, for a log line. */
export const markText = (m: LeftBuild): string =>
  `${m.left} was left on ${m.at} for ${m.to} (${m.reason}; ${m.answer})`;
