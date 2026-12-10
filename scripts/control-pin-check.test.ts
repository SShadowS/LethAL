import { describe, expect, test } from "bun:test";
import type { ExtensionRow } from "./bc-app-content.ts";
import { judge, main, parseArgs } from "./control-pin-check.ts";

const row = (version: string, isInstalled = true): ExtensionRow => {
  const [a, b, c, d] = version.split(".").map(Number);
  return {
    packageId: `p-${version}`,
    displayName: "LethAL Control",
    isInstalled,
    versionMajor: a ?? 0,
    versionMinor: b ?? 0,
    versionBuild: c ?? 0,
    versionRevision: d ?? 0,
  };
};

describe("PR-738: control-pin-check", () => {
  test("ok only for exactly one installed row at the pin's version", () => {
    expect(judge([row("1.0.0.29")], "pr309")).toBeUndefined();
    // A published-but-uninstalled older copy beside the installed one is fine.
    expect(judge([row("1.0.0.29"), row("1.0.0.23", false)], "pr309")).toBeUndefined();
  });

  test("refuses the current build, nothing, an uninstalled pin, and two installed rows, each by name", () => {
    expect(judge([row("1.0.0.34")], "pr309")).toBe(
      "LethAL Control 1.0.0.34 is installed; pin pr309 needs 1.0.0.29",
    );
    expect(judge([], "pr309")).toBe(
      "0 installed rows of LethAL Control (none); want exactly one at 1.0.0.29",
    );
    expect(judge([row("1.0.0.29", false)], "pr309")).toBe(
      "0 installed rows of LethAL Control (1.0.0.29); want exactly one at 1.0.0.29",
    );
    expect(judge([row("1.0.0.29"), row("1.0.0.34")], "pr309")).toMatch(/^2 installed rows/);
  });

  test("usage: a known server and a known pin, nothing else", () => {
    expect(parseArgs(["--server", "bc4", "--want", "pr309"])).toEqual({
      server: "bc4",
      want: "pr309",
    });
    expect(() => parseArgs(["--server", "bc9", "--want", "pr309"])).toThrow(/usage/);
    expect(() => parseArgs(["--server", "bc4", "--want", "pr590"])).toThrow(/usage/);
    expect(() => parseArgs(["--server", "bc4"])).toThrow(/usage/);
    expect(() => parseArgs(["--server", "bc4", "--want", "pr309", "--fix"])).toThrow(
      /unknown argument/,
    );
  });

  test("exit codes: 0 on the pin, 1 on another build or a failed read, 2 on usage; it reads the named server", async () => {
    const out: string[] = [];
    const asked: string[] = [];
    const reader = (rows: ExtensionRow[]) => async (s: string) => {
      asked.push(s);
      return rows;
    };
    const p = (s: string) => out.push(s);
    expect(await main(["--server", "bc4", "--want", "pr309"], reader([row("1.0.0.29")]), p)).toBe(
      0,
    );
    expect(await main(["--server", "bc5", "--want", "pr309"], reader([row("1.0.0.34")]), p)).toBe(
      1,
    );
    expect(asked).toEqual(["bc4", "bc5"]);
    const fail = async () => {
      throw new Error("HTTP 401");
    };
    expect(await main(["--server", "bc4", "--want", "pr309"], fail, p)).toBe(1);
    expect(await main(["--want", "pr309"], reader([]), p)).toBe(2);
    expect(asked).toEqual(["bc4", "bc5"]);
    expect(out).toEqual([
      "ok: bc4 holds LethAL Control 1.0.0.29 (pin pr309)",
      "REFUSED: bc5: LethAL Control 1.0.0.34 is installed; pin pr309 needs 1.0.0.29",
      "REFUSED: bc4: LethAL Control could not be read: HTTP 401",
      expect.stringContaining("usage: bun scripts/control-pin-check.ts"),
    ]);
  });
});
