# Changelog

## 0.1.5

- Every Factory request now presents the same client identity: account discovery, usage and the login identity checks send the `factory-cli` user agent and client headers that chat and image requests already sent.
- Several omp processes no longer lose each other's account records. Recording one account's region and organization updates only that account in `accounts.json`, so another account's record, or the inference region and WorkOS organization of the same account, is kept.
- When omp switches to another stored Factory account inside a session, requests carry a session id, prompt cache key and safety identifier of their own instead of the previous account's. One account keeps the same values for the whole session, so its prompt cache still hits.
- An image prompt Factory's usage policy refuses fails once instead of being retried with a refreshed token and on every other stored account.

## 0.1.4

- The provider loads again on omp 19.8.4 and newer. Those versions stopped exporting several helpers the extension used, so it refused to register; it now carries its own copies.

## 0.1.3

- Each model carries its Standard Credits rate, with Factory's dated rate changes, as its plan rate; omp versions that read a model's plan rate show it beside the price in the model picker (`2×`). Older omp versions ignore it.
- Chat models name the api their requests are sent as (Anthropic Messages, OpenAI Responses or chat completions), so omp versions that read it count tokens, size image payloads and warm the prompt cache as for that api. The Gemini route and image models are unchanged.

## 0.1.2

- On omp versions whose built-in `factory-droid` provider is blocked by Factory (it sends tool names Factory's usage policy refuses, as on omp 19.8.2), the extension now takes the provider over under the same id instead of staying inactive. Stored logins and `factory-droid/<model>` selectors, including a `--model` given on the command line, keep working, and omp's log records that the built-in was replaced.
- A built-in `factory-droid` that already sends Droid's tool names is still left in place.

## 0.1.1

- The model list follows the account after `omp login factory-droid` even when omp listed models before the login: listing without a login no longer stores the offline list as the account's for two hours.
- Model discovery uses the account's residency and inference region (EU accounts are listed from Factory's EU host with their regional models), as chat requests already did.

## 0.1.0

- First release: the `factory-droid` provider for omp builds that no longer ship it. Unofficial; Factory may block third-party clients.
- Login with a Factory account (`omp login factory-droid`, WorkOS device code); the organization, residency region and inference region are resolved at login and on every token refresh.
- Chat on all four of Factory's routes (Claude, GPT and Grok, Gemini, chat-completions models), each with the request settings its upstream expects.
- The model list follows the account's feature flags, organization model policy and region.
- Tools named like `read` or `bash`, which Factory's policy refuses, are sent under Droid's tool names, and omp's identity line is left out of the system prompt.
- Account usage (Droid Core and Standard credit windows) and image generation.
- Stays inactive on omp builds that still have a built-in `factory-droid` provider. Requires omp 19.8.2 or newer.
