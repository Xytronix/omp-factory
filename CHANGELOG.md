# Changelog

## Unreleased

- The image models Nano Banana 3 and Nano Banana 2.1 are available when your organization allows image generation. A policy that names Gemini 3 Pro Image also applies to Nano Banana 2.1, unless it names Nano Banana 2.1 itself.
- Gemini image edits keep more of the original picture: the request now carries droid 1.42.0's full edit instructions.
- GLM-5.4, Mistral 5 Flash, Mistral 5 Nano, MiniMax M3.1 Flash and Ergo 1.0 show their list price instead of $0.
- Muse Spark 1.2 accepts images.
- Gemini 4 Neon's context window is 983,040 tokens, as in droid, instead of 1,048,576.

## 0.1.9

- These models are available on accounts Factory has enabled them for:
  - Claude Opus 5.6 (1.6×) and Claude Sonnet 5.6 (0.8×).
  - GPT-6.3 Astra (3.2×) and its Fast Mode (6.4×).
  - GPT-6.2 Astra (3.2×), its Fast Mode (6.4×) and Ultra Fast (9.6×).
  - GPT-6.2 Sol (0.8×), its Fast Mode (1.6×) and Ultra Fast (2.4×).
  - Gemini Helium (0.6×) and Ergo 1.0 (0.4×).
  - From Droid Core: GLM-5.4 (0.56×), Mistral 5 Flash (0.084×), Mistral 5 Nano (0.042×) and MiniMax M3.1 Flash (0.06×).
- DeepSeek V4.1 Flash 1214 shows its published rate of 0.1× instead of 0.12×.

## 0.1.8

- Chat and image requests go to `prem.factory.ai`, the host the current droid CLI (1.42.0) uses. Login, usage and model discovery stay on `api.factory.ai`, and EU accounts keep their EU host.
- Requests report client version 1.42.0.
- DeepSeek V4.1 Flash 1214 (Droid Core) is available.

## 0.1.7

- New opt-in `OMP_FACTORY_TOOL_NAMES=droid-mcp`: omp tools with a Droid counterpart go out under Droid's names as before, and every other tool goes out as `workspace___<name>`, a tool of a local `workspace` MCP server the extension runs inside omp. Calls still run in omp with its approvals, cancellation and session history, and MCP tools omp already has keep their names. omp's prompts keep naming tools the omp way in this mode.
- Unset, tools are named as before.

## 0.1.6

- Requests now match the current droid CLI release, 1.38.0: they report client version 1.38.0, and every route sends the headers droid sends there, with the same names and capitalisation and nothing else. The Anthropic and OpenAI routes no longer carry the extra headers omp adds for other providers, or the user metadata omp passes along.
- Chat requests carry droid's turn id, which stays the same through a turn's tool calls, and its turn trigger. The session id is a standard v4 UUID. Every route, Gemini included, reports the registry route order on a session's first request and the session lock after that.
- Request bodies list their fields in droid's order on all four routes. Anthropic betas follow droid's order, context management is no longer requested, and the models droid asks for thinking progress updates on (Fable 5, Fable 5.1, Opus 5.5, Opus 5.5 Fast) get them.
- On the OpenAI Responses route the system prompt is sent as the first input message, with only Droid's identity sentence left in `instructions`, as droid does. Gemini system prompt blocks are separated by a blank line.
- Image requests carry the turn id of the chat turn that asked for them, droid's tool-call marker and its full image instruction, and no longer send the model's headers or an explicit `Accept`.
- Login, token refresh, account discovery and usage requests send exactly the headers droid sends on each of them, with droid's user agent instead of omp's.
- `factory-droid/gpt-5.4` works again on omp 19.8.4. That omp lists the model with a 1M context window, larger than the 922k Factory serves, and every request was refused as if the model had been listed for another region.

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
