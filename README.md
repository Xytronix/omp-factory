# omp-factory

> [!WARNING]
> **Unofficial. Factory may block third-party clients.**
> This extension is not made or endorsed by Factory. It signs in to your Factory account and sends requests to Factory's LLM proxy the way Factory's `droid` CLI does. Factory can refuse or restrict clients other than its own, which can put the account at risk. Use it at your own risk.

An [omp](https://github.com/can1357/oh-my-pi) extension that adds the `factory-droid` provider: sign in with a Factory account and use the Claude, GPT, Gemini, Kimi, GLM, DeepSeek and other models of its Droid subscription (Droid Core and Standard credits).

## Install

```sh
omp plugin marketplace add Xytronix/omp-factory
omp plugin install omp-factory@omp-factory
```

Or from a local clone:

```sh
git clone https://github.com/Xytronix/omp-factory
omp plugin install ./omp-factory
```

Requires omp 19.8.2 or newer. Which `factory-droid` you get depends on your omp:

- omp without a built-in `factory-droid` provider: the extension adds it.
- omp whose built-in `factory-droid` is blocked (Factory refuses its requests because of the tool names it sends, as on omp 19.8.2): the extension takes over the provider under the same id. Existing `factory-droid` logins and `factory-droid/<model>` selectors keep working; omp's log records one line saying the extension replaced the built-in. On these versions `omp login factory-droid` still runs omp's own sign-in, which stores the same login the extension uses.
- omp whose built-in `factory-droid` already sends Droid's tool names: the extension stays inactive and omp keeps using its own.

## Use

```sh
omp login factory-droid
```

(or `/login factory-droid` inside omp). The login opens Factory's sign-in page with a device code. After that, the models your account and organization can use appear in the model picker and in `omp models factory-droid`, and omp's usage view shows the account's Droid Core and Standard credit windows.

## What it does

- Every model is sent on the route Factory serves it on (Claude, GPT, Gemini or the chat-completions models), to the upstream your account's routing picks, with the request settings that route expects.
- The model list follows your account: feature flags, the organization's model policy and its region.
- omp's own identity line is not sent, and tools Factory's policy refuses by name (`read`, `bash`, `edit`, ...) are sent under Droid's tool names; calls come back under omp's names.
- GPT models edit files with omp's `apply_patch` mode, sent as Droid's `ApplyPatch` tool, unless you set `edit.mode`, a matching `edit.modelVariants` pattern, `PI_EDIT_VARIANT` or `PI_STRICT_EDIT_MODE` yourself. omp's `write` tool stays available beside it.
- Image generation with Factory's GPT Image and Gemini image models, when your organization allows it.
- Each model's Standard Credits rate appears beside its price in the model picker, on omp versions that show a plan rate.
- With several accounts, each model uses the one with the most credits left in its own pool (Droid Core or Standard). The extra usage balance is shown but never chosen for you.
- Custom headers are not sent. Whatever you, omp or another extension sets (`headers` in `models.yml`, environment variables, settings, hooks), requests carry only the headers the `droid` CLI sends, with its values. An Anthropic feature that needs a beta header `droid` does not send, such as task budgets, is therefore not available. Settings and hooks that ask for such a feature are ignored too: `omitThinking` does not hide Claude's thinking, and `providers.cacheRetention: long` keeps only the system prompt cached for an hour. The extension cannot stop omp from contacting Factory itself, with omp's own headers, when `models.yml` adds a Factory model of your own with an `apiKey` while you are not signed in, or sets `discovery` or `api: openai-completions` for Factory, so do not configure Factory there. While the extension stays inactive (see Install), omp's own provider decides which headers go out.
- Prompt caches are never refreshed between requests, because a refresh would cost credits.

The 19.9.1-xy.1 fork includes features that upstream 19.9.1 lacks: account choice by credits, hiding models your organization blocks, one login per organization of the same user, and exact token counts for earlier reasoning. On older versions the extension works without them and says so once in omp's log.

### Session status and titles

While you work on a Factory model, the extension reports whether the session is running or idle. On hosts that support `sessionManager.claimAutoTitle()`, it can also name a new session from the first 1,000 characters of your opening message. This uses credits on your Factory account. Factory and omp share one opening title request: whichever claims it first handles it, with no second request if Factory fails. Older hosts handle titles themselves.

Factory never replaces a title you set. `--no-title` stops automatic naming without stopping status updates.

The status update carries only the session's id, its status and omp's process id. It never contains messages. Subagents are not reported.

Both features are enabled by default. Set these environment variables before starting omp:

| Variable | Effect |
|---|---|
| `OMP_FACTORY_TITLE_MODEL` | Factory model ID for titles. Defaults to `gpt-6-luna` (GPT 6 Luna). Accepts any Factory text model your account can use, for example `claude-haiku-5-5` or `gemini-3.8-flash`. Unknown models and image models are never requested. If the model fails or takes longer than 10 seconds, Factory does not retry or try another model. |
| `OMP_FACTORY_SESSION_TITLE=0` | Disable Factory title generation only. omp can still name sessions unless you use `--no-title`. |
| `OMP_FACTORY_SESSION_STATUS=0` | Disable running and idle updates only. |
| `OMP_FACTORY_SESSION_SYNC=0` | Disable both Factory features, regardless of the other settings. |

For example, to disable both Factory features:

```sh
OMP_FACTORY_SESSION_SYNC=0 omp
```

If omp is killed, or the connection fails, Factory may keep showing the session as running. After `/clear` or `/fresh`, updates and titles stop until you switch to another session or start a new one.

### Generating images

omp never picks a Factory image model by itself. To generate images with Factory, set `modelRoles.image` in omp's `config.yml`:

```yaml
modelRoles:
  image: factory-droid/gpt-image-2.6-sunburst
```

### Optional: Droid tools plus a workspace MCP server

```sh
OMP_FACTORY_TOOL_NAMES=droid-mcp omp
```

With this setting, omp tools that have a Droid tool of the same role (`read`, `bash`, `edit`, `write`, `glob`, `grep`, `task`, `web_search`) still go out under Droid's names. Every other omp tool goes out as a tool of a local MCP server named `workspace` (for example `ast_grep` as `workspace___ast_grep`); MCP tools omp already has keep their own names. A call to a `workspace` tool is forwarded locally to omp and runs exactly like any other omp tool call, with omp's approvals, cancellation and history. Nothing else is installed or contacted: no Droid CLI runs, and requests carry the same sign-in and headers as without the setting. omp's prompts keep naming tools the omp way. Unset, tools are named as described above.

## Development

```sh
bun install
bun x tsc --noEmit -p tsconfig.json
bun test
```

`src/registry/registry.json` holds Factory's model registry and per-route request settings; `bun scripts/generate-registry.ts` regenerates it from the pinned omp catalog.

## License

MIT. Based on code from [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT); see `LICENSE`.
