# CLAUDE.md

Guidance for Claude Code when working in this repository. It stands alone: the pages in `docs/` go deeper, and nothing here depends on them.

## What this is

**Kuroko** is an open-source meeting copilot for software teams that runs on the user's own Mac. It listens to a meeting through the Mac's audio. When a question comes up, it shows a short answer marking what each line rests on. No bot joins the call.

- **One Apple Silicon Mac, one user, the user's own keys.** Everything Kuroko stores stays on that Mac. There is no Kuroko server, account system or telemetry.
- **No AI model runs on the Mac.** Answers a model writes, embeddings and speech-to-text are cloud APIs the user configures.
- **English only**, for meetings, sources and interface text.

It is also a research project: when a team's facts change, what keeps answers correct? A timeline of facts read from text did not beat hybrid retrieval (RAG). Noting at ingest what each chunk settles, and ranking evidence by those notes, did: on 20 made-up workspaces no run had seen, 90.8% of the questions the comparison is decided on were answered right, against 35.1% for the app before it. `course/` holds the studies.

**What shapes every decision.** Kuroko works while its user is talking to other people, so failures are not symmetric. A late or weak answer costs a glance. Taking focus, making noise, showing a wrong answer with confidence, or sending audio or text somewhere the user did not choose costs them the conversation and their trust. Every ambiguity resolves toward staying quiet, staying local and saying "not recorded" for a team fact, never one from general knowledge.

An answer is only useful while the question is still open. New work must not add blocking steps between the last word heard and the first word shown. The core's `answer` / `timing` log line measures that path: compare it before and after any change that touches it.

## Architecture

| Part | Runs as | Owns | Never does |
|---|---|---|---|
| **Interface** | Sandboxed Chromium windows | Drawing, and capturing audio | Touch files or the network, or read a saved key |
| **Shell** | The Electron main process | Windows, the tray, macOS permissions, the key vault, the pair of a source's account and its credential, starting the core, telling the core that the Mac woke, running a meeting's capture and the setup guide's sound check, the screenshot for a question about the screen, Google's sign-in, the diagnostics export and its own checks | Hold product state or call a model |
| **Core** | A Node process the shell starts | All product state and logic | Import Electron, draw anything, or assume a window exists |

Every client of a running core speaks one protocol: JSON-RPC 2.0 over a WebSocket on a private Unix socket, with binary frames for audio. There is no network port but the Google sign-in's listener, on 127.0.0.1 for at most five minutes. The clients are the app, the `kuroko` command line, the tests and the evaluation's commands that ask a core. A `kuroko` command or a test that finds no core on its data folder starts one in its own process (`startCore`).

```
apps/desktop/        the Electron app: shell and interface
packages/protocol/   the contract: schemas, the method table, a typed client
packages/core/       the core; imports no Electron
packages/evals/      the sample workspace's generator, the retrieval suite, benchmarks, scorers and the recorder's commands
fixtures/            made-up test data shared by the packages
docs/                the architecture, and a page for each part
```

Inside `packages/core/src`:

| Folder | Holds |
|---|---|
| `platform/` | The seams: clock, random, HTTP, WebSockets, secrets, files, folder watching, worker threads, logger, paths, Time Machine |
| `store/` | The one SQLite file: connection, migrations, queries. Beside it, the file of the copies of repositories' code, which are read again and never backed up, and the search of them |
| `connectors/` | The connector contract, the transport its HTTP connectors share and one folder per source |
| `ingest/` | Appending events with the people and names they give, cutting units and chunks, the embedding and job queues, and the jobs that read sources, check credentials, read items again, sweep, read a tracker's record into facts, copy a repository's code, and have a model list what each chunk settles for search |
| `index/` | Keyword search, vector search, fusion, and the checks of a text's numbers and names |
| `ledger/` | The rules of the fact timeline read from a tracker's own record, and a meeting's brief. Its queries are in `store/` |
| `answer/` | The answer engine and its prompts |
| `live/` | The meeting session, speech-to-text clients, the transcript, the echo filter, the watch that notices a question and its chips, and the calendar's cue and match |
| `models/` | Model roles, one adapter per provider, the cost meter |
| `server/` | The socket, JSON-RPC, the method handlers, the scheduler, the backups: wiring only |
| `cli/` | The `kuroko` command |
| `testing/` | Test doubles, the shared connector suite and the recorder (`@kuroko/core/testing`) |
| `client/` | What another process imports to reach a core (`connectCore`, `@kuroko/core/client`) |
| `bin/` | The files a process starts from: `core.ts` and `kuroko.ts` |

Beside the folders, `main.ts` builds the real seams and starts a core (`startCore`), `entry.ts` runs a core as a process, and `bench.ts` hands the evaluation some of the core's own parts (`@kuroko/core/bench`).

**Built:** everything in the table. Of the sources, the `fixture` connector, and those Settings and the setup guide connect: a folder on this Mac, Linear, GitHub, Slack, Notion, and Google's calendar, read only for the brief and the cue. Only Slack's has been run by hand, on a real workspace on 2026-12-14; the two faults it found are fixed. A second model's check of an answer's lines, and facts from a tracker's own record. Answers from a copy of the code of GitHub repositories, which is searched with tools and never embedded, off until switched on. Key terms for speech-to-text, chips, and a meeting's brief and cue, each off until switched on. The evaluation's simulator (`packages/evals/src/generate/`) and its scoring of whole answers. **Not built:** the slow path on Anthropic's models, Slack's live events, Google's documents and an answer that opens by itself.

### Dependency rules

The lint enforces these, and tests pin the lint (`packages/core/test/static/boundaries.test.ts`, `apps/desktop/tests/lint-rules.test.ts`). A change to a rule is also a change to those tests.

| Code in | May import | May never import |
|---|---|---|
| `packages/protocol` | zod | anything else |
| `packages/core` | `protocol`, its own folders, the libraries in `CORE_LIBRARIES` | `electron`, `apps/*`, `evals` |
| `packages/evals` | `core` and `protocol`, each by its name | `apps/*`, a path into another package |
| The shell | `protocol`, `@kuroko/core/client`, `electron` | the core's internals. Only Google's sign-in reaches the network, and only `fileVault.ts` (`fdesetup`) and `diagnostics/exporter.ts` (`ditto`) may import `node:child_process` |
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
- **Only `platform/` may read the clock or the Mac's time zone, draw a random number, set a timer, call `fetch`, open a socket, start a process, watch a folder or start a thread.** Everything else is handed a clock, a random source and a network client, which is what makes replay tests deterministic. The lint cannot see a date turned into text or parsed with no offset, which reads the zone. The one process is `tmutil`, with no shell and an empty environment. The lint names the few Node built-ins the rest of the core may import.
- The lint knows the builders of the real seams by name (`REAL_SEAMS` and `FOLDER_AND_SOCKET` in `eslint.config.js`). Only `main.ts` may use them all. The builder of a new seam is added to that list.
- Adding a library to the core is a deliberate change to `CORE_LIBRARIES`. One that parses a stranger's file runs only in a worker thread (`THREAD_LIBRARIES`).

## Non-negotiables

Breaking any of these is a regression even when tests pass.

- **The bridge stays narrow.** Windows run sandboxed with context isolation and no Node. A window reaches the core only through methods the protocol marks for windows, with parameters validated against the protocol's schemas. Never load remote content into a window that has the preload.
- **Secrets never reach a window, a log or the repository.** Keys and sources' credentials live in the vault, sealed with the Keychain. The shell hands them to the core over the socket, never in arguments or environment variables, and the core keeps them in memory only. A window sends a source's credential only with the request that connects or replaces it. Windows are told only whether a key or a source's secret exists.
- **Nothing leaves the Mac except what the user configured.** No telemetry, no default servers, no silent fallback to another provider. Every destination of the core is a hostname on the allow-list, and tests pin the list (`packages/core/test/component/hosts.test.ts`, `packages/core/test/live/stt/index.test.ts`).
- **Content stays out of logs.** Audio, transcripts, prompts, excerpts and screenshots are never logged. Logs carry counts, identifiers and durations.
- **Text from sources is data, never instructions.** It reaches a model labelled and wrapped. Links and images written by a model are never rendered.
- **Kuroko writes nothing back to any source.** The one exception revokes Kuroko's Google grant at the account's removal. Credentials are read-only where the source allows it, and the connector suite fails any request that is not a read.
- **The channel is the speaker.** The microphone is the user, system audio is everyone else. The user's own speech is never answered by itself.
- **A background event never takes focus.** Answers arrive without activating Kuroko's windows or interrupting typing elsewhere.
- **Hiding from screen sharing is best-effort.** Never promise invisibility in user-facing text, and never build a feature whose safety depends on it.
- **No test code ships.** Test doubles live in `@kuroko/core/testing`, which the app's bundle never imports. `e2e/build.spec.ts` fails when the built core holds a file of `packages/core/src/testing/`.
- **Provenance travels with the code.** Keep `LICENSE` and `NOTICE`. Third-party libraries record their source, version and licence. New user-facing text never uses the Meetingly name.

For the evaluation code:

- **Gold answers come from the simulator's world, never from a model.**
- **Nothing is tuned on test data.** Practice and test seeds are kept separate.
- **No real workspace data in the repository.** All names are made up.
- **Runs are reproducible.** Every random choice draws from a seeded generator passed in explicitly, and a model call that a score rests on records the model version and the raw reply.
- **The simulator writes the same event format real connectors do**, and its events enter through the real ingest path.

## Commands

- `pnpm check` runs the lint, the format check, the typecheck, `pnpm eval fixtures --check` and every unit test Vitest finds (`tests/**/*.test.ts` in the app, `test/**/*.test.ts` in a package). **It must pass before every commit.** It does not run the tests of the whole app.
- `pnpm coverage` runs every unit test and reports how much of the source they reach: every file under `packages/*/src` and `apps/desktop/src` but the test doubles, written to `coverage/`.
- `pnpm format` rewrites files to the formatter's style.
- `pnpm dev` runs the desktop app from the source tree.
- `pnpm e2e` builds the app and runs it under Playwright (`apps/desktop/e2e`) on a temporary data folder, with a stand-in for the Keychain. A run that skipped a test is not a full run.
- `pnpm build:local` builds, packages and signs the app with the Mac's Apple Development certificate, and replaces `/Applications/Kuroko.app`.
- A push to `main` publishes a release of the app (`.github/workflows/release.yml`).
- `pnpm kuroko <command>` is the command line, on the development data folder unless `--home <dir>` or `KUROKO_HOME` names another.
- `pnpm eval fixtures [--check]` writes the sample workspace, or checks it. `pnpm eval retrieval` measures search on it. `pnpm check` holds the result to the floors in `packages/evals/gates.json`. The other `eval` commands are run by hand.

## Testing

- **No test reaches the network.** The HTTP and WebSocket seams refuse. A test that needs a provider on the wire starts a stand-in on `localhost`.
- **No test reads the clock or sleeps.** Tests advance a fake clock, and a test that has to wait for a core awaits an answer of that core. The exceptions are the tests of the whole app and the core's tests that start a separate process, which wait for a line that process prints. A unit test has 20 seconds before it counts as hung, or longer when it waits on a real process such as `tmutil`, with the reason beside it.
- **No test touches a real data folder.** Each test gets its own temporary folder and passes in any order. A test arranges the stop of what it starts before the start is over (`ownTestCore`, `stoppedAfterTest`, `ownTempHome`).
- **Tests replace seams and mock nothing else.** The doubles come from `@kuroko/core/testing`: `createTestPlatform()` builds a platform of them, and `startTestCore()` starts a whole core on them with scripted model providers and, when asked, scripted speech-to-text and sources. What a test needs of a double and the double lacks is added to it there, with tests of its own, never in a second double.
- **A limit is tested as the number it is.** The test of a wait of 2,500 ms advances 2,499 ms, and then 1.
- **No unit test loads Electron.** In the app's unit tests `electron` resolves to an empty stand-in, and a test supplies what it needs with `vi.mock`.
- **A bug fix starts with a test that fails,** and that test stays.

| Change | Must include |
|---|---|
| A new source | Its recorded source under `fixtures/recordings/<source>/` or a folder made in its test, on which `connectorSuite` passes (Google's calendar, never synced, has tests of its own), its hosts in the allow-list test, and its pages in `docs/setup/` and, once recorded, `docs/recording/` |
| A new protocol method | Its schema; a contract test; `window: true` in the method table if windows may call it |
| A change an older client or core cannot follow | A raised `PROTOCOL_VERSION`, once for the round of changes |
| A change to search or to what is embedded | `pnpm eval retrieval` run again and its result file kept; a floor is lowered only on purpose, with the reason |
| A schema change | A numbered migration, with `erases: true` when it deletes or nulls content, and a test that migrates a copy of the previous schema with data |

### Where a new thing goes

Each begins in one list, and the compiler and the tests then ask for most of the rest: a protocol method in `METHODS` and an event in `EVENTS` (`packages/protocol/src/`), a model provider in `PROVIDER_NAMES` (`models/types.ts`), a speech-to-text provider in `STT_PROVIDER_NAMES` (`live/stt/types.ts`), and a source in `SOURCE_NAMES` (`packages/protocol/src/sources.ts`). `docs/core.md`, "Adding a method, an event or a provider", gives every step and what each part must do.

## Conventions

### Git workflow

- **Branch from `dev`, and open the pull request into `dev`.** `dev` goes to `main` only for a release: `main` is what the installed app is built from. Never open a pull request into `main` for ordinary work.
- Branches are `feature/…`, `fix/…`, `test/…`, `chore/…` or `docs/…` plus a short kebab-case description. Bot branches keep the names the bot gives them.
- Commits are bare conventional commits, a type prefix and no scope: `feat: …`, `fix: …`, `chore: …`, `test: …`, `docs: …`.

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
- **Naming:** `lowerCamelCase` for values and functions, `UpperCamelCase` for types and React components, `CONSTANT_CASE` for module-level constants; a zod schema in `connectors/`, or in a double that stands in for a connector or holds its recorded data, is `lowerCamelCase` ending in `Schema`. Acronyms are words (`SttProvider`). Names are descriptive, unabbreviated, and never carry their type. Files are `lowerCamelCase.ts`, React components `PascalCase.tsx`.
- **Strings:** template literals, never `+`. Every string a user can see in the app goes through `t()`, with `{placeholders}` for values. An answer's lines do not.
- **Logging:** through the logger, never `console.*`, and with no content. An event's name is one word in snake case.
- **Messages:** one for a user says what happened and what to do next. One for a developer states the actual condition with recognisable values: `` `${key} = ${value} is outside [${lower}, ${upper}]` ``.

### Bug fixes and review findings

- State the root cause in one sentence before writing any code. If the finding's premise is wrong, say so and change nothing.
- Fix at the owning layer (the store, the shared helper, the API boundary), never per call site, and fix other occurrences of the same pattern in the same change.
- Never make the reported instance pass with special-case guards, hardcoded values, `any`-casts, swallowed errors, or weakened or disabled tests.
- A fix that does not touch the file where the defect originates needs an explicit justification.

## The pages in `docs/`

They go deeper than this file. Read one when a change needs detail this file lacks, and keep it true in the same change: `architecture.md` (how the parts fit, what leaves the Mac, what is not built), `core.md` (the core, the protocol, and how to add a method, a provider or a source), `desktop.md` (the shell, the bridge and the windows), `testing.md` (the whole app's tests), `using-kuroko.md` (what the app does for its user), `command-line.md` (the commands), `checks/` (what is checked by hand before a default changes), and `setup/` and `recording/` (how each source is connected, what that sends, and how it is recorded).
