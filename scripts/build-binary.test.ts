// R834: build:binary refuses a target whose native parser addon is missing.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localBindingSourceSha256 } from "../packages/engine/src/ast/native-parser";
import {
  COMPILE_ENTRIES,
  NativeAddonMissingError,
  NativeAddonStaleError,
  requireNativeAddon,
} from "./build-binary";

describe("PR-292: every worker thread is a compile entry point", () => {
  test('each `new Worker(new URL("./x", import.meta.url))` in the runner\'s sources is in COMPILE_ENTRIES', () => {
    const src = join(import.meta.dir, "..", "packages", "runner", "src");
    const workers: string[] = [];
    for (const f of readdirSync(src)) {
      if (!f.endsWith(".ts")) continue;
      const text = readFileSync(join(src, f), "utf8");
      for (const m of text.matchAll(
        /new Worker\(\s*new URL\(\s*"\.\/([^"]+)"\s*,\s*import\.meta\.url\s*\)/g,
      )) {
        if (m[1] !== undefined) workers.push(join(src, m[1]));
      }
    }
    expect(workers.length).toBeGreaterThan(0); // the scan finds the bound-print worker, so it is not passing empty
    for (const w of workers) expect(COMPILE_ENTRIES).toContain(w);
  });
});

describe("requireNativeAddon", () => {
  test("a missing addon throws the typed error, naming the install and the build command", () => {
    const dir = mkdtempSync(join(tmpdir(), "lethal-addon-"));
    try {
      let err: unknown;
      try {
        requireNativeAddon({ nativeKey: "linux-x64" }, dir);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(NativeAddonMissingError);
      const msg = (err as Error).message;
      expect(msg).toContain("lethal-parser.linux-x64.node");
      expect(msg).toContain("bun scripts/build-native-parser.ts");
      expect(msg).toContain("clang/LLVM 23.1.2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const CRATE = join(import.meta.dir, "..", "packages", "engine", "native");
  const provenanceOf = (addon: string, bindingSourceSha256 = localBindingSourceSha256(CRATE)) =>
    JSON.stringify({
      sha256: new Bun.CryptoHasher("sha256").update(addon).digest("hex"),
      nativeInfo: { bindingSourceSha256 },
    });
  /** The addon's bytes are "x"; `provenance` undefined: the file is missing. */
  const withAddon = (provenance: string | undefined, check: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "lethal-addon-"));
    try {
      const base = join(dir, "lethal-parser.linux-x64");
      writeFileSync(`${base}.node`, "x");
      if (provenance !== undefined) writeFileSync(`${base}.provenance.json`, provenance);
      check(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("a present addon passes, and only its own key counts", () => {
    withAddon(provenanceOf("x"), (dir) => {
      expect(() => requireNativeAddon({ nativeKey: "linux-x64" }, dir)).not.toThrow();
      expect(() => requireNativeAddon({ nativeKey: "win32-x64" }, dir)).toThrow(
        NativeAddonMissingError,
      );
    });
  });

  // R1574: the binary carries the hash of today's crate, so it must hold the parser built from it.
  test.each([
    ["built from an older crate", provenanceOf("x", "0".repeat(64)), "built from other sources"],
    ["replaced without its provenance", provenanceOf("y"), "describes another file"],
    ["without provenance", undefined, "cannot be read"],
    ["with a cut-off provenance", '{"sha256": "', "cannot be read"],
    ["with an empty provenance", "null", "describes another file"],
  ])("an addon %s is refused, with the way on", (_what, provenance, why) => {
    withAddon(provenance, (dir) => {
      const go = () => requireNativeAddon({ nativeKey: "linux-x64" }, dir);
      expect(go).toThrow(NativeAddonStaleError);
      expect(go).toThrow(why);
      expect(go).toThrow("Run `bun scripts/build-native-parser.ts`");
    });
  });
});
