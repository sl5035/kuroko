# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

**Kuroko** is an open-source meeting copilot for software teams that runs on the user's own Mac. It listens to a meeting through the Mac's audio. When a question comes up, it shows a short answer with sources from the team's Slack, GitHub, Linear, documents and past meetings, or it says the answer isn't recorded. No bot joins the call. It is named after kabuki's kuroko, the black-clad stagehands who help actors in plain sight and are, by convention, invisible.

- **One Apple Silicon Mac, one user, the user's own keys.** Everything Kuroko stores stays on that Mac. There is no Kuroko server, account system or telemetry.
- **No AI model runs on the Mac.** Answers, embeddings and speech-to-text are cloud APIs the user configures.
- **English only**, for meetings, sources and interface text.

The code is also a research project: when a team's facts change, does a timeline that records when each fact was true beat hybrid retrieval (RAG) over the same data? It is evaluated on synthetic project histories with known answers.

### The context that shapes every decision

Kuroko works while its user is talking to other people, so the two kinds of failure are not symmetric. A late or weak answer costs a glance. Anything that interrupts or exposes the user costs them the conversation and their trust in the tool: taking focus, making noise, showing a wrong answer with confidence, or sending audio or text somewhere they did not choose. Every ambiguity resolves toward staying quiet, staying local and saying "not recorded".

An answer is only useful while the question is still open. New work must not add blocking steps between the last word heard and the first word shown. The core's `answer` / `timing` log line measures that path; compare it before and after any change that touches it.

## Architecture

Kuroko has three parts. The first two are the Electron app; the third runs in the app as a separate process.

| Part | Runs as | Owns | Never does |
|---|---|---|---|
| **Interface** | Sandboxed Chromium windows | Drawing, and capturing audio | Touch files or the network, or read a saved key |
| **Shell** | The Electron main process | Windows, the tray, macOS permissions, the key vault, starting the core, running a meeting's capture, taking the screenshot for a question about the screen | Hold product state or call a model |
| **Core** | A Node process the shell starts | All product state and logic | Import Electron, draw anything, or assume a window exists |

Every client of a running core uses one protocol: JSON-RPC 2.0 over a WebSocket on a private Unix socket, with binary frames for audio. The clients are the app, the `kuroko` command line, the tests that start a core, and the evaluation's retrieval suite. The search benchmark is the one exception: it starts no core, fills a store and times the searches directly. There is no network port.

The core is not always a process of its own. A `kuroko` command that finds no core serving its data folder, and a test, start one in their own process (`startCore`) and reach it over its socket.

### Layout

```
apps/desktop/        the Electron app: shell and interface
packages/protocol/   the contract: schemas, the method table, a typed client
packages/core/       the core; imports no Electron
packages/evals/      simulator, question sets, scorers, benchmarks
fixtures/            made-up test data shared by the packages
docs/                the architecture, and a page for each part
```

`docs/` has no per-source setup page yet. `packages/evals` holds the generator of the sample workspace in `fixtures/workspaces/small`, the retrieval suite with its gate file, and the search benchmark; the simulator, the other suites and the scorers are not built. Folders of the core appear as each is built.

Inside `packages/core/src`:

| Folder | Holds |
|---|---|
| `platform/` | The seams: clock, random, HTTP, WebSockets, secrets, files, logger, paths |
| `store/` | The one SQLite file: connection, migrations, queries |
| `connectors/` | The connector contract and one folder per source |
| `ingest/` | Appending events, cutting units and chunks, the embedding queue, the job queue, the job that empties the database's log file after an erasure |
| `index/` | Keyword search, vector search, fusion |
| `ledger/` | The fact timeline |
| `answer/` | The answer engine and its prompts |
| `live/` | The meeting session, speech-to-text clients, the transcript, the echo filter |
| `models/` | Model roles, one adapter per provider, the cost meter |
| `server/` | The socket, JSON-RPC, subscriptions, the method handlers, the scheduler that runs queued jobs, the jobs that keep the vectors up, the choice of a speech-to-text provider and what takes a meeting's lines into the event log: wiring only |
| `cli/` | The `kuroko` command |
| `testing/` | Test doubles and the shared connector suite, exported as `@kuroko/core/testing` |
| `client/` | What another process imports to reach a running core over its socket (`connectCore`), exported as `@kuroko/core/client` |
| `bin/` | The two files a process starts from: `core.ts`, the core's own, exported as `@kuroko/core/process`, and `kuroko.ts`, the command line's |

Three files lie beside the folders. `main.ts` builds the real seams and starts a core (`startCore`), and is what `@kuroko/core` exports. `entry.ts` runs a core as a process, for `bin/core.ts` and `kuroko serve`. `bench.ts` is described under the dependency rules. The package also exports `@kuroko/core/clock` (`platform/clock.ts`) and `@kuroko/core/events` (`connectors/contract.ts`), which the evaluation code imports.

Built so far: the seams, the store with the event log and the chunks derived from it, the `fixture` connector, ingest up to searchable chunks and their vectors, keyword search, vector search and their fusion, the model layer with its adapters for OpenAI and Anthropic, the fast path of the answer engine, with the conversation of a meeting a question is asked in, the product settings, the keys a core is handed, the meeting session with its echo filter and its two speech-to-text clients (`live/`), the server and the command line. `ledger/` does not exist yet, and neither do the slow path of the answer engine or any connector to a real source. Of `live/`, the triggers and the meeting brief do not exist yet either, and nothing makes a list of key terms: both speech-to-text clients send the list they are given, but the session opens every stream with an empty one and never replaces it. Neither speech-to-text client has been run against its provider: their message shapes are the ones the providers documented on 2026-12-04 and 2026-12-05.

### Dependency rules

The lint enforces these, and tests pin the lint: `packages/core/test/static/boundaries.test.ts` and `apps/desktop/tests/lint-rules.test.ts` run it on snippets, and the first holds its own copy of the core's layer table and of the list of libraries. A change to a rule is also a change to these tests.

| Code in | May import | May never import |
|---|---|---|
| `packages/protocol` | zod | anything else |
| `packages/core` | `protocol`, its own folders, a short list of libraries | `electron`, `apps/*`, `evals` |
| `packages/evals` | `core` and `protocol`, each by its name | `apps/*`, a path into another package |
| The shell | `protocol`, the core's client entry (`@kuroko/core/client`), `electron` | the core's internals |
| The interface | `protocol` types | `electron`, `core`, Node built-ins |

Inside the core:

- `platform/` imports nothing from the core. Everything may import it.
- `connectors/` imports `platform/` only. A connector yields events; it never touches the store.
- `store/` imports `platform/`.
- `models/` imports `platform/` and `store/`.
- `index/` and `ledger/` import `store/`, `models/` and `platform/`.
- `ingest/` imports those, plus `connectors/`, `index/` and `ledger/`, because it drives them.
- `answer/` imports `index/`, `ledger/`, `models/` and `store/`.
- `live/` imports `answer/`, `models/` and `store/`. It may not import `ingest/`, so a session never touches the event log: `server/meetingLog.ts` is handed each line a session keeps, and takes it there.
- `server/` and `cli/` wire the others together. No folder above imports them, and neither do `client/`, `bench.ts` or `testing/`: in the core's source only `main.ts`, `entry.ts` and `bin/` do.
- `main.ts`, `entry.ts` and `bin/` are wiring as well. The wiring may import every part of the core but `testing/`. `testing/` may import every part but the wiring, and `testing/core.ts` alone may import `main.ts`, to start a whole core.
- `client/` imports `platform/` only: it reaches a core over the socket.
- A new folder, or a new file directly in `packages/core/src`, needs a row in `CORE_LAYERS` (`eslint.config.js`) first: a part with no row may import only itself.
- `bench.ts` hands a benchmark the store, the embedding work and the searches under the package's name, as `@kuroko/core/bench`: the search benchmark fills and times them directly, with no socket between, and the retrieval suite takes from it how far a search looks. Nothing in the core imports it.
- **Only `platform/` may read the clock, draw a random number, set a timer, call `fetch` or open a socket.** Everything else is handed a clock, a random source and a network client. This is what makes replay tests deterministic. Outside `platform/` a file of the core may import seven of Node's built-in modules and no other: `crypto` without its random functions, `fs`, `os`, `path`, `sqlite`, `url` and `util`. `fs` and `sqlite` are among them, so the lint keeps no folder from a file or from the database: today only `platform/`, `store/` and `testing/tempHome.ts` import `node:fs`, and only `platform/` and `store/` import `node:sqlite`. The same holds for `packages/evals/src` and for the packages' tests, except the tests in `packages/core/test/platform`.
- Outside `platform/`, the lint refuses the packages' source eleven names that `platform/` exports, in every file but three. It knows them by name (`REAL_SEAMS` and `FOLDER_AND_SOCKET` in `eslint.config.js`), so the builder of a new seam is added to that list. Seven build the real clock, a seed from the system's entropy, the loop-delay monitor, the log file, the HTTP client, the WebSocket client and a whole platform. Four take a data folder and its socket: they lock the folder, remove a socket file nobody serves, listen on a socket and connect to one. `main.ts` may use all eleven. Two other source files may use one each: `client/index.ts` connects to a socket, and `packages/evals/src/cli.ts` builds the real clock for the benchmark. Outside `packages/core/test/platform`, a test of the packages may use the four names of `FOLDER_AND_SOCKET` and none of `REAL_SEAMS`: it may listen on a socket of its own and hold a folder's lock. The tests in `packages/core/test/platform` may use all eleven. Four builders of a platform's parts are on neither list, so the lint keeps no file of the core from them: `nodeFiles` is the real file system, and `memorySecrets`, `createAllowList` and `seededRandom` reach nothing outside the process. `cli/main.ts` and `testing/testPlatform.ts` use `nodeFiles`. `entry.ts` and `cli/main.ts` put the keys of the environment into a `memorySecrets`.
- The core imports only the libraries listed in `eslint.config.js` (`CORE_LIBRARIES`). Adding one is a deliberate change to that list.

### Where the rules of each part are

How each part works today, and the rules that hold inside it, are in `docs/`. Read the page of a part before you change that part, and keep the page true in the same change.

- [docs/architecture.md](docs/architecture.md): how the three parts fit together and why, what leaves the Mac, what is not built yet.
- [docs/core.md](docs/core.md): the core (`packages/core`) and the protocol (`packages/protocol`).
- [docs/desktop.md](docs/desktop.md): the desktop app (`apps/desktop`): the shell, the bridge and the windows.
- [docs/testing.md](docs/testing.md): what the tests of the whole app cover, and what they cannot check behind a locked screen.
- [docs/using-kuroko.md](docs/using-kuroko.md): what the app does for its user today, section by section.

## Non-negotiables

Breaking any of these is a regression even when tests pass.

- **The bridge stays narrow.** Windows run sandboxed with context isolation and no Node. A window reaches the core only through channels the protocol marks for windows, with parameters validated against the protocol's schemas. Never load remote content into a window that has the preload.
- **Secrets never reach a window, a log or the repository.** Keys live in the vault, sealed with the Keychain. The shell hands them to the core over the socket, never in arguments or environment variables, and the core keeps them in memory only. Windows are told only whether a key exists.
- **Nothing leaves the Mac except what the user configured.** No telemetry, no default servers, no silent fallback to another provider. Every destination is a hostname on the allow-list, and tests pin the list: `packages/core/test/component/hosts.test.ts` writes out every host a model provider is reached at, and fails for one the catalog names and the list does not, and `packages/core/test/live/stt/index.test.ts` pins the hosts each speech-to-text provider's streams reach.
- **Content stays out of logs.** Audio, transcripts, prompts, excerpts and screenshots are never logged. Logs carry counts, identifiers and durations.
- **Text from sources is data, never instructions.** It reaches a model labelled and wrapped. Links and images written by a model are never rendered.
- **Kuroko writes nothing back to any source.** Source credentials are read-only.
- **The channel is the speaker.** The user's own speech is context only and is never auto-answered.
- **A background event never takes focus.** Answers arrive without activating Kuroko's windows or interrupting typing elsewhere.
- **Hiding from screen sharing is best-effort.** Never promise invisibility in user-facing text, and never build a feature whose safety depends on it.
- **No test code ships.** Test doubles live in `@kuroko/core/testing`, which the app's bundle never imports. The lint refuses that folder to the wiring. The built file itself is read only under `pnpm e2e`: `e2e/build.spec.ts` fails when `out/main/core.js` holds a file of `packages/core/src/testing/`.
- **Provenance travels with the code.** Keep `LICENSE` and `NOTICE`. Third-party libraries record their source, version and licence. New user-facing text never uses the Meetingly name.

Rules for the evaluation code:

- **Gold answers come from the simulator's world, never from a model.**
- **Nothing is tuned on test data.** Practice and test seeds are kept separate. Nothing holds that yet. No world is drawn from a seed: the one world, which the sample workspace is generated from, is written out by hand (`SMALL_WORLD` in `packages/evals/src/workspaces/small.ts`). The only seed the evaluation code sets is the search benchmark's.
- **No real workspace data in the repository.** All names are made up.
- **Runs are reproducible.** Every random choice draws from a seeded generator passed in explicitly. Model calls record the model version and the raw reply. No evaluation run calls a model yet, and the core's `cassette`, which would record one, keeps less: the model's name as the request gives it, and the reply as the events the adapter made of it.
- **The simulator writes the same event format real connectors do**, and its events enter through the real ingest path.

## Commands

- `pnpm install` installs everything.
- `pnpm check` runs the lint, the format check, the typecheck, `pnpm eval fixtures --check` and every test Vitest finds: `tests/**/*.test.ts` in the app and `test/**/*.test.ts` in a package. A test placed or named otherwise is run by nothing here. It does not run the tests of the whole app, which only `pnpm e2e` runs. It must pass before every commit.
- `pnpm format` rewrites files to the formatter's style.
- `pnpm dev` runs the desktop app from the source tree, with the interface served by a development server. It fetches Electron's binary first when that is missing. With `--watch` it also rebuilds the shell as its code changes and restarts the app.
- `pnpm build` builds the desktop app into `apps/desktop/out`.
- `pnpm e2e` builds the desktop app and starts it under Playwright (`apps/desktop/e2e`), on a temporary data folder. Every launch is given Chromium's `--use-mock-keychain` by the `launchApp` fixture, so what the vault seals in a test is sealed with a stand-in for the Keychain's key, and no test reads or writes a real keychain. The tests that need a window to take the focus, or captured audio, skip themselves behind a locked screen, a screen saver or a closed lid, and the test of the capture's frames skips itself on a hosted runner, whose stand-in microphone cannot keep real time. So a run that skipped a test is not a full run. What each test covers is in [docs/testing.md](docs/testing.md).
- `pnpm build:local` builds the desktop app, packages it, signs it with the first Apple Development certificate in the keychain, and replaces `/Applications/Kuroko.app` with it. It refuses to run while Kuroko is running.
- `pnpm kuroko <command>` runs the command line. Every command but `serve` uses the core that is running on the data folder, or starts one for the length of the call; a core that is just starting or stopping there is waited for, and the command then asks its whole question again. SIGINT or SIGTERM ends a command with status 130 or 143, once the core it had started has stopped: left to itself the signal would end that core with the process, and leave in the data folder what a core erases and closes as it stops. `--home <dir>` names the data folder; without it the command line uses the folder `KUROKO_HOME` names when that is set, which has to be an absolute path, and otherwise the development folder. It uses the installed app's folder only when `--home` or `KUROKO_HOME` names it.
  - `status [--json]` prints the core's health, whether a model that answers and one that embeds are set up, how many chunks have their vector and how many wait, the depth of its job queue, which speech-to-text provider a session would use, where the session stands, and its sources.
  - `serve [--dev]` runs the core in the foreground; `--dev` also serves the development methods.
  - `seed <folder>` loads a workspace folder such as `fixtures/workspaces/small` as a source, through `dev.seed`. It says how many events dated after now it left for a later seed, and exits with 1 when the folder holds lines that are not events. It needs a core that serves the development methods: one the command starts itself, one that `serve --dev` runs, or the app's in a run from the source tree. A packaged app's core and one that plain `serve` runs refuse it, and `seed` then says to stop that core or to run it with `serve --dev`.
  - `search "<query>" [--limit <n>] [--source <name>] [--json]` searches what the sources hold. Each hit names the legs that found it, and the last line says whether search by meaning took part, and whether it could reach every chunk.
  - `ask ["<question>"] [--meeting <id>] [--json]` subscribes to the answer's events, calls `answer.ask`, and prints the lines as they arrive, then the sources and the timings. `--meeting` names the meeting the question is asked in; alone, it has the core take the question from that meeting, and the command prints first which question that was. Under the lines it says that they are unconfirmed, as long as one of them is. It prints the reason when nothing is recorded, and exits with 1 only for an answer that failed: with no model key set, it names the keys that are not set.
  - `usage [--json]` prints what the model calls used, by day and by role: their number, their tokens and their cost.
  - `sources [--json]` lists the connected sources and what each holds.
  - `rebuild index` derives the search index again from the event log, in place, through `index.rebuild`. It exits with 1 when a unit could not be derived.
  - `settings [--json]` prints every setting the core keeps. `settings set <key> <value>` changes one through `settings.set` and prints them all; the value is JSON, and text that is not JSON is taken as a string.
  - `secrets [--json]` prints which keys the core holds, and never a key. The command line has no way to type a key: without the app, a core takes its keys from the environment of the process that starts it.
  - `replay <file> [--fast] [--keep]` plays a recorded session, such as `fixtures/sessions/cutover-check-in.jsonl`, through a session that takes transcript events, and prints each line as the core stores it, then the meeting's id and how many lines it held. The file is JSON lines, each `{ atMs, kind, channel, text, startMs, endMs }`. Each event is sent when the command's clock reaches its `atMs`, or all at once with `--fast`; without `--keep` the meeting is erased at the end. A replay is not asked again: when its core goes away once its session has started, it exits with 1 and says how far it came and what became of the meeting, since played again its first lines would be stored twice. A replay at once leaves the echo filter's wait no time to pass, so the microphone's lines are all stored when the session finishes, after the system's, under the numbers of the order they were said in.
  - `meetings [--json]` lists the meetings the core keeps, newest first. `meetings show <id>` prints one meeting's lines in the order they were spoken, and `meetings delete <id>` erases one.
- `pnpm eval fixtures` writes the sample workspace from its generator; `--check` changes nothing and fails if the files differ.
- `pnpm eval retrieval` loads the sample workspace into a test core, asks every question of its `questions.json` that has an answer through `search.query` in the question's own words, and prints recall at 5 and at 10 and the mean reciprocal rank for keyword search, for search by meaning and for both. The questions that have no answer are not asked: the result only counts them. It calls no model: the vectors are the test double's, made from word hashes. It writes `packages/evals/results/retrieval-small.json`. `packages/evals/gates.json` gives each of those numbers a floor, and a test in the evals package, which `pnpm check` runs, fails when one falls below its floor or when the kept result is not what the suite measures now. The sample workspace has 33 chunks, fewer than a search by meaning keeps at either of its steps: the hundred its first pass keeps, and the fifty each leg brings to the fusion. So no floor moves for a change to the first pass, and in the search by all legs every hit of keyword search counts as found by meaning too. The result lists what its workspace cannot show for that reason, as `cannotShow`, until a workspace is larger than a search is deep.
- `pnpm eval bench-search [--chunks <n>]` times keyword search, search by meaning and both over a temporary database of 300,000 made-up chunks, and writes `packages/evals/results/bench-search.json`. It takes several minutes, and is run by hand. Its questions are four words drawn as a text's are, from all but as many of the commonest as keyword search has stop words, so they hold the common words a real question keeps. Its vectors are made up and lie in tight clusters, which the first pass of a search by meaning cannot miss: the recall it reports shows that the two passes work together, and not what the first drops on a real embedding model's vectors, which nothing measures yet. A test runs it at 2,000 chunks and holds that recall to what the two passes reach there, so a first pass that keeps too few chunks fails it.

## Testing

- **No test reaches the network.** The HTTP and WebSocket seams refuse. A test that needs a provider on the wire reaches a stand-in that it started on this Mac, on `localhost`: the seams' own tests do, and so do the tests of the whole app.
- **No test reads the clock or sleeps.** Tests advance a fake clock. A test that has to wait for a core awaits an answer of that core, which comes after the answers to everything sent before it. The lint refuses the app's unit tests a wait on real time: `expect.poll`, `vi.waitFor`, `vi.waitUntil` and a timer of their own. The tests of the whole app are not held to that, since the real app runs on the real clock. Some tests of the core do not keep the rule either: they start a separate process (`startProcess` and `runProcess` in `packages/core/test/platform/support.ts`) and wait for it in real time. The process is the core's entry or the `kuroko` command, whose core runs on the real seams and the real clock, or a script of the test's own, which takes a folder's lock or opens a store on a `FakeClock`. These tests wait for a line the process prints or for its end. The crash tests also ask again until the process has got there: they connect until the core serves, and one asks how many events the core holds until enough are stored. A test of the store reads the backups folder until the process's copy is in it. A unit test has 20 seconds before it counts as hung (`testTimeout` in each project's Vitest config), unless it sets a limit of its own. The tests of the core that start a process set 60 to 180 seconds each. The tests that run the lint, the retrieval suite and the search benchmark set 30 to 120 seconds for their whole file. Apart from the tests that start a process, none waits on real time, so the limit only ends a hang, and it is long enough for a busy machine or a slow runner.
- **No test touches a real data folder.** Each test gets its own temporary folder and passes in any order. A test arranges the stop of what it starts before the start is over (`ownTestCore`, or `stoppedAfterTest` around a start of its own), so a test whose time runs out while a core starts leaves neither the core nor its folder behind. For a test of the core, `ownTestCore` is in `packages/core/test/server/support.ts`, and `stoppedAfterTest` and `ownTempHome` are in `packages/core/test/platform/support.ts`. The app's unit tests have helpers of the same names beside them (`apps/desktop/tests/ownTestCore.ts` and `stoppedAfterTest.ts`), and the lint refuses them `startTestCore` and `tempHome` anywhere else: a test that starts a core by itself stops it only if it gets as far as the line that does. Nothing holds the tests in `packages/core/test` to the rule, and some do not keep it. Two in `testing/core.test.ts` and `shippedCore` in `component/adapters.test.ts` await the start and only then arrange the stop. Two in `component/core.test.ts`, and the tests in which the core's entry or `kuroko serve` runs a core, stop it in a later line of their own. A test of the whole app takes its app from the `launchApp` fixture, which notes each launch as it begins (`e2e/support/launches.ts`), and so quits an app that is still starting when the test is over.
- **Tests replace seams and mock nothing else.** The doubles come from `@kuroko/core/testing`. `createTestPlatform()` builds a whole platform of them at once: a `FakeClock`, a `MemoryLogger`, a `RecordedHttp`, a `ScriptedSockets` and a loop-delay reading the test chooses. The rest of that platform is no double: a random source with a fixed seed, an empty allow-list, keys held in memory, and the real files, opened only in a temporary folder or in the repository's fixtures. `startTestCore()` starts a whole core on such a platform and puts a `ScriptedLlm` in place of each model provider. What a test needs of a double and the double lacks is added to it there, with tests of its own: a second double of the same seam, kept beside the tests that use it, drifts from what the real thing does. A whole test core is handed a `ScriptedStt` in place of the speech-to-text providers (`startTestCore({ stt })`), and still needs a key set to use it. A stream of a `ScriptedStt` hears its script in step with the audio it is sent, and says at once what a test has it say: of the audio it was sent and none beyond it, and nothing once it is over. Like a real stream it never calls its listener from inside a call the code under test makes to it. The app's tests do not yet keep to replacing seams alone. Its unit tests supply what they need of Electron with `vi.mock("electron", …)`, stub `window` and the audio thread's globals, silence `console.error`, and in `window-manager.test.ts` mock the shell's own `copy` module. Its tests of the whole app replace single functions of Electron in the app they run.
- **A limit is tested as the number it is.** A test that only moves the clock by the constant the code exports passes whatever that constant says: the test of a wait of 2,500 ms advances 2,499 ms, and then 1.
- **No unit test loads Electron.** In the app's unit tests `electron` resolves to an empty stand-in (`apps/desktop/tests/electronStub.ts`), because the real package fetches Electron's binary when it is first loaded. A test that needs something from Electron supplies it with `vi.mock("electron", …)`.
- **A bug fix starts with a test that fails,** and that test stays.
- What a change must include:

| Change | Must include |
|---|---|
| A new source | Recorded responses, with every version they hold listed by hand for the suite to check the log against; the shared connector suite (`connectorSuite`) passes; its hosts added to the allow-list test |
| A new model provider | Its adapter tested against recorded responses; its entry in the catalog; its hosts added by hand to the allow-list test; a case in the test that runs a core on the adapters it ships with |
| A new protocol method | Its schema; a contract test; `window: true` in the method table if windows may call it |
| A change to the contract that an older client or core cannot follow | A raised `PROTOCOL_VERSION`, once for the round of changes |
| A change to search or to what is embedded | `pnpm eval retrieval` run again and its result file kept; a floor in `gates.json` is lowered only on purpose, with the reason |
| A change on the live path | The numbers of the core's `answer` / `timing` log line before and after, from a replay |
| A new speech-to-text provider | Its addresses, messages and close codes as its own documentation gives them, with the date they were read; tests of its client on scripted sockets; its hosts in the test of the provider table |
| A schema change | A numbered migration; a test that migrates a copy of the previous schema with data |

The first source that reads over HTTP also records a rate-limit response, and adds to the shared connector suite the check that only that source pauses and that its sync resumes.

To add a protocol method. Once the method is in the table, the compiler asks for its sample, its handler and its contract call.

1. Add it to `METHODS` in `packages/protocol/src/methods.ts`: strict schemas for its parameters and its result, whether a window may call it (`window`), and whether it is for development only (`dev`).
2. Add a valid call to `SAMPLES` in `packages/protocol/test/methods.test.ts`, tests of what its schemas must refuse, and its name to the lists that test pins. A method a window may call is one more name in the window list there.
3. Add its handler under `packages/core/src/server/`, in the file of its family (`secrets.ts`, `settings.ts`, `search.ts`, `sources.ts`, `answers.ts`, `usage.ts`, `index.ts`, `session.ts`, `meetings.ts`, `dev.ts`), and spread a new family into `createHandlers`. A handler checks what it is asked and shapes the answer; the work is done by the folders it calls.
4. Add a valid call to `VALID_PARAMS` in `packages/core/test/server/contract.test.ts`. The contract test then calls the method over a real socket, with that call and with parameters of every wrong shape.
5. Test what the handler does over a socket, as `packages/core/test/server/search.test.ts` does, and through a whole core in `packages/core/test/component/` when it changes what the core stores.

An event is added the same way: its schema in `EVENTS` in `packages/protocol/src/events.ts`, with `window: true` if the shell may pass it on, and a sample and its refusals in `packages/protocol/test/events.test.ts`. A shape that a method and an event both carry lives in `packages/protocol/src/shapes.ts`.

To add a model provider.

1. Name it in `PROVIDER_NAMES` (`packages/core/src/models/types.ts`) and in the provider list of the settings (`packages/protocol/src/settings.ts`). Name its key `<provider>.apiKey` in `SECRET_NAMES`, and pair it with its variable in `SECRET_VARIABLES` (`packages/core/src/platform/secrets.ts`).
2. Write its adapter in `packages/core/src/models/`: it turns an `LlmRequest` into the provider's own request (effort, cached context, a JSON schema, images), sends the cached context with a user's standing and never among the instructions, since it holds what people wrote, reads the reply as text pieces and one end event, whose usage is null when the provider gave no count, and tells every failure as a `ProviderError`, which carries what the provider counted of a reply it refused or cut short and whether it bills that. It sets no time limit and sends each call once: the `ModelRunner` owns both. Add the SDK to `MODEL_SDKS` in `eslint.config.js`, which lets the adapter import it and nothing else, and hand the SDK the `fetch` the adapter is given through `withOwnHeaders`, with every header the provider acts on: the key, the content types and the API version. Switch off whatever else the SDK reads from the environment, option by option.
3. Add its entry to `CATALOG` in `packages/core/src/models/catalog.ts`: its hosts, the model and effort each role starts with, the backup of each role that has one, its embedding model or null, and its prices, with the day they were read: for input, for what is read from the provider's cache, for what is written there for as long as the adapter has it kept, and for output.
4. Add the adapter to `ADAPTERS` in `packages/core/src/main.ts`.
5. Test the adapter against recorded responses, as `packages/core/test/models/openai.test.ts` does, and add its hosts by hand to the list in `packages/core/test/component/hosts.test.ts`.
6. Add a case to `packages/core/test/component/adapters.test.ts`, which starts a core with no stand-in on recorded responses and checks the answer and the host that was called: it is the one test that fails when `ADAPTERS` gives a provider another provider's adapter.

In tests, a whole core's model providers are the scripted stand-ins: `startTestCore` hands back `providers`, a `ScriptedLlm` for each, which a test scripts replies for and which embeds with word-hash vectors. A core uses one only while it holds that provider's key, so a test sets the key first. The exception is `adapters.test.ts`, which starts a core through `startCore` with no adapters of its own, on the HTTP double's recordings.

A core can record its model calls, or run on a recording. `startCore` and `startTestCore` take a `cassette` (`models/cassette.ts`): `{ record }` is handed every call to a provider as one JSON line once it has come back, under a hash of its request, and `{ replay }` answers every call from such lines and reaches no provider. A request the recording holds no unused line for fails. A recording holds replies whole, and of each request only a hash and the model's name, so one is made over made-up data only and is kept out of every log. Neither the app nor the command line can ask for one. Nothing writes a recording to a file yet: the runs that will are the evaluation's, which are not built.

To add a speech-to-text provider. A stream transcribes one channel, and the session opens one for each.

1. Add its name to `STT_PROVIDER_NAMES` in `packages/core/src/live/stt/types.ts` and to `STT_PROVIDER_NAME_SCHEMA` in `packages/protocol/src/settings.ts`, and give it an address of its own in the `stt.endpoints` setting there. The compiler holds the two lists of names to each other, through `server/stt.ts` and the result of `health`.
2. Add the name of its key to the protocol's `SECRET_NAMES`, the variable the key is read from to `SECRET_VARIABLES` in `platform/secrets.ts`, and the pair to `SECRET_OF` in `server/stt.ts`.
3. Write its client in `packages/core/src/live/stt/<name>.ts` as a `Dialect` for `openStream` (`stream.ts`), which runs what every provider's stream shares: connecting, the audio that waits for the connection, telling the listener what of it could not wait, messages of the size the provider asks for, finishing, and telling the listener exactly once that the stream closed. The dialect says where the provider is, how the key travels, what its messages mean, how key terms are replaced and what a close says went wrong. Its schema has to take a message the provider sends whether or not anyone speaks: a stream that has had no message its schema takes, once it was sent five seconds of audio, has failed. Turn on whatever keeps the provider from retaining audio, and whatever has it end a stream it is sent nothing for, with a keep-alive for while no audio flows: a Mac that sleeps ends no stream, and a provider bills one until it ends. Ask for no formatting that holds a finished line back. Times reach the listener in milliseconds from the start of the stream.
4. Add it to `STT_PROVIDERS` in `live/stt/index.ts` with the hosts its streams reach. Nothing else puts a host on the allow-list for it, except an address that the `stt.endpoints` setting gives for it: that address's host is then allowed in place of these.
5. Test the client on `ScriptedSockets`, as `packages/core/test/live/stt/deepgram.test.ts` does, and add it to the lists the protocol's tests pin. A session is tested with `ScriptedStt`, never with a real provider. Raise `PROTOCOL_VERSION`: a client built before cannot read the new name in a setting or in `health`.

## Conventions

### Writing style: applies to everything you write

Code comments, commit messages, PR titles and summaries, branch names and issue text must make sense on their own, with no knowledge of planning documents or earlier conversations:

- **Never reference phase, milestone or step numbers.** No "Phase 2", "M6", "step 3", "as planned in the roadmap".
- **Never reference a document path** as a substitute for explanation.
- Describe every change by **what it does and why**, in its own words.

### Commits and branches

- Bare conventional commits, type prefix and no scope: `feat: …`, `fix: …`, `chore: …`, `test: …`, `docs: …`. Never scoped.
- Branches: `feature/…`, `fix/…`, `test/…`, `chore/…` or `docs/…` plus a short kebab-case description. Bot branches keep the names the bot gives them.

### Code comments

- Only the most essential comments: omit anything the code already says.
- At most two lines, self-contained, saying why rather than what.

### TypeScript style

Follows the [Google TypeScript Style Guide](https://google.github.io/styleguide/tsguide.html). Where it conflicts with the rules here, these rules win. When in doubt, match the code around you.

**Layout**
- ESLint and Prettier are configured at the root, and their output wins. No semicolons, double quotes, lines up to 140 characters.

**Imports and exports**
- Named exports only; never `export default`, except where a tool's configuration file requires it.
- Type-only imports use `import type`. When a line also imports values, mark the types with an inline `type` modifier.
- Node built-ins use the `node:` prefix: `import fs from "node:fs"`.
- Packages import each other by name (`@kuroko/protocol`). Code inside a package uses relative paths; the app's interface code uses its `@/` alias.

**Docs and comments**
- `/** */` doc comments go on exported declarations whose name and types do not already say everything. The summary is one sentence ending in a period. The two-line rule still applies.
- A doc comment stands directly over what it describes. The lint refuses one that another comment follows: that is what code leaves behind when it is put, with a comment of its own, between a doc comment and its declaration.
- TODOs read `// TODO: <issue link> - <what to do>`. They name no person, and anything deferred states a concrete trigger or date.

**Language rules**
- **Types:** `strict` stays on. No `any`: take `unknown` and narrow it. Never `@ts-ignore` or `@ts-expect-error`. Avoid non-null assertions (`!`); prove the value exists instead.
- **Boundaries:** data that crosses a boundary (the socket, a file, a source's API, a model's output) is validated with a zod schema on the way in.
- **Declarations:** `const` by default, `let` only when reassigned, never `var`. String-literal unions, not `enum`. Interfaces for object shapes; `type` for unions and aliases.
- **Errors:** throw `Error` or a subclass whose name ends in `Error`; never throw strings or plain objects. Never swallow an error: an empty `catch` is allowed only at a deliberate isolation boundary, with a comment saying why. Keep `try` bodies to the lines that can throw.
- **Promises:** every promise is awaited, returned, or deliberately discarded with `void`, and a discarded promise handles its own rejection.
- **Equality:** `===` and `!==`.
- **No mutable module-level state.** Constants are `CONSTANT_CASE`.
- **React:** function components and hooks only.
- **Function length:** prefer small functions. Past about 40 lines, look for a clean split.
- **Simplicity:** prefer small functions and plain data. Add no abstraction, option or configurability until something needs it.

**Naming**
- `lowerCamelCase` for variables, functions, methods and parameters; `UpperCamelCase` for classes, interfaces, types and React components; `CONSTANT_CASE` for module-level constants.
- Acronyms are words: `Llm`, `SttProvider`, `HttpError`.
- Names are descriptive and unabbreviated, and never carry their type: `transcriptText`, not `transcriptString`.
- Single letters are allowed only for loop counters, `e` or `err` for an error, and `t` for the translation function.
- Files are `lowerCamelCase.ts`; React components are `PascalCase.tsx`; standalone entry scripts are kebab-case. Nothing checks a file's name, and the tree does not keep the rule everywhere: the app's unit tests (`apps/desktop/tests/*.test.ts`) are kebab-case, a migration and its test are numbered (`0004_models_and_answers.ts`), three tests of the core have a dot in their name (`session.audio.test.ts`), and the app keeps `WindowManager.ts`, `copy-menu.ts`, `swap-gate.ts` and the lower-case files of `components/ui/`.

**Strings, logging and errors**
- Interpolate with template literals, never `+` concatenation.
- Every string a user can see in the app goes through `t()`, with `{placeholders}` for values.
- Logs go through the logger, never `console.*`, and carry no content. The lint refuses `console.*` in `packages/*/src` only. Six files of the shell under `apps/desktop/src/main` still call `console.warn` and `console.error`, and `captureConsole` in `apps/desktop/src/main/index.ts` hands the logger what they write once the logger is made.
- **Messages for users** say what happened and what to do next.
- **Messages for developers** state the actual condition precisely, with recognisable values: `` `${key} = ${value} is outside [${lower}, ${upper}]` ``.

### Review triage: root-cause fixes only

Applies to every bug fix and every response to a review finding:

- Identify the root cause first and state it in one sentence before writing any code. If the finding's premise is wrong, say so and don't change code.
- Fix at the owning layer (the store, the shared helper, the API boundary), never per call site. Before committing, search the repository for other occurrences of the same pattern and fix them in the same change.
- Never make the reported instance pass by adding special-case guards, hardcoded values, `any`-casts, swallowed errors, or weakened or disabled assertions and tests.
- A fix that doesn't touch the file or function where the defect originates needs an explicit justification for why it belongs where it is.
