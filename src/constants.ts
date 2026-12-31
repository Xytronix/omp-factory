/** The omp release this extension was built and tested against. */
export const TESTED_OMP_VERSION = "19.8.4";

/** The oldest omp release the extension registers on. */
export const MIN_OMP_VERSION = "19.8.2";

/** Provider id the extension registers; the same id omp's former built-in provider used. */
export const PROVIDER_ID = "factory-droid";

/**
 * Extension-owned API id for chat models on an omp without a built-in
 * `factory-droid` provider: built-in api names are reserved for the host.
 */
export const PROVIDER_API = "factory-droid-ext";

/**
 * API id of the host's built-in `factory-droid` chat models. When the
 * extension takes over that provider its chat models keep this api, so every
 * consumer keyed on it behaves as for the built-in, and the provider's
 * `stream` hook carries the requests.
 */
export const BUILT_IN_API = "factory-droid-agent";

/**
 * Base URL of the provider's rows. The transport picks Factory's host per
 * account and never sends here; a request that omp builds itself for a row
 * (`api` or `transport` set in `models.yml`, before `rows.ts` could route it)
 * fails to resolve instead of reaching Factory with omp's own headers.
 */
export const PROVIDER_BASE_URL = "https://factory-droid.invalid";

/** Login display name. */
export const PROVIDER_NAME = "Factory Droid (unofficial)";

/** Shown once per process when the provider registers, and at login. */
export const ACCOUNT_RISK_NOTICE =
	"omp-factory is UNOFFICIAL: it signs in to your Factory account and talks to Factory's LLM proxy the way the droid CLI does. Factory may block third-party clients, which can put the account at risk.";
