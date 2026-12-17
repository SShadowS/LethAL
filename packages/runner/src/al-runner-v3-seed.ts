/**
 * R807: one run seed for every al-runner process LethAL starts.
 *
 * From alpha.11 on, al-runner draws a fresh seed for `Random`, `CreateGuid` and SystemIds in every
 * one-shot run and every `serve` request. A test whose result depends on those values could then
 * fail in one request and pass in the next, for a reason that is not the mutant. LethAL pins ONE
 * constant seed instead of a fresh one per run, so resume, lend and carried verdicts compare equal
 * values too. The mechanism is the environment variable: alpha.7 ignores it, harmlessly; the
 * `seed` field and `--seed` are refused by alpha.7 and are not used.
 *
 * Plain consequence: under a constant seed a test that depends on those values reads the same every
 * time, whichever way it goes. v3 therefore cannot report such a test as flaky, the way real BC may.
 *
 * No imports, so `publisher.ts` and `al-runner-server.ts` can both use it.
 */

export const V3_RUN_SEED = 1;
export const V3_SEED_ENV = "ALRUNNER_SEED";
/** Upstream's fallback name for the same variable; O1's unpinned daemon must not inherit it either. */
export const V3_SEED_ENV_FALLBACK = "AL_RUNNER_SEED";

/**
 * PR-360 (R1185): upstream's login replay is ON by default once a build carries it, and `=0` turns it off. LethAL pins
 * it off on every al-runner process until R1182 adopts it behind a measured flag, so a gated build cannot switch it on.
 */
export const V3_LOGIN_REPLAY_ENV = "ALRUNNER_LOGIN_REPLAY";

/** The environment extras for an al-runner process: `extra` plus the pinned seed and the replay off. The one helper every spawn site uses. */
export function v3ChildEnv(extra?: Readonly<Record<string, string>>): Record<string, string> {
  return { ...extra, [V3_SEED_ENV]: String(V3_RUN_SEED), [V3_LOGIN_REPLAY_ENV]: "0" };
}

/** PR-340: al-runner reads this variable's PRESENCE, so a mutant-run daemon always gets it, set to "1". */
export const V3_STRICT_SEQUENTIAL_ENV = "AL_STRICT_SEQUENTIAL";

/**
 * PR-340 §1: `v3ChildEnv` plus `AL_STRICT_SEQUENTIAL=1`. Used ONLY where the backend starts a
 * MUTANT-RUN serve daemon; never by leg C's ordinary fact servers (they use `v3ChildEnv`).
 */
export function v3MutantDaemonEnv(
  extra?: Readonly<Record<string, string>>,
  /** PR-402 (R1182): `alRunnerV3.loginReplay`. Set AFTER `v3ChildEnv`, which writes `=0` after `extra`. */
  loginReplay = false,
): Record<string, string> {
  return {
    ...v3ChildEnv(extra),
    [V3_STRICT_SEQUENTIAL_ENV]: "1",
    ...(loginReplay ? { [V3_LOGIN_REPLAY_ENV]: "1" } : {}),
  };
}

/**
 * PR-918 step 4: the replay daemons of a run carry these caps explicitly (never al-runner's defaults, which a build may move):
 * at most 32 recordings, 1024 MB. The backend adds them to a replay-on mutant daemon; the fact probe does not (it was measured
 * on the defaults).
 */
export const V3_LOGIN_REPLAY_CAPS: Readonly<Record<string, string>> = {
  ALRUNNER_LOGIN_REPLAY_MAX_IMAGES: "32",
  ALRUNNER_LOGIN_REPLAY_MAX_MB: "1024",
};

/**
 * O1's sensitivity check ONLY (serve daemons): `extra` with the seed variable REMOVED from the child's
 * environment (value `undefined`), so an ambient value cannot leak in either.
 */
export function v3UnpinnedEnv(
  extra?: Readonly<Record<string, string>>,
): Record<string, string | undefined> {
  return {
    ...extra,
    [V3_SEED_ENV]: undefined,
    [V3_SEED_ENV_FALLBACK]: undefined,
    [V3_LOGIN_REPLAY_ENV]: "0",
  };
}

/** R1350: al-runner's own sidecar variable (its lookup's first step, beside `--dotnet-sidecar`). */
export const V3_DOTNET_SIDECAR_ENV = "ALRT_DOTNET_SIDECAR";

/** The child's full environment: the parent's, then `extra` on top; an `undefined` value removes the name. */
export function mergeChildEnv(
  extra: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string | undefined> = { ...process.env, ...extra };
  // PR-340 S2: al-runner reads this variable's PRESENCE (even "0" turns sequential mode on), so an ambient
  // value must never reach a child that did not ask for it: it stays only when `extra` sets it.
  if (!Object.hasOwn(extra, V3_STRICT_SEQUENTIAL_ENV)) delete out[V3_STRICT_SEQUENTIAL_ENV];
  // PR-360: likewise every ambient ALRUNNER_LOGIN_REPLAY* (the variable, `_CHECK`, any later one) unless `extra` sets it.
  for (const k of Object.keys(process.env))
    if (k.startsWith(V3_LOGIN_REPLAY_ENV) && !Object.hasOwn(extra, k)) delete out[k];
  // R1350: an ambient sidecar outranks the one beside the binary, which LethAL's resume and baseline keys hash; the
  // config is the only source, so it is removed always (LethAL passes a sidecar with `--dotnet-sidecar`, never this).
  delete out[V3_DOTNET_SIDECAR_ENV];
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out as Record<string, string>;
}

/** An answer reported a seed other than the pinned one. Extends `Error` directly. */
export class AlRunnerV3SeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlRunnerV3SeedError";
  }
}

/**
 * Read-back. An answer with no `seed` is accepted (alpha.7 has fixed values). One that reports a
 * seed must report seed 1 with `seedSource` `env`; anything else refuses the session.
 * Returns the seed read, or `undefined` when the answer reported none.
 */
export function checkRunSeed(
  answer: { readonly seed?: unknown; readonly seedSource?: unknown },
  where: string,
): number | undefined {
  if (answer.seed === undefined) return undefined;
  if (answer.seed !== V3_RUN_SEED || answer.seedSource !== "env") {
    throw new AlRunnerV3SeedError(
      `al-runner v3 (${where}) reported seed ${JSON.stringify(answer.seed)} with seedSource ${JSON.stringify(answer.seedSource)}, LethAL pinned ${V3_SEED_ENV}=${V3_RUN_SEED} (source "env") (R807); refusing the session`,
    );
  }
  return V3_RUN_SEED;
}
