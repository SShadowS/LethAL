// R1296 (PR-593): a BC call must answer inside the server's OData operation limit. A call cut before it answers (by
// BC's limit, a proxy, or the client) kills the BC session mid-method: phase 3 never runs, the op marker stays, and the
// whole tier is stranded until an owner restart and `recover-tier` (measured twice on bc2, PR-590 step 0). The one
// helper every BC call path checks: each run's settings (here) and PR-590's prune refusal.

/**
 * BC 28's default `ODataServicesOperationTimeout`, 00:08:00: measured on bc2 as HTTP 408 RequestTimeout ("took longer
 * to generate rows than the specified threshold (00:08:00)"), at 480 s exactly; a 405 s RunMany call under a 450 s
 * ceiling completed cleanly (PR-590 step 0, 2026-12-02). A server setting, so a customer BC has it too. BC does not
 * expose it to a client, so this default is the limit LethAL assumes.
 */
export const BC_OPERATION_LIMIT_MS = 480_000;

/** What a call leaves under the limit for the network, phase 3 and the client's own bookkeeping. */
export const BC_OPERATION_MARGIN_MS = 30_000;

/** The longest one call may keep its request open on a BC server: its budget plus its stop grace. */
export const BC_CALL_WAIT_MAX_MS = BC_OPERATION_LIMIT_MS - BC_OPERATION_MARGIN_MS;

export class BcOperationLimitError extends Error {
  constructor(setting: string, waitMs: number) {
    super(
      `lethal-bc-operation-limit: ${setting} keeps one call open up to ${waitMs} ms, over the ${BC_CALL_WAIT_MAX_MS} ms a call may take on a BC server (BC's ${BC_OPERATION_LIMIT_MS} ms OData operation limit minus a ${BC_OPERATION_MARGIN_MS} ms margin). A call cut by that limit kills its BC session mid-method and strands the tier (R1296); lower it.`,
    );
    this.name = "BcOperationLimitError";
  }
}

/** Throws `BcOperationLimitError`, naming `setting`, when a call held open for `waitMs` would pass the limit. */
export function assertUnderBcOperationLimit(setting: string, waitMs: number): void {
  if (waitMs > BC_CALL_WAIT_MAX_MS) throw new BcOperationLimitError(setting, waitMs);
}

/** The largest budget a call with `graceMs` of stop grace may be sent with on a BC server. */
export function bcBudgetCapMs(graceMs: number): number {
  return BC_CALL_WAIT_MAX_MS - graceMs;
}
