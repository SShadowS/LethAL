/**
 * R-560c: set up a gate server for the credit-limit example's re-freeze. `bc-demo-setup.ts`'s steps, for
 * `examples/credit-limit`, under the caller's coord lease:
 *
 *   bun scripts/r560c-credit-limit-setup.ts --server bc1|bc2|bc3 [--lane <lane>]
 *
 * The lane defaults to the kraken agent's own (`resolveLane`). REFUSES (exit 2) any other server, and unless
 * `kraken coord holder <server>` names that lane. Then: the login, read in this
 * process (never printed); the server's Microsoft symbol cache (filled or reused); the gitignored
 * `examples/credit-limit/lethal.config.<server>.json`; credit-limit and credit-limit-tests compiled and
 * decided by content (`bc-app-content.ts`), and published in Dev scope only if nothing is refused;
 * then `lethal doctor` on the config. A second run against an unchanged server publishes nothing.
 */
import { join } from "node:path";
import {
  type AppItem,
  type Conn,
  actAll,
  decideAll,
  realOps,
  refusals,
  residentPackage,
} from "./bc-app-content.ts";
import {
  CONTROL_APP,
  type PublishStep,
  bcDevMcpCommand,
  bcdevSection,
  describeLogin,
  doctor,
  errText,
  gitIgnores,
  pinnedControl,
  readSecretFile,
  realCompile,
  resolveLane,
  writeConfig,
} from "./bc-linux-setup.ts";
import { SYMBOL_CACHE_ROOT, fillSymbolCache } from "./bc-symbol-cache.ts";

const GATE_SERVERS = ["bc1", "bc2", "bc3"] as const;
type GateServer = (typeof GATE_SERVERS)[number];
const EXAMPLES = join(import.meta.dir, "..", "examples");
/** credit-limit's own idRanges hold 90297-90299 (`lethal.config.example.json`). */
const SELECTOR_IDS = { selectorId: 90299, controlId: 90298, tableId: 90297 };
const STEP: PublishStep = {
  target: "credit-limit",
  dependents: ["credit-limit-tests"],
  // `lethal run` deploys credit-limit itself as an instrumented, minted build: keep that one.
  gateDeploys: true,
};

/** `kraken coord holder <server>`'s output, or `undefined` when the call failed. */
function realHolder(server: string): string | undefined {
  const p = Bun.spawnSync(["kraken", "coord", "holder", server]);
  return p.exitCode === 0 ? p.stdout.toString().trim() : undefined;
}

/** The server to set up. Throws on any other argument, on a server outside bc1-bc3, and without the lane's lease. */
export function serverUnderLease(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  holder: (server: string) => string | undefined,
): GateServer {
  const [flag, name, laneFlag, laneArg, ...rest] = argv;
  const server = GATE_SERVERS.find((s) => s === name);
  const laneOk = laneFlag === undefined || (laneFlag === "--lane" && laneArg !== undefined);
  if (flag !== "--server" || server === undefined || !laneOk || rest.length > 0)
    throw new Error(`usage: --server ${GATE_SERVERS.join("|")} [--lane <lane>]`);
  const lane = resolveLane(laneArg, env);
  const out = holder(server);
  const h = out === undefined ? null : (JSON.parse(out) as { lane?: unknown } | null);
  if (h === null || h.lane !== lane)
    throw new Error(`${server} is not held by lane ${lane}: ${out ?? "kraken gave no answer"}`);
  return server;
}

async function main(): Promise<number> {
  let SERVER: GateServer;
  try {
    SERVER = serverUnderLease(process.argv.slice(2), process.env, realHolder);
  } catch (err) {
    console.error(`REFUSED: ${errText(err)}`);
    return 2;
  }
  const CONFIG = join(EXAMPLES, "credit-limit", `lethal.config.${SERVER}.json`);
  if (!gitIgnores(CONFIG)) throw new Error(`${CONFIG} is not ignored by .gitignore`);
  const login = readSecretFile();
  console.log(`login: ${describeLogin(login)}`);
  const c: Conn = {
    server: SERVER,
    authorization: `Basic ${Buffer.from(`${login.user}:${login.password}`).toString("base64")}`,
  };
  const symbols = (
    await fillSymbolCache({
      root: SYMBOL_CACHE_ROOT,
      server: SERVER,
      names: ["System"],
      download: (name) => residentPackage(c, "Microsoft", name),
    })
  ).dir;
  console.log(`symbols ${symbols}`);
  writeConfig(
    CONFIG,
    {
      selectorIds: SELECTOR_IDS,
      bcdev: bcdevSection(SERVER, login, {
        mcpCommand: bcDevMcpCommand(),
        controlSymbolPath: CONTROL_APP,
        packageCachePath: symbols,
      }),
    },
    gitIgnores,
  );
  console.log(`wrote ${CONFIG}`);
  const log: string[] = [];
  const items: AppItem[] = [
    { dir: "lethal-control", local: pinnedControl(), role: "control", gateDeploys: false },
    ...(await realCompile(c, STEP, symbols, log, EXAMPLES)),
  ];
  const ops = realOps(c);
  const say = (s: string) => {
    log.push(s);
    console.log(s);
  };
  const decided = await decideAll(items, ops, "setup", say);
  if (refusals(decided).length > 0) {
    console.log(`STOPPED: ${refusals(decided).length} app(s) refused; NOTHING was published`);
    return 1;
  }
  await actAll(decided, ops, say);
  const ok = await doctor(
    CONFIG,
    join(EXAMPLES, "credit-limit"),
    join(EXAMPLES, "credit-limit-tests"),
  );
  console.log(`doctor ${ok ? "ok" : "FAILED"}`);
  return ok ? 0 : 1;
}

if (import.meta.main) {
  process.exit(
    await main().catch((err: unknown) => {
      console.error(`failed: ${errText(err)}`);
      return 1;
    }),
  );
}
