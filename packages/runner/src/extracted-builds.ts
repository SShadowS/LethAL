/**
 * R1536: the BC builds that BcContainerHelper extracted on this machine, as al-runner v3 finds them for .NET calls. When every
 * package is a local file al-runner does not know the named build (`alRunnerV3.bcVersion`) there, and takes the NEWEST
 * extracted build of that BC major, without a word. So LethAL passes the named build's own service folder itself, and warns
 * where another build can still answer. Read from al-runner's source at edge-add508f78 (`default_probe_dir`); no more of its
 * rules is copied than this needs.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "./home";
import { walkFilesSync } from "./walk";
import { WatchedFolders } from "./watched-folders";

/** A folder that cannot be asked about is none for al-runner either. */
const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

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

/**
 * The assemblies .NET finds in a probing folder: at its top, and anywhere below `Add-ins`. Lower case. `whole` is false when
 * `Add-ins` could not be listed (a linked folder, or one without the right to read); its files are then not in `names`.
 */
function assembliesIn(dir: string): { readonly names: readonly string[]; readonly whole: boolean } {
  const addIns = ["Add-ins", "Add-Ins"].map((n) => join(dir, n)).find(isDir);
  let below: readonly string[] | undefined = [];
  if (addIns !== undefined)
    try {
      below = walkFilesSync(addIns, { links: "yield-files" }).files;
    } catch {
      below = undefined;
    }
  const names = [...namesIn(dir), ...(below ?? [])]
    .map((f) => (f.split(/[\\/]/).at(-1) ?? f).toLowerCase())
    .filter((f) => /\.(dll|exe)$/.test(f));
  return { names, whole: below !== undefined };
}

/**
 * The .NET major that al-runner reads from a service folder (its `netcore_major`), or `undefined` when it cannot: then al-runner
 * refuses every .NET call.
 */
function dotnetMajor(serviceDir: string): string | undefined {
  try {
    const file = join(serviceDir, "Microsoft.Dynamics.Nav.Server.runtimeconfig.json");
    const frameworks: unknown = JSON.parse(readFileSync(file, "utf8"))?.runtimeOptions?.frameworks;
    if (!Array.isArray(frameworks)) return undefined;
    const version: unknown = frameworks.find((f) => f?.name === "Microsoft.NETCore.App")?.version;
    return typeof version === "string" ? /^\d+(?=\.|$)/.exec(version)?.[0] : undefined;
  } catch {
    return undefined;
  }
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
  /**
   * Another build that can change a .NET call: the named one is not extracted, or the other holds assemblies (`only`) that
   * neither `own` nor a folder of the user has, or its `Add-ins` could not be listed, or it names another .NET major. al-runner
   * takes that major from the build IT finds, never from a folder it is given.
   */
  readonly other?: {
    readonly build: string;
    readonly only: readonly string[];
    /** The .NET major it names; absent when it names none that can be read. */
    readonly dotnet?: string;
  };
  /** The .NET major `own` names. */
  readonly ownDotnet?: string;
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
  const ownDotnet = own === undefined ? undefined : dotnetMajor(own);
  let other: ExtractedBuilds["other"];
  if (newest?.dir !== undefined && newest.build !== bcVersion) {
    const held = new Set(
      [...userDirs, ...(own !== undefined ? [own] : [])].flatMap((d) => assembliesIn(d).names),
    );
    const its = assembliesIn(newest.dir);
    const only = [...new Set(its.names)].filter((n) => !held.has(n)).sort();
    const dotnet = dotnetMajor(newest.dir);
    if (own === undefined || only.length > 0 || !its.whole || dotnet !== ownDotnet)
      other = { build: newest.build, only, ...(dotnet !== undefined ? { dotnet } : {}) };
  }
  return {
    ...(own !== undefined ? { own } : {}),
    ...(ownDotnet !== undefined ? { ownDotnet } : {}),
    ...(other !== undefined ? { other } : {}),
  };
}

/** The other build as it is recorded and compared: its name and its .NET major. */
const nameOf = (other: ExtractedBuilds["other"]): string =>
  other === undefined ? "none" : `${other.build} (.NET ${other.dotnet ?? "not known"})`;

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
            .update(`${content ?? "not extracted"}\n${nameOf(other)}`)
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
    const [was, is] = [nameOf(this.found.other), nameOf(now.other)];
    const files = await this.watched.changed(content);
    return [
      ...(now.own !== this.found.own
        ? [`BC ${this.bcVersion}, ${now.own === undefined ? "removed" : "extracted now"}`]
        : []),
      ...(was !== is
        ? [`the other BC build that can change a .NET call, was ${was} and is ${is}`]
        : []),
      ...files,
    ];
  }

  /** The warning at the start of a run, or `undefined` where no other build can answer. */
  warning(): string | undefined {
    const { own, other, ownDotnet } = this.found;
    if (other === undefined) return undefined;
    const named = `BC ${this.bcVersion}`;
    const [example] = other.only;
    const refuses = other.dotnet === undefined;
    const sameDotnet = own !== undefined && other.dotnet === ownDotnet;
    const cause =
      own === undefined
        ? `${named} (alRunnerV3.bcVersion) is not extracted on this machine, and BC ${other.build} is`
        : `BC ${other.build} is extracted beside ${named} (alRunnerV3.bcVersion)${[
            ...(example !== undefined
              ? [
                  ` and holds ${other.only.length} assembly file(s) that ${named}'s service folder does not have, for example ${example}`,
                ]
              : sameDotnet
                ? [", and the files below its Add-ins could not be listed"]
                : []),
            ...(!sameDotnet && !refuses
              ? [
                  ` and names another .NET (${other.dotnet}, ${named}: ${ownDotnet ?? "no version that can be read"}), which al-runner then uses`,
                ]
              : []),
          ].join("")}`;
    const first = own === undefined ? `extract ${named}, or ` : "";
    // A folder of the user's brings a DLL, never another .NET.
    const last =
      sameDotnet && !refuses
        ? `, or name the folder with the right DLL in "assemblyProbingPaths"`
        : "";
    const effect = refuses
      ? `BC ${other.build} names no .NET version that can be read, so al-runner can refuse every .NET call, and a test that makes one is then not run`
      : `al-runner can answer a .NET call with that build's files or .NET without a word, so a test can pass or fail otherwise than on ${named}, and a survivor or a kill can be false`;
    return `[lethal] al-runner-v3-other-bc-build: ${cause}. ${effect} (R1536). To rule it out, ${first}remove BC ${other.build} from BcContainerHelper's artifact folder${last}.`;
  }
}
