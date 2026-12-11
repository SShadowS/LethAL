/**
 * PR-738 (R1386): a READ-ONLY check that a server holds the LethAL Control build a pinned run needs. A pinned series
 * (lethal-bugs' DOTests series, PR-427: `pr309`, 1.0.0.29) runs it before each run, so it never runs silently on
 * another build now that bc-linux-setup publishes the current build by default.
 *
 *   bun scripts/control-pin-check.ts --server bcN --want pr309
 *
 * Exit 0: exactly one row of LethAL Control, installed, at the pin's version. Exit 1: anything else, named. Exit 2:
 * usage. It reads LethAL Control's rows by app id only (R433: never a list of every extension), and takes no lease:
 * the caller holds one. It publishes nothing.
 */
import { CONTROL_APP_ID } from "../packages/runner/src/harness.ts";
import { type ExtensionRow, extensionsApi, rowVersion, rows } from "./bc-app-content.ts";
import {
  CONTROL_PIN_BUILDS,
  type ControlPin,
  SERVERS,
  type ServerName,
  errText,
  isControlPin,
} from "./bc-linux-setup.ts";
import { connFor } from "./bc-republish.ts";

const USAGE = `usage: bun scripts/control-pin-check.ts --server ${Object.keys(SERVERS).join("|")} --want ${Object.keys(CONTROL_PIN_BUILDS).join("|")}`;

export function parseArgs(argv: readonly string[]): { server: ServerName; want: ControlPin } {
  let server: string | undefined;
  let want: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--server") server = argv[++i];
    else if (a === "--want") want = argv[++i];
    else throw new Error(`unknown argument ${JSON.stringify(a)}\n${USAGE}`);
  }
  if (server === undefined || !Object.hasOwn(SERVERS, server)) throw new Error(USAGE);
  if (!isControlPin(want)) throw new Error(USAGE);
  return { server: server as ServerName, want };
}

/** undefined when the rows are exactly one installed row at the pin's version; else why not. */
export function judge(found: readonly ExtensionRow[], want: ControlPin): string | undefined {
  const version = CONTROL_PIN_BUILDS[want].version;
  const installed = found.filter((r) => r.isInstalled);
  const all = found.map((r) => `${rowVersion(r)}${r.isInstalled ? " installed" : ""}`).join(", ");
  if (installed.length !== 1)
    return `${installed.length} installed rows of LethAL Control (${all || "none"}); want exactly one at ${version}`;
  const [row] = installed;
  if (row === undefined) return "no installed row";
  if (rowVersion(row) !== version)
    return `LethAL Control ${rowVersion(row)} is installed; pin ${want} needs ${version}`;
  return undefined;
}

export async function main(
  argv: readonly string[],
  read: (server: ServerName) => Promise<ExtensionRow[]> = async (server) => {
    const c = connFor(server);
    return rows(c, await extensionsApi(c), CONTROL_APP_ID);
  },
  print: (s: string) => void = console.log,
): Promise<number> {
  let args: { server: ServerName; want: ControlPin };
  try {
    args = parseArgs(argv);
  } catch (err) {
    print(errText(err));
    return 2;
  }
  let found: ExtensionRow[];
  try {
    found = await read(args.server);
  } catch (err) {
    print(`REFUSED: ${args.server}: LethAL Control could not be read: ${errText(err)}`);
    return 1;
  }
  const why = judge(found, args.want);
  if (why !== undefined) {
    print(`REFUSED: ${args.server}: ${why}`);
    return 1;
  }
  print(
    `ok: ${args.server} holds LethAL Control ${CONTROL_PIN_BUILDS[args.want].version} (pin ${args.want})`,
  );
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
