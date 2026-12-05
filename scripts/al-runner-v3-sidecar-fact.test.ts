// PR-676: the policy pin of the sidecar-channel fact. `gh` is a stub; nothing leaves the process.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanIsoStore, policyOf } from "./al-runner-v3-sidecar-fact";

const SHA = "21bf09015b108bbdcf6dba89b1a365a56ad7b32d";

describe("PR-676: policyOf", () => {
  test("reads the blob sha of policy.txt at the version line's commit", () => {
    const asked: string[][] = [];
    const p = policyOf("al-runner 3.0.0-alpha.13+edge (2dc353892)", (args) => {
      asked.push(args);
      return `${SHA}\n`;
    });
    expect(p).toEqual({ commit: "2dc353892", blobSha: SHA });
    expect(asked[0]?.[1]).toBe(
      "repos/aldevtools/BusinessCentral.AL.Runner/contents/crates/al-vm/src/dotnet/policy.txt?ref=2dc353892",
    );
  });

  // Red: drop the sha shape check (an error page would be recorded as the policy's sha).
  test("an answer that is not a sha, a throw, or no commit: an error, never a sha", () => {
    expect("error" in policyOf("x (2dc353892)", () => '{"message":"Not Found"}')).toBe(true);
    expect(
      "error" in
        policyOf("x (2dc353892)", () => {
          throw new Error("gh: HTTP 404");
        }),
    ).toBe(true);
    expect("error" in policyOf("al-runner 3.0.0", () => SHA)).toBe(true);
  });
});

describe("PR-676: cleanIsoStore", () => {
  // Red: delete by a prefix or the parent folder (the neighbours would go too), or stop at the first level (a store's
  // LETHAL-PSC sits several folders down, so a leftover would read as a carry in the next run).
  test("deletes every LETHAL-PSC folder under <data home>/IsolatedStorage and nothing else", async () => {
    const home = await mkdtemp(join(tmpdir(), "pr676-iso-"));
    try {
      const deep = join(home, "IsolatedStorage", "a1", "b2", "Url.x", "AssemFiles");
      await mkdir(join(deep, "LETHAL-PSC"), { recursive: true });
      await writeFile(join(deep, "LETHAL-PSC", "MUT-A"), "");
      await mkdir(join(deep, "LETHAL-PSC-other"), { recursive: true });
      await writeFile(join(deep, "keep.txt"), "x");
      await mkdir(join(home, "LETHAL-PSC"), { recursive: true });
      expect(await cleanIsoStore(home)).toEqual([join(deep, "LETHAL-PSC")]);
      expect(existsSync(join(deep, "LETHAL-PSC"))).toBe(false);
      expect(existsSync(join(deep, "LETHAL-PSC-other"))).toBe(true);
      expect(existsSync(join(deep, "keep.txt"))).toBe(true);
      expect(existsSync(join(home, "LETHAL-PSC"))).toBe(true);
      expect(await cleanIsoStore(join(home, "missing"))).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
