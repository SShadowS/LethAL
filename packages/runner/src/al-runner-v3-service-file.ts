/**
 * R1581: the BC build legs SC and EM name, and the one Microsoft file al-runner needs for it.
 *
 * Since al-runner edge-aebcadde0 (upstream #10235) a run that names an exact BC build takes its .NET version from that
 * build's own `Microsoft.Dynamics.Nav.Server.runtimeconfig.json`, in al-runner's cache or from Microsoft's feed. Both legs
 * run with `--no-download`, so the file must be in their cache, or every .NET call is refused. The build the other legs name
 * (28.0.46665.47126) is withdrawn from the feed (HTTP 404), so its file can no longer be had from a public source.
 *
 * LIMIT: the Microsoft packages of both legs stay 28.0; only the named build, and so the service file, is 28.4.
 * The file itself is Microsoft's and is never committed: only its url, size and sha256 are here.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const DOTNET_LEGS_BC = "28.4.53241.56646";

export interface ServiceFile {
  readonly build: string;
  readonly name: string;
  /** The platform zip of the build; the file is its one `ServiceTier/.../Service/<name>` entry. */
  readonly url: string;
  /** In bytes, for the record: the sha256 decides. */
  readonly size: number;
  readonly sha256: string;
  /** Our own copy, outside every cache al-runner may clean. */
  readonly path: string;
}

const NAME = "Microsoft.Dynamics.Nav.Server.runtimeconfig.json";

export const DOTNET_LEGS_FILE: ServiceFile = {
  build: DOTNET_LEGS_BC,
  name: NAME,
  url: `https://bcartifacts-exdbf9fwegejdqak.b02.azurefd.net/sandbox/${DOTNET_LEGS_BC}/platform`,
  size: 668,
  sha256: "e258dc34d0d93a728253c9b269267af30fac4cc3f642fa2e4823c14b200d30eb",
  path: join("/coord/cache/bc-service-files", DOTNET_LEGS_BC, NAME),
};

/**
 * Puts `file` into the al-runner cache `cacheDir`, where al-runner looks for it. The bytes written are the bytes checked.
 * Returns the fault text (missing, or another sha256), or `undefined`. A leg with a fault is `unmeasurable`, never `matches`.
 */
export async function putServiceFile(
  cacheDir: string,
  file: ServiceFile = DOTNET_LEGS_FILE,
): Promise<string | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file.path);
  } catch (err) {
    return `the service file of BC ${file.build} cannot be read: ${file.path} (${String(err).slice(0, 200)}); its source: ${file.url}`;
  }
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== file.sha256)
    return `the service file of BC ${file.build} has another sha256: ${file.path} is ${sha}, not ${file.sha256}`;
  try {
    const dir = join(cacheDir, "artifacts", file.build, "service");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, file.name), bytes);
  } catch (err) {
    return `the service file of BC ${file.build} could not be put into ${cacheDir}: ${String(err).slice(0, 200)}`;
  }
  return undefined;
}
