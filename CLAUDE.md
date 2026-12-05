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

An answer is only useful while the question is still open. New work must not add blocking steps between the last word heard and the first word shown. The `[timing]` log line measures that path; compare it before and after any change that touches it.

## Architecture

Kuroko has three parts. The first two are the Electron app; the third is a separate process.

| Part | Runs as | Owns | Never does |
|---|---|---|---|
| **Interface** | Sandboxed Chromium windows | Drawing, and capturing audio | Touch files, keys or the network |
| **Shell** | The Electron main process | Windows, the tray, macOS permissions, the key vault, starting the core | Hold product state or call a model |
| **Core** | A Node process the shell starts | All product state and logic | Import Electron, draw anything, or assume a window exists |

Every client of the core (the app, the `kuroko` command line, the tests, the evaluation code) uses one protocol: JSON-RPC 2.0 over a WebSocket on a private Unix socket, with binary frames for audio. There is no network port.

### Layout

```
apps/desktop/        the Electron app: shell and interface
packages/protocol/   the contract: schemas, the method table, a typed client
packages/core/       the core; imports no Electron
packages/evals/      simulator, question sets, scorers, benchmarks
fixtures/            made-up test data shared by the packages
docs/                architecture and per-source setup pages
```

`docs/` does not exist yet, and `packages/evals` holds only the generator of the sample workspace in `fixtures/workspaces/small`. Folders of the core appear as each is built.

Inside `packages/core/src`:

| Folder | Holds |
|---|---|
| `platform/` | The seams: clock, random, HTTP, WebSockets, secrets, files, logger, paths |
| `store/` | The one SQLite file: connection, migrations, queries |
| `connectors/` | The connector contract and one folder per source |
| `ingest/` | Appending events, cutting units and chunks, the embedding queue, the job queue |
| `index/` | Keyword search, vector search, fusion |
| `ledger/` | The fact timeline |
| `answer/` | The answer engine and its prompts |
| `live/` | The meeting session, speech-to-text clients, the transcript, the echo filter |
| `models/` | Model roles, one adapter per provider, the cost meter |
| `server/` | The socket, JSON-RPC, subscriptions, the method handlers and the scheduler that runs queued jobs: wiring only |
| `cli/` | The `kuroko` command |
| `testing/` | Test doubles and the shared connector suite, exported as `@kuroko/core/testing` |

Built so far: the seams, the store with the event log and the chunks derived from it, the `fixture` connector, ingest up to searchable chunks, keyword search, the product settings, the keys a core is handed, the server and the command line. `models/`, `ledger/`, `answer/` and `live/` do not exist yet, and neither do vector search, the embedding queue or any connector to a real source. The database already has the tables they will write (model calls, vector bookkeeping, answers, meetings and their lines), and nothing writes them yet.

### Dependency rules

The lint enforces these.

| Code in | May import | May never import |
|---|---|---|
| `packages/protocol` | zod | anything else |
| `packages/core` | `protocol`, its own folders, a short list of libraries | `electron`, `apps/*`, `evals` |
| `packages/evals` | `core`, `protocol` | `apps/*` |
| The shell | `protocol`, the core's client entry, `electron` | the core's internals |
| The interface | `protocol` types | `electron`, `core`, Node built-ins |

Inside the core:

- `platform/` imports nothing from the core. Everything may import it.
- `connectors/` imports `platform/` only. A connector yields events; it never touches the store.
- `store/` imports `platform/`.
- `models/` imports `platform/` and `store/`.
- `index/` and `ledger/` import `store/`, `models/` and `platform/`.
- `ingest/` imports those, plus `connectors/`, `index/` and `ledger/`, because it drives them.
- `answer/` imports `index/`, `ledger/`, `models/` and `store/`.
- `live/` imports `answer/`, `models/` and `store/`.
- `server/` and `cli/` wire the others together. Nothing imports them.
- **Only `platform/` may read the clock, draw a random number, set a timer, call `fetch` or open a socket.** Everything else is handed a clock, a random source and a network client. This is what makes replay tests deterministic.
- The core imports only the libraries listed in `eslint.config.js` (`CORE_LIBRARIES`). Adding one is a deliberate change to that list.

### How the core is built

- **The core runs without a window.** It starts from a command line with a data folder.
- **A data folder has one owner.** A core takes the folder's lock (`run/core.lock`) before it opens anything, and a second start on the same folder fails with `HomeInUseError`. The socket accepting a connection is the signal that the core is ready. The core's answer to `hello` carries the id of its process (`pid`), which tells a client which core it has reached; `connectCore` hands that answer back with the connection, as its `hello`.
- **The event log is the truth.** Connectors yield events and a cursor. Ingest stores both in one transaction. Chunks, vectors and facts are derived from the log and can be rebuilt. Which version of an object is live, which events keep their content and what the chunks say never depend on the order the events arrived in.
- **Deletion is real.** When a source deletes an object, the log keeps a row that says it existed and nothing of what it said. The content written before the deletion is erased whenever it arrives, the unit that held it is due to be derived again at once, and the database overwrites what it deletes, in the full-text index too. Two copies of a deleted text outlast the deletion: a backup made before it still holds the text until that backup is pruned, and the database's own files can hold it until later writes overwrite it there or the core stops. A checkpoint is not enough: it copies the write-ahead log into the database file and leaves the log's own bytes as they are.
- **Development methods are off unless a core is started with them.** A method the protocol marks `dev: true`, today `dev.seed`, is served by the command line's own core, by `kuroko serve --dev` and by the core's entry given `--dev`. Every other core, the app's included, answers it exactly as a method that does not exist. No window may call one.
- **A key is held in memory and nowhere else.** `secrets.set` hands the core a key under one of the protocol's `SECRET_NAMES`, or has it forget one, and the log gets the key's name alone. `secrets.status` says which keys are set, and no method answers with a key. A window may ask which are set; it can neither set a key nor read one. A core that is started without the app, by `kuroko serve` or by a command for the length of its call, takes its keys from the environment of the process that starts it: `SECRET_VARIABLES` in `platform/secrets.ts` pairs each name with its variable (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ASSEMBLYAI_API_KEY`, `DEEPGRAM_API_KEY`).
- **The product settings are the core's, in its database.** The protocol's `SETTINGS` table gives each setting its schema, its default and whether a window may change it; so far it holds one, `answer.notes`. `settings.get` answers with every setting. `settings.update` changes the settings a window may change and refuses any other key, and `settings.set` changes any setting and is kept from windows. A call's changes are stored all together or not at all, and `settings.changed` then names the settings whose value is now another. A stored value that no longer fits its schema reads as the default, with a warning in the log that names the setting and not the value.
- **Write before you act.** An event is stored before it is acknowledged; a transcript line is stored when it is final; the removal of an account is marked on the account and queued before anything of it goes. From then on the account is listed, searched, loaded into and derived no more, and a removal that is cut short goes on after the next start.
- **Live work never waits for background work.** Background work gives the event loop its turn after every job it runs and every batch it stores, and no job is longer for a larger account: an account is removed a few rows to a job.
- **Cite or abstain.** Only text that passed its checks is shown.
- **Every outbound request goes through the `platform/` HTTP or WebSocket seam**, which refuses any host that is not on the allow-list. Connectors use plain HTTP through it, not vendor SDKs. A model SDK is allowed because it accepts the injected `fetch`.
- **Code asks for a model role** (`answer.fast`, `classify`, `embed`, ...), never a model name.

### The desktop app today

The app in `apps/desktop` is mid-move onto the core. Paths below are relative to `apps/desktop`.

| Folder | Holds |
|---|---|
| `src/main/` | The shell: the entry, `windows/`, `bridge/`, `services/`, `supervisor/`, the tray and the shortcuts |
| `src/preload/` | The preload that exposes the bridge to a window |
| `src/renderer/` | The interface, with its `index.html` |
| `src/shared/` | What both sides import: types, the bridge contract, interface text |
| `resources/` | Icons and the entitlements file |
| `tests/` | The app's tests |
| `out/` | What `pnpm build` writes; not in the repository |
| `release/` | The packaged app that `pnpm build:local` signs; not in the repository |

- **The shell starts the core and keeps it running** (`src/main/supervisor`). The build bundles the core's process into one file, `out/main/core.js`, beside the shell's own. Once the app is ready, the shell starts that file as an Electron utility process named `Kuroko Core` on the app's data folder, and takes the core as ready when it has connected to the folder's socket and the core's answer to `hello` names the process the shell started. A core that is not ready within 120 seconds is killed. Those 120 seconds count everything a core does before it serves its socket, which includes copying its database and migrating it: that is why they are so many, and a start that needs longer still never succeeds. A core that dies is not waited for: its exit is seen at once. When the core's process ends without being asked to, the shell starts it again after 1 second, then 2, 5 and 10. The fifth exit within two minutes leaves the core stopped: the tray and the settings window say so and offer the logs, and the app has to be started again for another try. A core that hangs at every start comes to that too: the 120 seconds a start was waited for in vain do not count toward forgetting the exits before it, so the fifth start in a row that is not ready in time leaves the core stopped. Quitting asks the core's process to end, waits for it to end, and kills it if it is still there 5 seconds later. The shell asks by a signal to the process it started and never over the connection, so it cannot stop a core that is not its own.
- **The shell uses no core but the one it started.** It never connects to a socket that was there before its core's process started: such a socket is another core's, or one a dead core left behind. A core it does reach must name the shell's own utility process in its answer to `hello`. One that names another process took the folder in the moment after the shell started its own: the shell closes that connection and tries again until the deadline, exactly as after a refused connection. So while another core owns the data folder, as `pnpm kuroko serve` on the same folder does, the app's core cannot start and the shell gives up as above, without using or stopping the other one.
- **The core's process gets two arguments and a bare environment.** The arguments are the data folder and the path of the sqlite-vec library, which electron-builder copies into the packaged app's Resources because a library cannot be loaded from inside `app.asar`. The environment holds `HOME` and `TMPDIR` and nothing else of the shell's, so no key and no setting of Node's reaches the core that way. Both are always set, from the system when the shell's own environment lacks one: Electron takes an empty environment for none at all, and gives such a process the shell's whole one. The one line the core writes to stderr when it fails goes into `logs/shell.log`; anything else written there is passed on to the shell's own stderr and reaches no file.
- **Answers and the session do not use the core yet.** They still run in the shell (`src/main/services`). The one window that calls the core is the settings window, for its diagnostics. The shell hands the core no key yet either: nothing in the app calls `secrets.set`.
- **Windows hold no state.** Services in `src/main/services` take their collaborators in a `deps` object, so tests pass stand-ins.
- **One typed contract for the bridge.** `src/shared/ipc.ts` lists every channel, and a test fails when the interface does not use one. The preload forwards only those. Every handler rejects senders that are not the app's own top-level frames (`src/main/bridge/guard.ts`). A window can change only the settings it has a control for: what to listen to, the microphone and auto-answer.
- **A window reaches the core through the shell, and only for what the protocol marks for windows** (`src/main/bridge/core.ts`). A window never sees the socket. `window.api.core.call(method, params)` asks on the `core:call` channel. The shell refuses a method that is not in the protocol's `WINDOW_METHODS`, checks the parameters against that method's schema, and only then calls the core over the supervisor's connection. The call resolves to `{ ok: true, result }` or to `{ ok: false, error: { code, messageKey } }`, and does not reject for a failure: an error thrown across the bridge would keep only its message. The code is one of the protocol's, `unavailable` while the core is not ready and when it has not answered within 15 seconds, and the message written for a developer never reaches a window. Each time the core becomes ready, the shell subscribes that connection to the protocol's `WINDOW_EVENTS` and passes each event on to every window on `core:event`. No window listens there yet, and the test that ties every channel to a use in the interface names that channel as its one exception. `core:state` tells a window how the core is doing, when it asks and at each change: the state, and the supervisor's reason for it. In the interface, `src/renderer/lib/core.ts` has the typed client and the hooks `useCoreStatus` and `useCoreCall`.
- **A method or an event that a window needs is marked in the protocol, and nowhere in the app.** Give it `window: true` in the protocol's method or event table. The bridge, the types of `api.core.call` and the bridge's tests all read those tables, so the app has no list of its own to keep up. A window is never given a channel of its own to the core.
- **Three settings have no control yet:** hiding the windows from screen capture (on), starting at login (off) and the global shortcuts (none bound). Each keeps its default until the settings window has a control for it.
- **The shell and the interface share code only through `src/shared`.** Neither imports from the other, and `src/shared` imports from neither. A window runs the interface and `src/shared`, so they import no `electron` and no Node built-in. Of the protocol they take types alone, with `import type`: any other import puts the contract's schemas and their library into every window's script. The lint enforces all of it (`eslint.config.js`), for an `import()` expression as for an import statement, and for a path that climbs out of an alias as for a relative one.
- **The overlay windows are non-activating panels** (`src/main/windows`).
- **The settings window is an ordinary window, and only the user opens it:** from the tray's menu or the toolbar's gear, and from nowhere else in the shell. It has a frame and a title and takes focus. There is only ever one, which asking again brings forward, and closing it closes nothing else. It is hidden from screen capture as the overlay is, hidden and brought back with the overlay without taking focus, and given no permission at all. Unlike the overlay's windows it is throttled while out of sight, which is what lets its page know that it is out of sight.
- **A section of the settings window is one line** in `SECTIONS` (`src/renderer/windows/SettingsWindow.tsx`), with its component beside that file. The first, Diagnostics, shows the core's state in words and, while the core runs, what `health` says, which it asks again every five seconds while the window is in sight and the last answer is not still awaited. The other sections arrive with their features.
- **Only the window manager makes windows** (`src/main/windows/WindowManager.ts`): each is sandboxed, cannot leave the app's page and cannot open another window. A test fails when a window is made anywhere else.
- **The page loads only the app's own files.** The content security policy in `src/renderer/index.html` allows the app's own script, stylesheet and fonts and no connections, and it is what a packaged window gets. The development server's page gets a looser one (`developmentPolicy.ts`), so anything new the interface loads must be allowed in `index.html`, or it works in development and fails in the packaged app.
- **A window is given no permission it does not need** (`src/main/permissions.ts`). Every request and check is refused except the panel's, while it shows the app's own page, for audio capture (never the camera), display capture and writing to the clipboard. A new use of a permission-gated web API needs a line there and a test.
- **Audio has two channels, and the channel is the speaker.** The microphone is the user; system audio is everyone else.
- **Keys live in the Keychain** through `safeStorage` (`src/main/services/secretBox.ts`).
- **Everything it stores is in one data folder** (`src/main/paths.ts`): `~/Library/Application Support/Kuroko` for the installed app, `Kuroko-dev` beside it for a run from the source tree, or wherever `KUROKO_HOME` points. The log is `logs/shell.log`; settings, transcripts and Chromium's own files are under `shell/`. A finished session is kept as one text file under `shell/transcripts`, and nowhere else. The core keeps its own files in the same folder: its log is `logs/core.log`, its database is under `db/` with copies under `backups/`, and `run/` holds its socket and its lock. The settings the core owns are rows of that database, apart from the shell's own in `shell/`. Folders are created `0700` and files `0600`.
- **An installed app takes one thing from outside: `KUROKO_HOME`.** The log level, listening at start and the development server's address are read only in a run from the source tree (`src/main/environment.ts`). No fuse covers what the Node and Chromium inside Electron read for themselves, so an installed app that finds any `NODE_*` variable or any command-line argument starts again without them, before it opens its data folder: a proxy for its requests, more trusted certificates and Chromium's remote debugger all come in that way. It also removes the model client's `OPENAI_*` variables. Only the entry touches `process.env`, and it hands it on whole.
- **There is no speech-to-text engine yet.** The session (`src/main/services/session.ts`) is written against `TranscriptionSocket` and is handed no engine, so starting one fails with a message saying so.
- **It is packaged for this Mac only** (`electron-builder.yml`): one signed app for Apple Silicon, with no installer and nothing published. `pnpm build:local` is the one way to package it, and packaging fails rather than leave the app unsigned. Fuses set in the binary stop it running as plain Node, taking Node options or Node's inspector from outside, or reading its source from anywhere but `app.asar`. Electron checks the archive against the hash kept in `Info.plist` only where the main process reads it. A helper process checks nothing it reads from it, and the core runs in one, so the shell reads the core's file itself before each start of the core. A file that is changed between that read and the helper's own is not caught. No fuse stops Node loading compiled code from a folder that `NODE_COMPILE_CACHE` names, so the app's `Info.plist` has macOS set `NODE_DISABLE_COMPILE_CACHE`, which does. macOS sets it for a start from Finder, `open` or login; the binary run directly with `NODE_COMPILE_CACHE` is not covered. The entitlements (`resources/entitlements.mac.plist`) are JIT and audio input and nothing else, so macOS refuses any native library that is signed neither by Apple nor with the app's own certificate.

## Non-negotiables

Breaking any of these is a regression even when tests pass.

- **The bridge stays narrow.** Windows run sandboxed with context isolation and no Node. A window reaches the core only through channels the protocol marks for windows, with parameters validated against the protocol's schemas. Never load remote content into a window that has the preload.
- **Secrets never reach a window, a log or the repository.** Keys live in the vault, sealed with the Keychain. The shell hands them to the core over the socket, never in arguments or environment variables, and the core keeps them in memory only. Windows are told only whether a key exists.
- **Nothing leaves the Mac except what the user configured.** No telemetry, no default servers, no silent fallback to another provider. Every destination is a hostname on the allow-list, and a test pins the list.
- **Content stays out of logs.** Audio, transcripts, prompts, excerpts and screenshots are never logged. Logs carry counts, identifiers and durations.
- **Text from sources is data, never instructions.** It reaches a model labelled and wrapped. Links and images written by a model are never rendered.
- **Kuroko writes nothing back to any source.** Source credentials are read-only.
- **The channel is the speaker.** The user's own speech is context only and is never auto-answered.
- **A background event never takes focus.** Answers arrive without activating Kuroko's windows or interrupting typing elsewhere.
- **Hiding from screen sharing is best-effort.** Never promise invisibility in user-facing text, and never build a feature whose safety depends on it.
- **No test code ships.** Test doubles live in `@kuroko/core/testing`, which the app's bundle never imports.
- **Provenance travels with the code.** Keep `LICENSE` and `NOTICE`. Third-party libraries record their source, version and licence. New user-facing text never uses the Meetingly name.

Rules for the evaluation code:

- **Gold answers come from the simulator's world, never from a model.**
- **Nothing is tuned on test data.** Practice and test seeds are separate.
- **No real workspace data in the repository.** All names are made up.
- **Runs are reproducible.** Every random choice draws from a seeded generator passed in explicitly. Model calls record the model version and the raw reply.
- **The simulator writes the same event format real connectors do**, and its events enter through the real ingest path.

## Commands

- `pnpm install` installs everything.
- `pnpm check` runs the lint, the format check, the typecheck, `pnpm eval fixtures --check` and every test. It must pass before every commit.
- `pnpm format` rewrites files to the formatter's style.
- `pnpm dev` runs the desktop app from the source tree, with the interface served by a development server. It fetches Electron's binary first when that is missing. With `--watch` it also rebuilds the shell as its code changes and restarts the app.
- `pnpm build` builds the desktop app into `apps/desktop/out`.
- `pnpm e2e` builds the desktop app and starts it under Playwright (`apps/desktop/e2e`), on a temporary data folder. The app's windows appear on screen while it runs, and the screen has to be unlocked: behind a locked screen no window takes the focus, which the settings test checks its window does.
- `pnpm build:local` builds the desktop app, packages it, signs it with the first Apple Development certificate in the keychain, and replaces `/Applications/Kuroko.app` with it. It refuses to run while Kuroko is running.
- `pnpm kuroko <command>` runs the command line. Every command but `serve` uses the core that is running on the data folder, or starts one for the length of the call; a core that is just starting or stopping there is waited for. `--home <dir>` names the data folder; without it the command line uses the development folder, never the installed app's.
  - `status [--json]` prints the core's health, the depth of its job queue and its sources.
  - `serve [--dev]` runs the core in the foreground; `--dev` also serves the development methods.
  - `seed <folder>` loads a workspace folder such as `fixtures/workspaces/small` as a source, through `dev.seed`. It says how many events dated after now it left for a later seed, and exits with 1 when the folder holds lines that are not events.
  - `search "<query>" [--limit <n>] [--source <name>] [--json]` searches what the sources hold.
  - `sources [--json]` lists the connected sources and what each holds.
  - `rebuild index` derives the search index again from the event log, in place, through `index.rebuild`. It exits with 1 when a unit could not be derived.
  - `settings [--json]` prints every setting the core keeps. `settings set <key> <value>` changes one through `settings.set` and prints them all; the value is JSON, and text that is not JSON is taken as a string.
  - `secrets [--json]` prints which keys the core holds, and never a key. The command line has no way to type a key: without the app, a core takes its keys from the environment of the process that starts it.
- `pnpm eval fixtures` writes the sample workspace from its generator; `--check` changes nothing and fails if the files differ.

## Testing

- **No test reaches the network.** The HTTP and WebSocket seams refuse.
- **No test reads the clock or sleeps.** Tests advance a fake clock.
- **No test touches a real data folder.** Each test gets its own temporary folder and passes in any order.
- **Tests replace seams and mock nothing else.** The doubles come from `@kuroko/core/testing`.
- **No test loads Electron.** In the app's tests `electron` resolves to an empty stand-in (`apps/desktop/tests/electronStub.ts`), because the real package fetches Electron's binary when it is first loaded. A test that needs something from Electron supplies it with `vi.mock("electron", …)`.
- **A bug fix starts with a test that fails,** and that test stays.
- What a change must include:

| Change | Must include |
|---|---|
| A new source | Recorded responses, with every version they hold listed by hand for the suite to check the log against; the shared connector suite (`connectorSuite`) passes; its hosts added to the allow-list test |
| A new protocol method | Its schema; a contract test; `window: true` in the method table if windows may call it |
| A change on the live path | The `[timing]` numbers before and after, from a replay |
| A schema change | A numbered migration; a test that migrates a copy of the previous schema with data |

The first source that reads over HTTP also records a rate-limit response, and adds to the shared connector suite the check that only that source pauses and that its sync resumes.

To add a protocol method. Once the method is in the table, the compiler asks for its sample, its handler and its contract call.

1. Add it to `METHODS` in `packages/protocol/src/methods.ts`: strict schemas for its parameters and its result, whether a window may call it (`window`), and whether it is for development only (`dev`).
2. Add a valid call to `SAMPLES` in `packages/protocol/test/methods.test.ts`, tests of what its schemas must refuse, and its name to the lists that test pins. A method a window may call is one more name in the window list there.
3. Add its handler under `packages/core/src/server/`, in the file of its family (`secrets.ts`, `settings.ts`, `search.ts`, `sources.ts`, `index.ts`, `dev.ts`), and spread a new family into `createHandlers`. A handler checks what it is asked and shapes the answer; the work is done by the folders it calls.
4. Add a valid call to `VALID_PARAMS` in `packages/core/test/server/contract.test.ts`. The contract test then calls the method over a real socket, with that call and with parameters of every wrong shape.
5. Test what the handler does over a socket, as `packages/core/test/server/search.test.ts` does, and through a whole core in `packages/core/test/component/` when it changes what the core stores.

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
- Files are `lowerCamelCase.ts`; React components are `PascalCase.tsx`; standalone entry scripts are kebab-case.

**Strings, logging and errors**
- Interpolate with template literals, never `+` concatenation.
- Every string a user can see in the app goes through `t()`, with `{placeholders}` for values.
- Logs go through the logger, never `console.*`, and carry no content.
- **Messages for users** say what happened and what to do next.
- **Messages for developers** state the actual condition precisely, with recognisable values: `` `${key} = ${value} is outside [${lower}, ${upper}]` ``.

### Review triage: root-cause fixes only

Applies to every bug fix and every response to a review finding:

- Identify the root cause first and state it in one sentence before writing any code. If the finding's premise is wrong, say so and don't change code.
- Fix at the owning layer (the store, the shared helper, the API boundary), never per call site. Before committing, search the repository for other occurrences of the same pattern and fix them in the same change.
- Never make the reported instance pass by adding special-case guards, hardcoded values, `any`-casts, swallowed errors, or weakened or disabled assertions and tests.
- A fix that doesn't touch the file or function where the defect originates needs an explicit justification for why it belongs where it is.
