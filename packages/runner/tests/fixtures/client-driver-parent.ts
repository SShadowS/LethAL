// R1511: stands in for LethAL as the driver's parent. `bun client-driver-parent.ts <fakeDriver> <logFile>` starts one
// fake op with the real `startClientDriver`, prints "mid-op" once the op is bound, waits for its first stop signal (the
// real handler), then finishes the op and prints "finished". It touches no server.
import { startClientDriver } from "../../src/client-driver";
import { registerProcessStopSignal } from "../../src/orchestrator";

const [fake = "", logFile = ""] = process.argv.slice(2);
const stopped = Promise.withResolvers<void>();
const remove = registerProcessStopSignal(stopped.resolve, () => {});
const s = startClientDriver(
  {
    configPath: "/nonexistent/lethal.config.json",
    webClientBaseUrl: "http://web/BC",
    company: "CRONUS",
    codeunitId: 50100,
    methods: ["M1", "M2"],
    attemptId: "a1",
    opSeq: 1,
  },
  { argv: [process.execPath, fake, "ok", logFile] },
);
await s.opened();
await s.ready();
await s.bind();
console.log("mid-op");
// A pending promise keeps no process alive; the timer does, and it bounds a signal that never comes.
const bound = setTimeout(() => process.exit(3), 30_000);
await stopped.promise;
clearTimeout(bound);
// The driver got the signal too, if it shares the group: give it the time to die of it.
await Bun.sleep(300);
try {
  await s.ran();
  await s.end();
  await s.close();
  console.log("finished");
} catch (err) {
  console.log(`failed: ${err instanceof Error ? err.name : String(err)}`);
}
remove();
process.exit(0); // as `lethal` does: `close()` leaves its own timeout pending
