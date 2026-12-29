import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** R1536: runs `fn` with a home of its own, in which `extract` puts an invented BC build as BcContainerHelper does. */
export async function withExtractedBuilds<T>(
  fn: (home: {
    readonly dir: string;
    /** Returns the build's service folder. */
    readonly extract: (build: string, files: Readonly<Record<string, string>>) => Promise<string>;
    readonly sandbox: string;
  }) => Promise<T>,
): Promise<T> {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const dir = await mkdtemp(join(tmpdir(), "r1536-"));
  const sandbox = join(dir, ".bcartifacts.cache", "sandbox");
  const extract = async (build: string, files: Readonly<Record<string, string>>) => {
    const service = join(
      ...[sandbox, build, "platform", "ServiceTier", "PFiles64"],
      ...["Microsoft Dynamics NAV", "280", "Service"],
    );
    await mkdir(service, { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(service, name)), { recursive: true });
      await writeFile(join(service, name), text);
    }
    return service;
  };
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  try {
    return await fn({ dir, extract, sandbox });
  } finally {
    for (const k of ["HOME", "USERPROFILE"] as const) {
      const was = saved[k];
      if (was === undefined) delete process.env[k];
      else process.env[k] = was;
    }
    await rm(dir, { recursive: true, force: true });
  }
}
