/**
 * R1536: the BC builds that BcContainerHelper extracted on this machine, as al-runner v3 finds them for .NET calls. When every
 * package is a local file al-runner does not know the named build (`alRunnerV3.bcVersion`) there, and takes the NEWEST
 * extracted build of that BC major, without a word. So LethAL passes the named build's own service folder itself, and warns
 * where another build can still answer. Read from al-runner's source at edge-add508f78 (`default_probe_dir`); no more of its
 * rules is copied than this needs.
 */
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "./home";
import { walkFilesSync } from "./walk";
import { WatchedFolders } from "./watched-folders";

const isDir = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** A folder al-runner cannot list is none for it, so it is none here. */
const namesIn = (dir: string): readonly string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** BcContainerHelper's folder of extracted artifacts: the first that exists. */
export function sandboxDir(
  home: string = homeDir(),
  windows: boolean = process.platform === "win32",
): string | undefined {
  return [
    join(home, ".bcartifacts.cache", "sandbox"),
    ...(windows ? ["C:\\bcartifacts.cache\\sandbox"] : []),
  ].find(isDir);
}

/** `<build>/platform/ServiceTier/PFiles64/Microsoft Dynamics NAV/<NNN>/Service`, the highest `<NNN>` on disk. */
function serviceFolder(buildDir: string): string | undefined {
  const nav = join(buildDir, "platform", "ServiceTier", "PFiles64", "Microsoft Dynamics NAV");
  return namesIn(nav)
    .filter((n) => /^\d+$/.test(n))
    .sort((a, b) => Number(b) - Number(a))
    .map((n) => join(nav, n, "Service"))
    .find(isDir);
}

/** The assemblies .NET finds in a probing folder: at its top, and anywhere below `Add-ins`. Lower case. */
function assembliesIn(dir: string): Set<string> {
  const addIns = ["Add-ins", "Add-Ins"].map((n) => join(dir, n)).find(isDir);
  const files = [
    ...namesIn(dir),
    ...(addIns === undefined ? [] : walkFilesSync(addIns, { links: "yield-files" }).files),
  ];
  return new Set(
    files
      .map((f) => (f.split(/[\\/]/).at(-1) ?? f).toLowerCase())
      .filter((f) => /\.(dll|exe)$/.test(f)),
  );
}

const newestFirst = (a: string, b: string): number => {
  const [x, y] = [a.split(".").map(Number), b.split(".").map(Number)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? -1) - (x[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
};

export interface ExtractedBuilds {
  /** The named build's own service folder, when it is extracted. */
  readonly own?: string;
  /** Another build that can answer a .NET call: it holds assemblies that neither `own` nor a folder of the user has. */
  readonly other?: { readonly build: string; readonly only: readonly string[] };
}

export function extractedBuilds(
  bcVersion: string,
  userDirs: readonly string[],
  sandbox: string | undefined = sandboxDir(),
): ExtractedBuilds {
  if (sandbox === undefined) return {};
  const own = serviceFolder(join(sandbox, bcVersion));
  const major = bcVersion.split(".")[0];
  const newest = namesIn(sandbox)
    .filter((n) => /^\d+(\.\d+)*$/.test(n) && n.split(".")[0] === major)
    .sort(newestFirst)
    .map((build) => ({ build, dir: serviceFolder(join(sandbox, build)) }))
    .find((b) => b.dir !== undefined);
  let other: ExtractedBuilds["other"];
  if (newest?.dir !== undefined && newest.build !== bcVersion) {
    const held = new Set(
      [...userDirs, ...(own !== undefined ? [own] : [])].flatMap((d) => [...assembliesIn(d)]),
    );
    const only = [...assembliesIn(newest.dir)].filter((n) => !held.has(n)).sort();
    if (only.length > 0) other = { build: newest.build, only };
  }
  return { ...(own !== undefined ? { own } : {}), ...(other !== undefined ? { other } : {}) };
}

/** What `extractedBuilds` found when a session began, and whether it is still so. */
export class ServiceFolders {
  readonly found: ExtractedBuilds;
  private readonly watched: WatchedFolders;
  private taken: string | null | undefined;

  constructor(
    private readonly bcVersion: string,
    private readonly userDirs: readonly string[],
  ) {
    this.found = extractedBuilds(bcVersion, userDirs);
    const { own } = this.found;
    this.watched = new WatchedFolders(own === undefined ? [] : [own]);
  }

  /** `BuildInputs.dotnetHost`: `undefined` where no extracted build can answer, `null` when a file could not be read. */
  async reference(): Promise<string | null | undefined> {
    const { own, other } = this.found;
    if (own === undefined && other === undefined) return undefined;
    const content = await this.watched.reference();
    this.taken =
      content === null
        ? null
        : createHash("sha256")
            .update(`${content ?? "not extracted"}\n${other?.build ?? "none"}`)
            .digest("hex");
    return this.taken;
  }

  /** The reference, once it was read. */
  get known(): string | null | undefined {
    return this.taken;
  }

  get why(): string | undefined {
    return this.watched.why;
  }

  /**
   * What is not as at the start. `content`: read every file of the named build's folder (measured on 688 MB: 0.5 to 0.9 s);
   * else only one whose stamp moved (8 ms).
   */
  async changed(content: boolean): Promise<readonly string[]> {
    const now = extractedBuilds(this.bcVersion, this.userDirs);
    const files = await this.watched.changed(content);
    return [
      ...(now.own !== this.found.own
        ? [`BC ${this.bcVersion}, ${now.own === undefined ? "removed" : "extracted now"}`]
        : []),
      ...(now.other?.build !== this.found.other?.build
        ? [
            `the other BC build that can answer a .NET call, was ${this.found.other?.build ?? "none"} and is ${now.other?.build ?? "none"}`,
          ]
        : []),
      ...files,
    ];
  }

  /** The warning at the start of a run, or `undefined` where no other build can answer. */
  warning(): string | undefined {
    const { own, other } = this.found;
    if (other === undefined) return undefined;
    const [example] = other.only;
    const cause =
      own === undefined
        ? `BC ${this.bcVersion} (alRunnerV3.bcVersion) is not extracted on this machine, and BC ${other.build} is`
        : `BC ${other.build} is extracted beside BC ${this.bcVersion} (alRunnerV3.bcVersion) and holds ${other.only.length} assembly file(s) that BC ${this.bcVersion}'s service folder does not have, for example ${example}`;
    const first = own === undefined ? `extract BC ${this.bcVersion}, or ` : "";
    return `[lethal] al-runner-v3-other-bc-build: ${cause}. al-runner can answer a .NET call from that build without a word, so a test can pass or fail otherwise than on BC ${this.bcVersion}, and a survivor or a kill can be false (R1536). To rule it out, ${first}remove BC ${other.build} from BcContainerHelper's artifact folder, or name the folder with the right DLL in "assemblyProbingPaths".`;
  }
}
