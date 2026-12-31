// R1442: a text that a user sees names no server, host or folder of ours. Reads packages/runner/src with its comments left out.
// A file that only our own setup and gates print is listed with its reason.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "..", "src");
// `BC1..40` are preprocessor symbols, not a server.
const OURS = /\bbc[1-6]\b(?!\.\.)|\bserver1\b|\bdocker1\b|Cronus28\d*|\bkraken\b|\/coord\//i;
const ONLY_OURS: Record<string, string> = {
  "bc-host.ts": "the BC on Linux hosts of our own gates and setup script",
  "sleep-log.ts": "the default path of our host's suspend log; no message",
  "al-runner-v3-pins.ts": "evidence notes of the gate's pins",
  "al-runner-v3-service-file.ts": "the kept BC file of the gate's legs SC and EM (R1581); only their scripts use it",
};

/** The lines that name one of them, after Bun's transpiler has dropped the comments. */
const named = (source: string): string[] =>
  new Bun.Transpiler({ loader: "ts" })
    .transformSync(source)
    .split("\n")
    .filter((l) => OURS.test(l));

test("the scan reads strings and templates, and no comment", () => {
  const source =
    "// bc1\n/** server1 */\nexport const a = 'on bc2';\nexport const b = `x ${a} server1 ${a}`; // bc3\n";
  expect(named(source)).toHaveLength(2);
});

test("R1442: no text in src names one of our servers, hosts or folders", () => {
  const hits: string[] = [];
  for (const f of new Bun.Glob("**/*.ts").scanSync({ cwd: SRC })) {
    if (f.endsWith(".test.ts") || f in ONLY_OURS) continue;
    for (const l of named(readFileSync(join(SRC, f), "utf8"))) hits.push(`${f}: ${l.trim()}`);
  }
  expect(hits).toEqual([]);
});
