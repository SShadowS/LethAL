import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type BuildInputs,
  alcVersionIn,
  alcVersionOf,
  appFilesChange,
  buildInputsRefusal,
  lethalFiles,
  lethalIdentity,
  lethalSourceSha256,
  lethalUnchanged,
  parseBuildInputs,
  sameAppFiles,
} from "../src/build-inputs";
import { removeScratchDir } from "./helpers/scratch";

const ROOT = join(import.meta.dir, "..", "..", "..");
const KEY = `${process.platform}-${process.arch}`;
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) removeScratchDir(r);
});

describe("R1523: which LethAL a run was measured by", () => {
  const PARTS = {
    "packages/engine/src/a.ts": "export const a = 1;",
    "packages/engine/src/deep/data.json": "[1]",
    [`packages/engine/vendor/native/lethal-parser.${KEY}.node`]: "native",
    "packages/engine/vendor/tree-sitter-al.wasm": "wasm",
    "packages/empty/README.md": "no src folder",
    "bun.lock": "lock",
    "package.json": "{}",
  };
  const tree = (over: Readonly<Record<string, string>> = {}): string => {
    const root = mkdtempSync(join(tmpdir(), "lethal-identity-"));
    roots.push(root);
    for (const [f, text] of Object.entries({ ...PARTS, ...over })) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), text);
    }
    return root;
  };
  const base = lethalSourceSha256(tree(), KEY);

  test("the same files in another folder are the same LethAL", () => {
    expect(lethalSourceSha256(tree(), KEY)).toBe(base);
  });

  test("one byte in any part, or one more source file, is another", () => {
    const counted = Object.keys(PARTS).filter((f) => !f.endsWith("README.md"));
    expect(lethalFiles(tree(), KEY)).toEqual(counted.sort());
    for (const f of counted)
      expect(lethalSourceSha256(tree({ [f]: `${PARTS[f as keyof typeof PARTS]} ` }), KEY)).not.toBe(
        base,
      );
    expect(lethalSourceSha256(tree({ "packages/engine/src/b.ts": "" }), KEY)).not.toBe(base);
  });

  test("a missing part is not a hash of the rest: it throws", () => {
    const root = tree();
    rmSync(join(root, "bun.lock"));
    expect(() => lethalSourceSha256(root, KEY)).toThrow();
  });

  test("this LethAL is known, and unchanged", () => {
    expect(lethalIdentity()).toMatch(/^[0-9a-f]{64}$/);
    expect(lethalIdentity()).toBe(lethalSourceSha256(ROOT, KEY));
    expect(lethalUnchanged()).toBe(true);
  });

  // A source that reads a repository file outside the list would let that file change a verdict unseen.
  test("no source imports a file outside the list", () => {
    const listed = new Set(lethalFiles(ROOT, KEY));
    // `campaign freeze` and `campaign compare` read two finished reports; no verdict is made there.
    const known = /^packages\/runner\/itest\/(baseline-guard|mutant-equality)$/;
    const outside: string[] = [];
    for (const f of listed) {
      if (!f.endsWith(".ts") || f.endsWith(".test.ts")) continue;
      const text = readFileSync(join(ROOT, f), "utf8");
      for (const m of text.matchAll(/(?:from|import|require\()\s*\(?["'](\.{1,2}\/[^"']+)["']/g)) {
        const to = join(dirname(f), m[1] ?? "").replaceAll("\\", "/");
        if (!known.test(to) && ![to, `${to}.ts`, `${to}/index.ts`].some((c) => listed.has(c)))
          outside.push(`${f} -> ${to}`);
      }
    }
    expect(outside).toEqual([]);
  });
});

describe("R1523: buildInputsRefusal", () => {
  const now: BuildInputs = {
    lethal: "a".repeat(64),
    appFiles: {},
    ownFiles: [],
    mutantTimeoutMs: 1,
  };
  const part = (was: BuildInputs | null, to: BuildInputs = now) =>
    buildInputsRefusal(7, was, to)?.part;

  test("equal inputs lend; a part no backend names is no difference", () => {
    expect(part(now)).toBeUndefined();
    const all = { ...now, alc: "18.1", clientDriver: "d" };
    expect(part(all, all)).toBeUndefined();
  });

  test("unknown equals nothing, unknown included", () => {
    expect(part(null)).toBe("lethal");
    expect(part({ ...now, lethal: null }, { ...now, lethal: null })).toBe("lethal");
    expect(part({ ...now, alc: null }, { ...now, alc: null })).toBe("alc");
    expect(part(now, { ...now, alc: "18.1" })).toBe("alc");
    expect(part({ ...now, clientDriver: "d" })).toBe("clientDriver");
  });

  test("the compiler is named only when it is the only difference: it does not stop a run", () => {
    const was = { ...now, alc: "18.1", clientDriver: "d1" };
    const to = { ...now, alc: "18.2", clientDriver: "d2" };
    expect(part(was, to)).toBe("clientDriver");
    expect(part({ ...was, lethal: "b".repeat(64) }, to)).toBe("lethal");
  });

  test("the app's files and the time limit are not refused here", () => {
    expect(part({ ...now, appFiles: { "a.txt": "1" }, mutantTimeoutMs: 2 })).toBeUndefined();
  });
});

describe("R1523: the app's other files", () => {
  const side = (appFiles: BuildInputs["appFiles"], ownFiles: readonly string[] = []) => ({
    appFiles,
    ownFiles,
  });
  test("changed, added and removed files are named; both runs' own files are left out", () => {
    const was = side({ "a.txt": "1", "b.txt": "1", "old.json": "1" }, ["old.json"]);
    const now = side({ "a.txt": "2", "c.txt": "1", "new.json": "1" }, ["new.json"]);
    expect([...(appFilesChange(was, now) ?? [])].sort()).toEqual([
      "a.txt (changed)",
      "b.txt (removed)",
      "c.txt (added)",
    ]);
    expect(sameAppFiles(was, was)).toBe(true);
  });
  test("not known is never the same", () => {
    expect(appFilesChange(side(null), side(null))).toBeUndefined();
    expect(sameAppFiles(side(null), side(null))).toBe(false);
    expect(sameAppFiles(null, side({}))).toBe(false);
  });
});

describe("R1523: the compiler's version", () => {
  const banner = "Microsoft (R) AL Compiler version 18.1.43.24897\nCopyright (C) Microsoft\n";
  test("read from the banner on either stream", () => {
    expect(alcVersionIn({ stdout: banner, stderr: "" })).toBe("18.1.43.24897");
    expect(alcVersionIn({ stdout: "", stderr: banner })).toBe("18.1.43.24897");
  });
  test("no banner, or a compiler that does not start, is not known", async () => {
    const says = (stdout: string) => async () => ({ stdout, stderr: "", exitCode: 0 });
    expect(await alcVersionOf("alc", says(banner))).toBe("18.1.43.24897");
    expect(await alcVersionOf("alc", says("hello"))).toBeNull();
    expect(
      await alcVersionOf("alc", async () => {
        throw new Error("no such file");
      }),
    ).toBeNull();
  });
});

describe("R1523: the stored value", () => {
  test("round trip; NULL is not recorded; anything malformed throws", () => {
    const v: BuildInputs = {
      lethal: null,
      alc: null,
      appFiles: { "a.txt": "1" },
      ownFiles: [],
      mutantTimeoutMs: 5,
    };
    expect(parseBuildInputs(JSON.stringify(v), 1)).toEqual(v);
    expect(parseBuildInputs(null, 1)).toBeNull();
    for (const bad of ["", "{}", "null", JSON.stringify({ ...v, lethal: 1 })])
      expect(() => parseBuildInputs(bad, 1)).toThrow("corrupt");
  });
});
