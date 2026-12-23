// PR-448 (R1224) and R1516: the wait R590 takes before it reads the daemon's stderr. It must reach a poll of the pipes, and it
// must not depend on other timers. Each step of `yieldTurn` ends on setImmediate OR a 0 ms timer, whichever fires first. In Bun
// 1.4.4, setImmediate alone on a loop with no I/O due waited for an unrelated timer (measured up to 895 ms in a test rig,
// /coord/handoff/PR-448/measure.md). The stalls are modelled here by starving one primitive (a stub that never calls back), so
// each test is deterministic: a starved primitive is not waited for.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownTimeout } from "@lethal/engine/own-timeout";
import { yieldTurn } from "../src/al-runner-v3-backend";

const realImmediate = globalThis.setImmediate;
const realClearImmediate = globalThis.clearImmediate;
const realTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
afterEach(() => {
  globalThis.setImmediate = realImmediate;
  globalThis.clearImmediate = realClearImmediate;
  globalThis.setTimeout = realTimeout;
  globalThis.clearTimeout = realClearTimeout;
});

/** Whether `p` settles before `n` turns of the REAL immediate queue (no wall clock). */
async function settlesWithin(p: Promise<void>, n: number): Promise<boolean> {
  let done = false;
  void p.then(() => {
    done = true;
  });
  for (let i = 0; i < n && !done; i++) await new Promise<void>((r) => realImmediate(r));
  return done;
}

/** Holds the event loop until a 0 ms timer that was set before the call is due. */
function holdLoopUntilTimerDue(): void {
  const t0 = performance.now();
  while (performance.now() - t0 < 5);
}

describe("PR-448 (R1224): the yield R590 takes before reading stderr", () => {
  // Red: make yieldTurn wait on setImmediate alone (today's `new Promise((r) => setImmediate(r))`): it never settles.
  test(
    "a starved setImmediate does not stall it: the 0 ms timers end it",
    async () => {
      // the stubs stay until `afterEach`: every step has to end on its timer
      globalThis.setImmediate = (() => 0) as unknown as typeof setImmediate;
      globalThis.clearImmediate = (() => {}) as typeof clearImmediate;
      // the 0 ms timer comes due on its own: awaited directly, so a yield that waits on setImmediate never settles and the
      // test times out (red), with no wall-clock assertion
      await yieldTurn();
      expect(true).toBe(true);
    },
    ownTimeout(2000),
  );

  // Red: make yieldTurn wait on the 0 ms timer alone: it never settles.
  test("a starved timer does not stall it either: setImmediate ends the turn", async () => {
    globalThis.setTimeout = (() => 0) as unknown as typeof setTimeout;
    globalThis.clearTimeout = (() => {}) as typeof clearTimeout;
    expect(await settlesWithin(yieldTurn(), 5)).toBe(true);
  });

  // Red: resolve yieldTurn synchronously (or by a microtask): an immediate queued before it has not run yet. With one step
  // the outcome was a race that a slow machine lost (master's CI, R1516); from the timers' phase the 0 ms timer can be due first.
  for (const timerDue of [false, true])
    test(`it is a real turn: an immediate queued before it has run when it ends (0 ms timer ${timerDue ? "already" : "not yet"} due)`, async () => {
      let ran = false;
      realImmediate(() => {
        ran = true;
      });
      const turn = yieldTurn();
      if (timerDue) holdLoopUntilTimerDue();
      await turn;
      expect(ran).toBe(true);
    });

  // Red: leave the loser scheduled (drop the clears): a later turn finds the other callback still pending.
  test("the primitive that loses is cleared (nothing left behind)", async () => {
    const pending = new Set<unknown>();
    globalThis.setImmediate = ((f: () => void) => {
      const h = realImmediate(f);
      pending.add(h);
      return h;
    }) as typeof setImmediate;
    globalThis.setTimeout = ((f: () => void, ms: number) => {
      const h = realTimeout(f, ms);
      pending.add(h);
      return h;
    }) as unknown as typeof setTimeout;
    globalThis.clearImmediate = ((h: unknown) => {
      pending.delete(h);
      realClearImmediate(h as Parameters<typeof clearImmediate>[0]);
    }) as typeof clearImmediate;
    globalThis.clearTimeout = ((h: unknown) => {
      pending.delete(h);
      realClearTimeout(h as Parameters<typeof clearTimeout>[0]);
    }) as typeof clearTimeout;
    const p = yieldTurn();
    expect(pending.size).toBe(2);
    await p;
    expect(pending.size).toBe(0);
  });
});

/** Answers on stdout; when told to, writes the line on stderr and only then says so with a file. */
const CHILD = `
const { existsSync, writeFileSync, writeSync } = require("node:fs");
const dir = process.argv[1];
const limit = Date.now() + 60000; // the test process can be killed before its "finally" ends this child
for (let i = 0; i < 10; i++) {
  writeSync(1, "answer " + i + "\\n");
  while (!existsSync(dir + "/go" + i)) {
    if (Date.now() > limit) process.exit(3);
    Bun.sleepSync(1);
  }
  writeSync(2, "dependency skipped: " + i + "\\n");
  writeFileSync(dir + "/written" + i, "");
}
`;

describe("R1516: a line that is already in the stderr pipe is read before the yield ends", () => {
  // Red: one step only (R1224's form): the turn ends before the loop has polled the pipe, whichever primitive wins. With the
  // timer due, two steps are red as well.
  for (const timerDue of [false, true])
    test(
      `a real pipe, 10 lines, the 0 ms timer ${timerDue ? "already due" : "not yet due"}`,
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "lethal-r1516-"));
        const child = Bun.spawn([process.execPath, "-e", CHILD, dir], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        try {
          let stderr = "";
          const pump = (async () => {
            const decoder = new TextDecoder();
            for await (const chunk of child.stderr) stderr += decoder.decode(chunk);
          })();
          const reader = child.stdout.getReader();
          const seen: boolean[] = [];
          for (let i = 0; i < 10; i++) {
            const { done } = await reader.read();
            expect(done).toBe(false);
            // From here the loop is held, so the pump cannot run before the yield starts.
            writeFileSync(join(dir, `go${i}`), "");
            const limit = performance.now() + 5000;
            while (!existsSync(join(dir, `written${i}`)))
              if (performance.now() > limit) throw new Error(`the child never wrote line ${i}`);
            const turn = yieldTurn();
            if (timerDue) holdLoopUntilTimerDue();
            await turn;
            seen.push(stderr.includes(`dependency skipped: ${i}\n`));
          }
          expect(seen).toEqual(Array.from({ length: 10 }, () => true));
          await pump;
        } finally {
          child.kill();
          await child.exited;
          rmSync(dir, { recursive: true, force: true });
        }
      },
      ownTimeout(20_000),
    );
});
