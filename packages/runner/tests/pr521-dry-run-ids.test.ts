// PR-521 (R1252): `lethal run --dry-run` reads --selector-id/--control-id/--table-id and checks them against the
// target's idRanges, so a project whose ranges exclude the defaults 79197-79199 can be previewed. It spawns nothing.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DryRunCliConfig, dryRunFromCli, parseCliConfig } from "../src/cli";
import { buildFakeAppWithEntries } from "./helpers/fake-app";

const LINUX = process.platform === "linux";
const BC = "28.0.46665.47126";
const OWN = { selectorId: 70199, controlId: 70198, tableId: 70197 };

let root = "";
let logs: string[] = [];
let logSpy: ReturnType<typeof spyOn>;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pr521-"));
  logs = [];
  logSpy = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    logs.push(a.map(String).join(" "));
  });
});
afterEach(async () => {
  logSpy.mockRestore();
  await rm(root, { recursive: true, force: true });
});

/** A target whose only id range is 70100-70199 (the defaults are outside it), as the initfix fixture was. */
async function rig(extraCodeunitId?: number) {
  const app = join(root, "app");
  await mkdir(join(app, "src"), { recursive: true });
  await writeFile(
    join(app, "app.json"),
    JSON.stringify({
      id: "df1aa9ff-6539-4c86-a9d0-ad702b61ac9b",
      idRanges: [{ from: 70100, to: 70199 }],
      runtime: "17.0",
    }),
  );
  await writeFile(
    join(app, "src", "A.Codeunit.al"),
    'codeunit 70100 "A"\n{\n    procedure F(X: Integer): Integer\n    begin\n        if X > 1 then X := 2;\n        exit(X);\n    end;\n}\n',
  );
  if (extraCodeunitId !== undefined) {
    await writeFile(
      join(app, "src", "B.Codeunit.al"),
      `codeunit ${extraCodeunitId} "B"\n{\n    procedure G()\n    begin\n    end;\n}\n`,
    );
  }
  return app;
}

function base(app: string, over: Partial<DryRunCliConfig> = {}): DryRunCliConfig {
  return {
    mode: "dry-run",
    projectDir: app,
    dbPath: join(root, "lethal.sqlite"),
    configPath: join(root, "no-such-lethal.config.json"),
    ...over,
  };
}

describe("PR-521 (R1252): a dry run reads and checks the three object ids", () => {
  // Red: put the three flags back into DRY_RUN_REFUSED, or drop selectorIdOverrides from the dry-run config.
  test("the flags parse under --dry-run, as the real run parses them", () => {
    const p = parseCliConfig([
      "run",
      "--project",
      "p",
      "--dry-run",
      "--selector-id",
      "70199",
      "--table-id",
      "70197",
    ]);
    expect(p.mode).toBe("dry-run");
    expect((p as DryRunCliConfig).selectorIdOverrides).toEqual({
      selectorId: 70199,
      tableId: 70197,
    });
    // A bad value is refused at parse time, as on the real run.
    expect(() =>
      parseCliConfig(["run", "--project", "p", "--dry-run", "--control-id", "x"]),
    ).toThrow(/control-id/);
  });

  test("in-range ids on a project outside the default range: the dry run passes and says what it checked", async () => {
    const app = await rig();
    expect(await dryRunFromCli(base(app, { selectorIdOverrides: OWN }))).toBe(0);
    expect(logs.join("\n")).toContain(
      "object ids: selector 70199, control 70198, table 70197 (checked against the target's idRanges)",
    );
  });

  // Red: drop the `else if (parsed.selectorIdOverrides !== undefined)` check in dryRunFromCli.
  test("a given id set is checked even with no config or backend: the defaulted two still refuse by name", async () => {
    const app = await rig();
    await expect(
      dryRunFromCli(base(app, { selectorIdOverrides: { selectorId: 70199 } })),
    ).rejects.toThrow(/selector id out of range: controlId .*= 79198 falls outside .*70100-70199/);
  });

  test("the default case is unchanged: no flags and no config check nothing, and say nothing about ids", async () => {
    const app = await rig();
    expect(await dryRunFromCli(base(app))).toBe(0);
    expect(logs.join("\n")).not.toContain("object ids:");
  });

  // Red: drop the example from validateSelectorIds's out-of-range message.
  test("the out-of-range error names free ids as the flags that take them, skipping a taken codeunit", async () => {
    const app = await rig(70199);
    await expect(
      dryRunFromCli(base(app, { selectorIdOverrides: { selectorId: 79199 } })),
    ).rejects.toThrow(
      "For example: --selector-id 70198 --control-id 70197 --table-id 70196 (free ids at the top of your ranges; `lethal run --dry-run` takes these flags too).",
    );
  });
});

// The trap R1252 measured: a config and --backend, so the dry run runs the real preflight on the ids.
const v3test = LINUX ? test : test.skip;
describe("PR-521 (R1252): with a config and --backend, the flags decide the preflight's ids", () => {
  async function v3Config(): Promise<string> {
    const pkgs = join(root, "pkgs");
    await mkdir(pkgs, { recursive: true });
    await writeFile(
      join(pkgs, "Microsoft_System Application.app"),
      buildFakeAppWithEntries({
        "NavxManifest.xml": `<?xml version="1.0"?><Package xmlns="http://schemas.microsoft.com/navx/2015/manifest"><App Id="1" Name="System Application" Publisher="Microsoft" Version="${BC}" /></Package>`,
      }),
    );
    const alc = join(root, "fake-alc");
    const runner = join(root, "fake-al-runner");
    for (const p of [alc, runner]) {
      await writeFile(p, "#!/bin/sh\nexit 0\n");
      await chmod(p, 0o755);
    }
    const configPath = join(root, "lethal.config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        alRunnerV3: {
          path: runner,
          alcPath: alc,
          packagesDir: pkgs,
          bcVersion: BC,
          environment: "onprem",
        },
      }),
    );
    return configPath;
  }

  // Red: pass resolveSelectorIds({}, ...) to preflightRunConfig again (the flags ignored there).
  v3test("the defaults refuse (as before); the project's own ids pass", async () => {
    const app = await rig();
    const configPath = await v3Config();
    const withConfig = (over: Partial<DryRunCliConfig> = {}) =>
      base(app, { configPath, configExplicit: true, backendKind: "al-runner-v3", ...over });
    await expect(dryRunFromCli(withConfig())).rejects.toThrow(
      /selector id out of range: selectorId .*= 79199/,
    );
    expect(await dryRunFromCli(withConfig({ selectorIdOverrides: OWN }))).toBe(0);
  });
});
