/** The omp release this extension was built and tested against. */
export const TESTED_OMP_VERSION = "19.8.2";

/** The oldest omp release the extension registers on. */
export const MIN_OMP_VERSION = "19.8.2";

/** Provider id the extension registers; the same id omp's former built-in provider used. */
export const PROVIDER_ID = "factory-droid";

/** Extension-owned API id: built-in api names are reserved for the host. */
export const PROVIDER_API = "factory-droid-ext";

/** Login display name. */
export const PROVIDER_NAME = "Factory Droid (unofficial)";

/** Shown once per process when the provider registers, and at login. */
export const ACCOUNT_RISK_NOTICE =
	"omp-factory is UNOFFICIAL: it signs in to your Factory account and talks to Factory's LLM proxy the way the droid CLI does. Factory may block third-party clients, which can put the account at risk.";
