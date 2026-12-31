// PR-680 (R1327 step 3 prerequisite), r5b: leg EM. Runs the echo-drop mode facts (`echo-drop:sidecar+timeout-stop`,
// `echo-drop:sidecar+stop`) on one al-runner binary that has its .NET sidecar beside it, started as DO starts it
// (`--dotnet-sidecar <dll>` and one `--dotnet-assembly-dir` per `--assembly-dir`), and writes ONE JSON file:
// { binarySha256, sidecarSha256, assemblyDirs, assemblyHash, assemblyFiles, requests, cacheListing,
//   facts: [{ fact, verdict, detail, measured }] }. The update gate (al-runner-v3-update.ts) runs it as a child, after leg SC.
// Exit 0 whatever the verdicts; exit 2 on a usage error; exit 1 when it could not run.
//   usage: bun scripts/al-runner-v3-echo-mode-facts.ts --bin <al-runner> --out <file>
//            [--assembly-dir <dir>]... [--probe-assembly <name> --probe-type <type>] [--alpackages <dir>]
// With no --assembly-dir (or no probe type) both keys are written `unmeasurable` ("no assembly folders configured") and
// no daemon is started. The repo names no machine path: the gate passes the folders from its own config.
// The packages are the v3 gate itest's, as in leg SC: sandbox-tests' Microsoft packages (28.0). The BC build named is not:
// `DOTNET_LEGS_BC`, whose service file goes into every daemon's cache first (R1581).
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ECHO_MODE_POOL,
  ECHO_MODE_REQUESTS,
  type EchoModeFile,
  echoModeCarryLine,
  judgeEchoModeFacts,
  parseEchoModeConfig,
  runEchoModeProbe,
} from "../packages/runner/src/al-runner-v3-echo-mode";
import { sha256OfFile } from "../packages/runner/src/al-runner-v3-pin";
import { ECHO_MODE_FACTS } from "../packages/runner/src/al-runner-v3-pins";
import { DOTNET_LEGS_BC, putServiceFile } from "../packages/runner/src/al-runner-v3-service-file";
import { microsoftPackages } from "./al-runner-v3-sidecar-fact";

/** The sidecar's file beside the binary (`SIDECAR_DIR`/`AlDotNetSidecar.dll`, as the update gate builds it). */
const SIDECAR_FILE = join("dotnet-sidecar", "AlDotNetSidecar.dll");
/** The sha256 of no lines: the listing hash of an empty folder list. */
const EMPTY_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      bin: { type: "string" },
      out: { type: "string" },
      alpackages: { type: "string" },
      "assembly-dir": { type: "string", multiple: true },
      "probe-assembly": { type: "string" },
      "probe-type": { type: "string" },
    },
    strict: true,
  });
  const bin = values.bin;
  const out = values.out;
  if (bin === undefined || out === undefined) {
    console.error(
      "usage: bun scripts/al-runner-v3-echo-mode-facts.ts --bin <al-runner> --out <file> [--assembly-dir <dir>]... [--probe-assembly <name> --probe-type <type>]",
    );
    process.exit(2);
  }
  const binary = resolve(bin);
  const sidecar = join(dirname(binary), SIDECAR_FILE);
  if (!existsSync(sidecar)) {
    console.error(`leg EM: no sidecar beside ${binary} (${sidecar})`);
    process.exit(1);
  }
  const dirs = values["assembly-dir"] ?? [];
  const root = await mkdtemp(join(tmpdir(), "lethal-pr680-echo-mode-"));
  try {
    const binarySha256 = await sha256OfFile(binary);
    const sidecarSha256 = await sha256OfFile(sidecar);
    let file: EchoModeFile;
    if (
      dirs.length === 0 ||
      values["probe-assembly"] === undefined ||
      values["probe-type"] === undefined
    ) {
      // No folders or no probe type configured: nothing is measured and no daemon is started.
      const detail = "no assembly folders configured: nothing was measured";
      file = {
        binarySha256,
        sidecarSha256,
        assemblyDirs: [],
        assemblyHash: EMPTY_HASH,
        assemblyFiles: 0,
        requests: ECHO_MODE_REQUESTS,
        pool: ECHO_MODE_POOL,
        cacheListing: [],
        facts: ECHO_MODE_FACTS.map((fact) => ({
          fact,
          verdict: "unmeasurable" as const,
          detail,
          measured: false,
          evidence: `no assembly folders configured: --assembly-dir ${JSON.stringify(dirs)}, --probe-assembly ${String(values["probe-assembly"])}, --probe-type ${String(values["probe-type"])}`,
        })),
      };
    } else {
      const config = parseEchoModeConfig({
        assemblyDirs: dirs,
        probeType: { assembly: values["probe-assembly"], type: values["probe-type"] },
      });
      const result = await runEchoModeProbe(
        {
          alRunnerPath: binary,
          expectedVersion: "",
          packagesDir: await microsoftPackages(root, values.alpackages),
          bcVersion: DOTNET_LEGS_BC,
        },
        root,
        { sidecar: { path: sidecar }, config, putServiceFile: (cache) => putServiceFile(cache) },
      );
      const facts = judgeEchoModeFacts(result.input);
      file = {
        binarySha256,
        sidecarSha256,
        assemblyDirs: result.fingerprint?.dirs ?? [],
        assemblyHash: result.fingerprint?.hash ?? EMPTY_HASH,
        assemblyFiles: result.fingerprint?.files ?? 0,
        requests: result.requests,
        pool: ECHO_MODE_POOL,
        cacheListing: result.input.cache?.listing ?? [],
        facts,
      };
    }
    for (const f of file.facts) {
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
