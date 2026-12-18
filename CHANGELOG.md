# Changelog

## 0.1.0

- First release: the `factory-droid` provider for omp builds that no longer ship it. Unofficial; Factory may block third-party clients.
- Login with a Factory account (`omp login factory-droid`, WorkOS device code); the organization, residency region and inference region are resolved at login and on every token refresh.
- Chat on all four of Factory's routes (Claude, GPT and Grok, Gemini, chat-completions models), each with the request settings its upstream expects.
- The model list follows the account's feature flags, organization model policy and region.
- Tools named like `read` or `bash`, which Factory's policy refuses, are sent under Droid's tool names, and omp's identity line is left out of the system prompt.
- Account usage (Droid Core and Standard credit windows) and image generation.
- Stays inactive on omp builds that still have a built-in `factory-droid` provider. Requires omp 19.8.2 or newer.
