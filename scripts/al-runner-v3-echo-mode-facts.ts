// PR-680 (R1327 step 3 prerequisite): leg EM. Runs the echo-drop mode facts (`echo-drop:sidecar`, `echo-drop:stop`,
// `echo-drop:sidecar+stop`) on one al-runner binary that has its .NET sidecar beside it, and writes ONE JSON file:
// { binarySha256, sidecarSha256, facts: [{ fact, verdict, detail, measured }] }. The update gate (al-runner-v3-update.ts)
// runs it as a child, after leg SC. Exit 0 whatever the verdicts; exit 2 on a usage error; exit 1 when it could not run.
//   usage: bun scripts/al-runner-v3-echo-mode-facts.ts --bin <al-runner> --out <file> [--alpackages <dir>]
// The inputs are the v3 gate itest's, as in leg SC: sandbox-tests' Microsoft packages, BC 28.0.46665.47126.
// The `plain` kind runs a COPY of the binary with no sidecar beside it (al-runner finds `dotnet-sidecar/` next to its own
// binary); the `sidecar` kind runs the binary itself. The output names the sha256 of the binary and of the sidecar it used.
import { chmodSync, existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type EchoModeFile,
  echoModeCarryLine,
  judgeEchoModeFacts,
  runEchoModeProbe,
} from "../packages/runner/src/al-runner-v3-echo-mode";
import { sha256OfFile } from "../packages/runner/src/al-runner-v3-pin";
import { microsoftPackages } from "./al-runner-v3-sidecar-fact";

const SANDBOX_BC = "28.0.46665.47126";
/** The sidecar's file beside the binary (`SIDECAR_DIR`/`AlDotNetSidecar.dll`, as the update gate builds it). */
const SIDECAR_FILE = join("dotnet-sidecar", "AlDotNetSidecar.dll");

if (import.meta.main) {
  const { values } = parseArgs({
    options: { bin: { type: "string" }, out: { type: "string" }, alpackages: { type: "string" } },
    strict: true,
  });
  const bin = values.bin;
  const out = values.out;
  if (bin === undefined || out === undefined) {
    console.error(
      "usage: bun scripts/al-runner-v3-echo-mode-facts.ts --bin <al-runner> --out <file>",
    );
    process.exit(2);
  }
  const binary = resolve(bin);
  const sidecar = join(dirname(binary), SIDECAR_FILE);
  if (!existsSync(sidecar)) {
    console.error(`leg EM: no sidecar beside ${binary} (${sidecar})`);
    process.exit(1);
  }
  const root = await mkdtemp(join(tmpdir(), "lethal-pr680-echo-mode-"));
  try {
    // A copy with nothing beside it: the plain kind's daemons must not find a sidecar.
    const plainDir = join(root, "plain-bin");
    await mkdir(plainDir, { recursive: true });
    const plain = join(plainDir, "al-runner");
    await cp(binary, plain);
    chmodSync(plain, 0o755);
    const { runs, refused } = await runEchoModeProbe(
      {
        alRunnerPath: binary,
        expectedVersion: "",
        packagesDir: await microsoftPackages(root, values.alpackages),
        bcVersion: SANDBOX_BC,
        cacheDir: process.env.LETHAL_ALRUNNER_V3_CACHE ?? "/work/tools/al-runtime-rs/cache",
      },
      root,
      plain,
      // Started as production starts one: `--dotnet-sidecar <dll>` and one assembly folder (the dll's own).
      { sidecar: { path: sidecar, assemblyDir: dirname(sidecar) } },
    );
    const facts = judgeEchoModeFacts(runs, refused);
    const file: EchoModeFile = {
      binarySha256: await sha256OfFile(binary),
      sidecarSha256: await sha256OfFile(sidecar),
      facts,
    };
    for (const f of facts) {
      console.log(
        `leg EM ${f.fact} ${f.verdict}${f.measured ? "" : " (not measured)"}: ${f.detail}`,
      );
      if (f.verdict === "diverged") console.log(echoModeCarryLine(f.fact));
    }
    await writeFile(out, `${JSON.stringify(file, null, 2)}\n`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
