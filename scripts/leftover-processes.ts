import { readFileSync, readdirSync } from "node:fs";

/**
 * R1408: the live processes, this one left out, that were STARTED with `TMPDIR=<tmp>`. A test run and each scratch run
 * has a temp folder of its own, so this names what it started, also when the parent has ended. Linux only (`[]`
 * elsewhere); a child started without that variable is not seen.
 */
export function startedWithTmp(tmp: string): { pid: number; cmd: string }[] {
  if (process.platform !== "linux") return [];
  const found: { pid: number; cmd: string }[] = [];
  for (const name of readdirSync("/proc")) {
    const pid = Number(name);
    if (!/^\d+$/.test(name) || pid === process.pid) continue;
    try {
      if (!readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(`TMPDIR=${tmp}`))
        continue;
      const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      found.push({ pid, cmd: cmd.slice(0, 200) });
    } catch {} // it has ended, or it is another user's
  }
  return found;
}

/** SIGKILLs `pid`'s process group when it leads one (`detached: true`), and `pid`. What has ended is no error. */
export function killGroup(pid: number): void {
  for (const p of [-pid, pid]) {
    try {
      process.kill(p, "SIGKILL");
    } catch {}
  }
}
