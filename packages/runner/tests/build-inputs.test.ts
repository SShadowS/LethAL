import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LETHAL_VERSION } from "../src/build-info";
import {
  type BuildInputs,
  alcVersionIn,
  alcVersionOf,
  appFilesChange,
  buildInputsRefusal,
  commitOf,
  lethalFiles,
  lethalSourceSha256,
  lethalVerdictSha256,
  ownLethal,
  ownLethalBuild,
  parseBuildInputs,
  sameAppFiles,
  watchLethal,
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
  const OLD = new Date("2025-01-01T00:00:00Z");
  const tree = (over: Readonly<Record<string, string>> = {}): string => {
    const root = mkdtempSync(join(tmpdir(), "lethal-identity-"));
    roots.push(root);
    for (const [f, text] of Object.entries({ ...PARTS, ...over })) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), text);
      // Written long before the run, as a real LethAL is. Windows gives two writes in the same moment the same time, so a
      // rewrite straight after this one would not show (CI 52451239829).
      utimesSync(join(root, f), OLD, OLD);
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

  test("a source that is a link counts by its content; a broken link is not left out: it throws", () => {
    const root = tree();
    const link = join(root, "packages/engine/src/link.ts");
    symlinkSync(join(root, "package.json"), link);
    expect(lethalSourceSha256(root, KEY)).toBe(
      lethalSourceSha256(tree({ "packages/engine/src/link.ts": "{}" }), KEY),
    );
    rmSync(link);
    symlinkSync(join(root, "gone.ts"), link);
    expect(() => lethalSourceSha256(root, KEY)).toThrow();
  });

  test("this LethAL is known, and unchanged", () => {
    expect(ownLethal().sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ownLethal().sha256).toBe(lethalSourceSha256(ROOT, KEY));
    expect(ownLethal().unchanged()).toBe(true);
  });

  test("a file edited later is seen, also at the same size; the same text written again is no change", () => {
    const root = tree();
    const watch = watchLethal(root, KEY);
    expect(watch.sha256).toBe(base);
    expect(watch.unchanged()).toBe(true);
    const file = join(root, "packages/engine/src/a.ts");
    writeFileSync(file, "export const a = 2;");
    expect(watch.unchanged()).toBe(false);
    writeFileSync(file, PARTS["packages/engine/src/a.ts"]);
    expect(watch.unchanged()).toBe(true);
    rmSync(file);
    expect(watch.unchanged()).toBe(false);
  });

  test("one that cannot be read is never unchanged", () => {
    const watch = watchLethal(join(tmpdir(), "no-such-lethal"), KEY);
    expect(watch.sha256).toBeNull();
    expect(watch.unchanged()).toBe(false);
  });

  describe("R1574: the hash a report carries", () => {
    const CRATE = Object.fromEntries(
      ["Cargo.toml", "Cargo.lock", "build.rs", "src/lib.rs"].map((f) => [
        `packages/engine/native/${f}`,
        `${f}\nsecond line\n`,
      ]),
    );
    const all: Readonly<Record<string, string>> = { ...PARTS, ...CRATE };
    const hash = (over: Readonly<Record<string, string>> = {}) =>
      lethalVerdictSha256(tree({ ...CRATE, ...over }));
    const was = hash();
    const addon = `packages/engine/vendor/native/lethal-parser.${KEY}.node`;
    const notCounted = [addon, "packages/empty/README.md", "package.json"];

    test("one byte in any part that can reach a verdict, or one more source file, is another", () => {
      for (const f of Object.keys(all).filter((x) => !notCounted.includes(x)))
        expect(hash({ [f]: `${all[f]} ` }), f).not.toBe(was);
      expect(hash({ "packages/engine/src/b.ts": "" })).not.toBe(was);
    });

    test("another platform's addon, docs, tests, scripts and package.json are the same LethAL", () => {
      for (const f of notCounted) expect(hash({ [f]: "other" }), f).toBe(was);
      for (const f of [
        "docs/a.md",
        "scripts/a.ts",
        "packages/engine/tests/a.test.ts",
        "packages/engine/src/a.test.ts",
        "packages/engine/src/.DS_Store",
      ])
        expect(hash({ [f]: "new" }), f).toBe(was);
      const root = tree(CRATE);
      rmSync(join(root, addon));
      expect(lethalVerdictSha256(root)).toBe(was);
    });

    test("a checkout with CRLF line ends is the same; the binary grammar is read as it is", () => {
      const lf = { "packages/engine/src/a.ts": "a\nb\n", "bun.lock": "x\ny\n" };
      const crlf = Object.fromEntries(
        Object.entries({ ...CRATE, ...lf }).map(([f, t]) => [f, t.replaceAll("\n", "\r\n")]),
      );
      expect(hash(crlf)).toBe(hash(lf));
      expect(hash({ "packages/engine/vendor/tree-sitter-al.wasm": "wa\rsm" })).not.toBe(was);
    });

    test("a missing part throws", () => {
      for (const f of ["bun.lock", "packages/engine/native/src/lib.rs"]) {
        const root = tree(CRATE);
        rmSync(join(root, f));
        expect(() => lethalVerdictSha256(root), f).toThrow();
      }
    });

    test("this LethAL is known", () => {
      expect(ownLethalBuild()).toMatchObject({
        version: LETHAL_VERSION,
        sourceSha256: lethalVerdictSha256(ROOT),
      });
    });

    // The hash reads only these two kinds: a source of a third kind would change verdicts unseen.
    test("every source of LethAL is a .ts or a .json file", () => {
      const src = lethalFiles(ROOT, KEY).filter((f) => /^packages\/[^/]+\/src\//.test(f));
      expect(src.length).toBeGreaterThan(200);
      const tracked = Bun.spawnSync(["git", "ls-files", "packages"], { cwd: ROOT });
      const names = new Set(tracked.stdout.toString().split("\n"));
      expect(names.size).toBeGreaterThan(200);
      expect(src.filter((f) => names.has(f) && !/\.(ts|json)$/.test(f))).toEqual([]);
    });

    test("the commit is this checkout's own, also inside a git hook of another project", () => {
      // The suite itself can run in a push hook: with its GIT_DIR these commands would write to the real repository.
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_")),
      );
      const git = (cwd: string, ...args: string[]): string => {
        const r = Bun.spawnSync(["git", ...args], { cwd, env });
        expect(r.exitCode, r.stderr.toString()).toBe(0);
        return r.stdout.toString().trim();
      };
      const repo = (text: string): string => {
        const root = tree({ "bun.lock": text });
        git(root, "init", "-q");
        git(root, "add", "-A");
        git(
          root,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-q",
          "-m",
          text,
        );
        return root;
      };
      const mine = repo("mine");
      const other = repo("other");
      const was9 = git(mine, "rev-parse", "HEAD").slice(0, 9);
      expect(commitOf(mine)).toBe(was9);
      expect(commitOf(mine, { ...env, GIT_DIR: join(other, ".git") })).toBe(was9);
      writeFileSync(join(mine, "bun.lock"), "changed");
      expect(commitOf(mine)).toBe(`${was9}-dirty`);
      expect(commitOf(tree())).toBeUndefined();
    });

    // A stamp that is not passed fails quietly: a binary would report "not known", and every report it makes is refused.
    test("the binary build passes every build stamp the sources declare", () => {
      const declared = lethalFiles(ROOT, KEY)
        .filter((f) => f.endsWith(".ts"))
        .flatMap((f) => [
          ...readFileSync(join(ROOT, f), "utf8").matchAll(/^declare const (__LETHAL_\w+__)/gm),
        ])
        .map((m) => m[1]);
      expect(declared).toContain("__LETHAL_VERDICT_SHA256__");
      const build = readFileSync(join(ROOT, "scripts/build-binary.ts"), "utf8");
      expect(declared.filter((d) => !build.includes(`--define=${d}=`))).toEqual([]);
    });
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
    mutantTimeoutMs: 1,
  };
  const part = (was: BuildInputs | null, to: BuildInputs = now) =>
    buildInputsRefusal(7, was, to)?.part;

  test("equal inputs lend; a part no backend names is no difference", () => {
    expect(part(now)).toBeUndefined();
    const all = { ...now, alc: "18.1", clientDriver: "d", company: "A" };
    expect(part(all, all)).toBeUndefined();
  });

  test("R1546: another company stops a resume and names both; one not recorded, or not known, is another", () => {
    const [a, b] = [
      { ...now, company: "A" },
      { ...now, company: "B" },
    ];
    const other = buildInputsRefusal(7, a, b);
    expect(other).toMatchObject({ part: "company", goesOn: false });
    expect(other?.why).toContain('its company: "A", now "B"');
    expect(other?.wayBack).toContain(
      'set "bcdev.company" in the config to "A" and pass --resume-run 7',
    );
    const unrecorded = buildInputsRefusal(7, now, b);
    expect(unrecorded).toMatchObject({ part: "company", goesOn: false });
    expect(unrecorded?.why).toContain('its company: not recorded, now "B"');
    expect(unrecorded?.wayBack).not.toContain("bcdev.company");
    for (const r of [other, unrecorded])
      expect(r?.wayBack).toContain("can be resumed by its number (--resume-run <id>)");
    expect(part({ ...now, company: null }, { ...now, company: null })).toBe("company");
    // Named before a part that a session goes on after.
    expect(part({ ...a, alc: "18.1" }, { ...b, alc: "18.2" })).toBe("company");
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

  test("a way back is named only where there is one", () => {
    const back = (was: BuildInputs | null, to: BuildInputs = now) =>
      buildInputsRefusal(7, was, to)?.wayBack;
    expect(back(null)).toContain("with the LethAL that made it (--resume-run 7)");
    expect(back({ ...now, lethal: "b".repeat(64) })).toContain("--resume-run 7");
    expect(back({ ...now, lethal: null })).toBeUndefined(); // it changed during that run: no LethAL made all of it
    expect(back({ ...now, alc: "18.1" }, { ...now, alc: "18.2" })).toContain("AL compiler 18.1");
    expect(back({ ...now, alc: null }, { ...now, alc: "18.2" })).toBeUndefined();
    expect(back({ ...now, clientDriver: "d" })).toContain("the client driver it used");
    expect(back({ ...now, clientDriver: null }, { ...now, clientDriver: "d" })).toBeUndefined();
  });

  test("the app's files and the time limit are not refused here", () => {
    expect(part({ ...now, appFiles: { "a.txt": "1" }, mutantTimeoutMs: 2 })).toBeUndefined();
  });
});

describe("R1523: the app's other files", () => {
  const side = (appFiles: BuildInputs["appFiles"]) => ({ appFiles });
  test("changed, added and removed files are named", () => {
    const was = side({ "a.txt": "1", "b.txt": "1" });
    const now = side({ "a.txt": "2", "c.txt": "1" });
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
      mutantTimeoutMs: 5,
    };
    expect(parseBuildInputs(JSON.stringify(v), 1)).toEqual(v);
    expect(parseBuildInputs(null, 1)).toBeNull();
    for (const bad of ["", "{}", "null", JSON.stringify({ ...v, lethal: 1 })])
      expect(() => parseBuildInputs(bad, 1)).toThrow("corrupt");
  });
});
