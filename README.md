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
- Image generation with Factory's GPT Image and Gemini image models, when your organization allows it.
- Each model's Standard Credits rate appears beside its price in the model picker, on omp versions that show a plan rate.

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
