export type FetchFn = typeof fetch;

export interface ActivationConfig {
  readonly baseUrl: string;
  /**
   * R589: the root the API calls (`api/v2.0/companies`, the automation `extensions` list) go to.
   * Absent, they go to `baseUrl`, which is right where one port serves OData and API (Cronus28).
   * BC on Linux serves the API on its own port: measured 2026-10-21 on bc1, `api/v2.0/companies`
   * under the OData root answers 404 "Resource not found for the segment 'BC'".
   */
  readonly apiBaseUrl?: string;
  readonly company: string;
  readonly username: string;
  readonly password: string;
  // Verified against a real BC server (2026-07-18): OData Basic-auth calls without a `tenant`
  // query param fail with a generic 401 "user could not be authenticated or authorized" even
  // for a valid username/password — including on this container, which only has one tenant
  // ("default"). Adding `?tenant=default` (or whatever the real tenant is) turns the same
  // request into a 200. bc-dev-mcp's dev-service connection doesn't need this (it defaults
  // to "default" internally for OnPrem — see resolveConnection in bc-dev-mcp), but raw OData
  // calls apparently do.
  readonly tenant?: string;
  // Observed directly against a real BC server (2026-07-18): the OData/web-service pipeline
  // can wedge and stop answering ANY request (even unrelated ones, like a plain entity read)
  // for an extended period, with no HTTP response ever arriving, so every BC client built from
  // this config bounds its call with this many ms (R506: the headers AND the body) rather than
  // hanging the whole session forever. (Bun's `fetch` does have a hidden default, about 360 s on
  // 1.4.4; `bcFetch` turns it off for a request that carries its own signal, PR-590.)
  readonly timeoutMs?: number;
}
