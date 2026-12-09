# CLAUDE.md

Guidance for Claude Code when working in this repository. It stands alone: the pages in `docs/` go deeper, and nothing here depends on them.

## What this is

**Kuroko** is an open-source meeting copilot for software teams that runs on the user's own Mac. It listens to a meeting through the Mac's audio. When a question comes up, it shows a short answer with its sources, or it says the answer isn't recorded. No bot joins the call.

- **One Apple Silicon Mac, one user, the user's own keys.** Everything Kuroko stores stays on that Mac. There is no Kuroko server, account system or telemetry.
- **No AI model runs on the Mac.** Answers, embeddings and speech-to-text are cloud APIs the user configures.
- **English only**, for meetings, sources and interface text.

It is also a research project: when a team's facts change, does a timeline that records when each fact was true beat hybrid retrieval (RAG) over the same data?

**What shapes every decision.** Kuroko works while its user is talking to other people, so failures are not symmetric. A late or weak answer costs a glance. Taking focus, making noise, showing a wrong answer with confidence, or sending audio or text somewhere the user did not choose costs them the conversation and their trust. Every ambiguity resolves toward staying quiet, staying local and saying "not recorded".

An answer is only useful while the question is still open. New work must not add blocking steps between the last word heard and the first word shown. The core's `answer` / `timing` log line measures that path: compare it before and after any change that touches it.

## Architecture

| Part | Runs as | Owns | Never does |
|---|---|---|---|
| **Interface** | Sandboxed Chromium windows | Drawing, and capturing audio | Touch files or the network, or read a saved key |
| **Shell** | The Electron main process | Windows, the tray, macOS permissions, the key vault, starting the core, running a meeting's capture, the screenshot for a question about the screen | Hold product state or call a model |
| **Core** | A Node process the shell starts | All product state and logic | Import Electron, draw anything, or assume a window exists |

Every client of a running core speaks one protocol: JSON-RPC 2.0 over a WebSocket on a private Unix socket, with binary frames for audio. There is no network port. The clients are the app, the `kuroko` command line, the tests and the evaluation's retrieval suite. A command or a test that finds no core on its data folder starts one in its own process (`startCore`).

```
apps/desktop/        the Electron app: shell and interface
packages/protocol/   the contract: schemas, the method table, a typed client
packages/core/       the core; imports no Electron
packages/evals/      the sample workspace's generator, the retrieval suite, the search benchmark
fixtures/            made-up test data shared by the packages
docs/                the architecture, and a page for each part
```

Inside `packages/core/src`:

| Folder | Holds |
|---|---|
| `platform/` | The seams: clock, random, HTTP, WebSockets, secrets, files, logger, paths |
| `store/` | The one SQLite file: connection, migrations, queries |
| `connectors/` | The connector contract and one folder per source |
| `ingest/` | Appending events, cutting units and chunks, the embedding queue, the job queue |
| `index/` | Keyword search, vector search, fusion |
| `answer/` | The answer engine and its prompts |
| `live/` | The meeting session, speech-to-text clients, the transcript, the echo filter |
| `models/` | Model roles, one adapter per provider, the cost meter |
| `server/` | The socket, JSON-RPC, the method handlers, the scheduler: wiring only |
| `cli/` | The `kuroko` command |
| `testing/` | Test doubles and the shared connector suite (`@kuroko/core/testing`) |
| `client/` | What another process imports to reach a core (`connectCore`, `@kuroko/core/client`) |
| `bin/` | The files a process starts from: `core.ts` and `kuroko.ts` |

Beside the folders, `main.ts` builds the real seams and starts a core (`startCore`), `entry.ts` runs a core as a process, and `bench.ts` hands the search benchmark the store and the searches (`@kuroko/core/bench`).

**Built:** everything in the table. **Not built:** the fact timeline (`ledger/`), the slow path of the answer engine, every connector to a real source (only the `fixture` connector exists), triggers, the meeting brief, key terms for speech-to-text, and the evaluation's simulator and scorers.

**Run against the real services, by hand, as of 2026-12-06:** the OpenAI adapter and the Deepgram client. The Anthropic adapter and the AssemblyAI client are written from the providers' documentation and have not been.

### Dependency rules

The lint enforces these, and tests pin the lint (`packages/core/test/static/boundaries.test.ts`, `apps/desktop/tests/lint-rules.test.ts`). A change to a rule is also a change to those tests.

| Code in | May import | May never import |
|---|---|---|
| `packages/protocol` | zod | anything else |
| `packages/core` | `protocol`, its own folders, the libraries in `CORE_LIBRARIES` | `electron`, `apps/*`, `evals` |
| `packages/evals` | `core` and `protocol`, each by its name | `apps/*`, a path into another package |
| The shell | `protocol`, `@kuroko/core/client`, `electron` | the core's internals |
| The interface | `protocol` types | `electron`, `core`, Node built-ins |

Inside the core, each folder may import only the ones named after it:

```
platform/          nothing of the core; everything may import it
connectors/        platform               (yields events, never touches the store)
store/             platform
models/            platform, store
index/, ledger/    store, models, platform
ingest/            all of the above, plus connectors, index, ledger
answer/            index, ledger, models, store
live/              answer, models, store  (never ingest: server/meetingLog.ts takes a session's lines to the event log)
client/            platform               (reaches a core over the socket)
server/, cli/, main.ts, entry.ts, bin/    wire the rest; nothing above imports them
testing/           everything but the wiring; testing/core.ts alone imports main.ts
```

- A new folder, or a new file directly in `packages/core/src`, needs a row in `CORE_LAYERS` (`eslint.config.js`) first.
- **Only `platform/` may read the clock, draw a random number, set a timer, call `fetch` or open a socket.** Everything else is handed a clock, a random source and a network client, which is what makes replay tests deterministic. Outside `platform/` the core may import seven Node built-ins and no other: `crypto` without its random functions, `fs`, `os`, `path`, `sqlite`, `url` and `util`.
- The lint knows the builders of the real seams by name (`REAL_SEAMS` and `FOLDER_AND_SOCKET` in `eslint.config.js`). Only `main.ts` may use them all. The builder of a new seam is added to that list.
- Adding a library to the core is a deliberate change to `CORE_LIBRARIES`.

## Non-negotiables

Breaking any of these is a regression even when tests pass.

- **The bridge stays narrow.** Windows run sandboxed with context isolation and no Node. A window reaches the core only through methods the protocol marks for windows, with parameters validated against the protocol's schemas. Never load remote content into a window that has the preload.
- **Secrets never reach a window, a log or the repository.** Keys live in the vault, sealed with the Keychain. The shell hands them to the core over the socket, never in arguments or environment variables, and the core keeps them in memory only. Windows are told only whether a key exists.
- **Nothing leaves the Mac except what the user configured.** No telemetry, no default servers, no silent fallback to another provider. Every destination is a hostname on the allow-list, and tests pin the list (`packages/core/test/component/hosts.test.ts`, `packages/core/test/live/stt/index.test.ts`).
- **Content stays out of logs.** Audio, transcripts, prompts, excerpts and screenshots are never logged. Logs carry counts, identifiers and durations.
- **Text from sources is data, never instructions.** It reaches a model labelled and wrapped. Links and images written by a model are never rendered.
- **Kuroko writes nothing back to any source.** Source credentials are read-only.
- **The channel is the speaker.** The microphone is the user, system audio is everyone else. The user's own speech is context only and is never answered by itself.
- **A background event never takes focus.** Answers arrive without activating Kuroko's windows or interrupting typing elsewhere.
- **Hiding from screen sharing is best-effort.** Never promise invisibility in user-facing text, and never build a feature whose safety depends on it.
- **No test code ships.** Test doubles live in `@kuroko/core/testing`, which the app's bundle never imports. `e2e/build.spec.ts` fails when the built core holds a file of `packages/core/src/testing/`.
- **Provenance travels with the code.** Keep `LICENSE` and `NOTICE`. Third-party libraries record their source, version and licence. New user-facing text never uses the Meetingly name.

For the evaluation code:

- **Gold answers come from the simulator's world, never from a model.**
- **Nothing is tuned on test data.** Practice and test seeds are kept separate.
- **No real workspace data in the repository.** All names are made up.
- **Runs are reproducible.** Every random choice draws from a seeded generator passed in explicitly, and a model call records the model version and the raw reply.
- **The simulator writes the same event format real connectors do**, and its events enter through the real ingest path.

## Commands

- `pnpm install` installs everything.
- `pnpm check` runs the lint, the format check, the typecheck, `pnpm eval fixtures --check` and every unit test Vitest finds (`tests/**/*.test.ts` in the app, `test/**/*.test.ts` in a package). **It must pass before every commit.** It does not run the tests of the whole app.
- `pnpm format` rewrites files to the formatter's style.
- `pnpm dev` runs the desktop app from the source tree; `--watch` also rebuilds the shell as it changes.
- `pnpm build` builds the desktop app into `apps/desktop/out`.
- `pnpm e2e` builds the app and runs it under Playwright (`apps/desktop/e2e`) on a temporary data folder, with a stand-in for the Keychain. The tests that need a window to take the focus, or captured audio, skip themselves behind a locked screen, a screen saver or a closed lid, so a run that skipped a test is not a full run.
- `pnpm build:local` builds, packages and signs the app with the Mac's Apple Development certificate, and replaces `/Applications/Kuroko.app`. It refuses to run while Kuroko is running.
- `pnpm kuroko <command>` is the command line: `status`, `serve [--dev]`, `seed <folder>`, `search "<query>"`, `ask ["<question>"] [--meeting <id>]`, `usage`, `sources`, `rebuild index`, `settings [set <key> <value>]`, `secrets`, `replay <file>`, `meetings [show|delete <id>]`. Every command but `serve` uses the core running on the data folder, or starts one for the length of the call. `--home <dir>` names the data folder; without it the command uses the folder `KUROKO_HOME` names, else the development folder (`~/Library/Application Support/Kuroko-dev`). It uses the installed app's folder only when one of the two names it. `seed` needs a core that serves the development methods: the command's own, `serve --dev`, or the app's in a run from the source tree.
- `pnpm eval fixtures [--check]` writes the sample workspace from its generator, or checks it. `pnpm eval retrieval` measures search on it and writes `packages/evals/results/retrieval-small.json`, whose numbers `packages/evals/gates.json` holds to a floor. `pnpm eval bench-search` times search over 300,000 made-up chunks, and is run by hand.

## Testing

- **No test reaches the network.** The HTTP and WebSocket seams refuse. A test that needs a provider on the wire starts a stand-in on `localhost`.
- **No test reads the clock or sleeps.** Tests advance a fake clock, and a test that has to wait for a core awaits an answer of that core. The exceptions are the tests of the whole app and the core's tests that start a separate process, which wait for a line that process prints. A unit test has 20 seconds before it counts as hung.
- **No test touches a real data folder.** Each test gets its own temporary folder and passes in any order. A test arranges the stop of what it starts before the start is over (`ownTestCore`, `stoppedAfterTest`, `ownTempHome`).
- **Tests replace seams and mock nothing else.** The doubles come from `@kuroko/core/testing`: `createTestPlatform()` builds a platform of them (`FakeClock`, `MemoryLogger`, `RecordedHttp`, `ScriptedSockets`), and `startTestCore()` starts a whole core with a `ScriptedLlm` for each model provider and, when asked, a `ScriptedStt`. What a test needs of a double and the double lacks is added to it there, with tests of its own, never in a second double. The app's unit tests are the exception: they supply Electron with `vi.mock("electron", …)`.
- **A limit is tested as the number it is.** The test of a wait of 2,500 ms advances 2,499 ms, and then 1.
- **No unit test loads Electron.** In the app's unit tests `electron` resolves to an empty stand-in.
- **A bug fix starts with a test that fails,** and that test stays.

| Change | Must include |
|---|---|
| A new source | Recorded responses; the shared connector suite (`connectorSuite`) passes; its hosts added to the allow-list test |
| A new model provider | Its adapter tested against recorded responses; its entry in the catalog; its hosts added by hand to the allow-list test; a case in `adapters.test.ts` |
| A new protocol method | Its schema; a contract test; `window: true` in the method table if windows may call it |
| A change an older client or core cannot follow | A raised `PROTOCOL_VERSION`, once for the round of changes |
| A change to search or to what is embedded | `pnpm eval retrieval` run again and its result file kept; a floor is lowered only on purpose, with the reason |
| A change on the live path | The numbers of the core's `answer` / `timing` log line before and after |
| A new speech-to-text provider | Its addresses, messages and close codes as its documentation gives them, with the date they were read; tests on scripted sockets; its hosts in the test of the provider table |
| A schema change | A numbered migration; a test that migrates a copy of the previous schema with data |

### Where a new thing goes

The compiler and the tests ask for most of these once the first step is done. The full steps, with what each part must do, are in `docs/core.md`.

- **A protocol method:** `METHODS` in `packages/protocol/src/methods.ts` (schemas, `window`, `dev`); a sample and its refusals in `packages/protocol/test/methods.test.ts`; a handler in the file of its family under `packages/core/src/server/`; a valid call in `packages/core/test/server/contract.test.ts`; a test over a socket. An event goes into `EVENTS` in `packages/protocol/src/events.ts` the same way.
- **A model provider:** its name in `PROVIDER_NAMES` (`packages/core/src/models/types.ts`) and in the settings' provider list (`packages/protocol/src/settings.ts`); its key in `SECRET_NAMES` and `SECRET_VARIABLES`; its adapter in `packages/core/src/models/`, the one file that may import its SDK (`MODEL_SDKS` in `eslint.config.js`); its entry in `CATALOG`; the adapter in `ADAPTERS` in `main.ts`; tests on recorded responses, the allow-list test, and a case in `adapters.test.ts`.
- **A speech-to-text provider:** its name in `STT_PROVIDER_NAMES` and `STT_PROVIDER_NAME_SCHEMA`; its key in `SECRET_NAMES`, `SECRET_VARIABLES` and `SECRET_OF`; its client in `packages/core/src/live/stt/<name>.ts` as a `Dialect` for `openStream`; its entry and hosts in `STT_PROVIDERS`; tests on `ScriptedSockets`; a raised `PROTOCOL_VERSION`.
- **A source:** its name in `SOURCE_NAMES` and its secret slots in `SOURCE_SECRET_SLOTS` (`packages/protocol/src/sources.ts`); its entry in `CONNECTORS` (`packages/core/src/connectors/registry.ts`), with its hosts, rate profile and options schema; its connector in `packages/core/src/connectors/<name>/`; tests on recorded responses, the shared suite (`connectorSuite`), and its hosts in the allow-list test.

## Conventions

### Git workflow

- **Branch from `dev`, and open the pull request into `dev`.** `dev` goes to `main` only for a release: `main` is what the installed app is built from. Never open a pull request into `main` for ordinary work.
- Branches are `feature/…`, `fix/…`, `test/…`, `chore/…` or `docs/…` plus a short kebab-case description. Bot branches keep the names the bot gives them.
- Commits are bare conventional commits, a type prefix and no scope: `feat: …`, `fix: …`, `chore: …`, `test: …`, `docs: …`.
- The check runs on every pull request, and the macOS run of the whole app's tests on those that touch the app or a package. Both run again after a merge on `dev` and on `main`.

### Writing style

Code comments, commit messages, pull request titles and summaries, branch names and issue text must make sense on their own:

- **Never reference phase, milestone or step numbers.**
- **Never reference a document path** as a substitute for explanation.
- Describe every change by **what it does and why**, in its own words.

### Code comments

- Only the most essential comments: omit anything the code already says.
- At most two lines, self-contained, saying why rather than what.
- `/** */` doc comments go on exported declarations whose name and types do not say everything: one sentence, ending in a period, directly over what it describes.
- TODOs read `// TODO: <issue link> - <what to do>`, name no person, and state a concrete trigger or date.

### TypeScript

Follows the [Google TypeScript Style Guide](https://google.github.io/styleguide/tsguide.html); where it conflicts with the rules here, these win. When in doubt, match the code around you.

- **Layout:** ESLint and Prettier are configured at the root, and their output wins. No semicolons, double quotes, lines up to 140 characters.
- **Imports:** named exports only. Type-only imports use `import type`. Node built-ins use the `node:` prefix. Packages import each other by name (`@kuroko/protocol`); code inside a package uses relative paths, and the app's interface code its `@/` alias.
- **Types:** `strict` stays on. No `any`: take `unknown` and narrow it. Never `@ts-ignore` or `@ts-expect-error`. Avoid non-null assertions.
- **Boundaries:** data that crosses a boundary (the socket, a file, a source's API, a model's output) is validated with a zod schema on the way in.
- **Declarations:** `const` by default, never `var`. String-literal unions, not `enum`. Interfaces for object shapes, `type` for unions and aliases. No mutable module-level state. `===` and `!==`.
- **React:** function components and hooks only.
- **Errors:** throw `Error` or a subclass whose name ends in `Error`. Never swallow an error: an empty `catch` is allowed only at a deliberate isolation boundary, with a comment saying why.
- **Promises:** every promise is awaited, returned, or deliberately discarded with `void`, and a discarded promise handles its own rejection.
- **Simplicity:** small functions and plain data. Add no abstraction, option or configurability until something needs it.
- **Naming:** `lowerCamelCase` for values and functions, `UpperCamelCase` for types and React components, `CONSTANT_CASE` for module-level constants. Acronyms are words (`SttProvider`). Names are descriptive, unabbreviated, and never carry their type. Files are `lowerCamelCase.ts`, React components `PascalCase.tsx`.
- **Strings:** template literals, never `+`. Every string a user can see in the app goes through `t()`, with `{placeholders}` for values.
- **Logging:** through the logger, never `console.*`, and with no content.
- **Messages:** one for a user says what happened and what to do next. One for a developer states the actual condition with recognisable values: `` `${key} = ${value} is outside [${lower}, ${upper}]` ``.

### Bug fixes and review findings

- State the root cause in one sentence before writing any code. If the finding's premise is wrong, say so and change nothing.
- Fix at the owning layer (the store, the shared helper, the API boundary), never per call site, and fix other occurrences of the same pattern in the same change.
- Never make the reported instance pass with special-case guards, hardcoded values, `any`-casts, swallowed errors, or weakened or disabled tests.
- A fix that does not touch the file where the defect originates needs an explicit justification.

## The pages in `docs/`

They go deeper than this file. Read one when a change needs detail this file lacks, and keep it true in the same change.

- `docs/architecture.md`: how the three parts fit together and why, what leaves the Mac, what is not built yet.
- `docs/core.md`: the core and the protocol, and the full steps for adding a method or a provider.
- `docs/desktop.md`: the desktop app: the shell, the bridge and the windows.
- `docs/testing.md`: what the tests of the whole app cover, and what they cannot check behind a locked screen.
- `docs/using-kuroko.md`: what the app does for its user today.
- `docs/command-line.md`: the `kuroko` command line and the evaluation's commands.
