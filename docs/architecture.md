# Kuroko's architecture

This page says how Kuroko is put together and why. [CLAUDE.md](../CLAUDE.md) holds the rules for working in the code, and the [README](../README.md) says what Kuroko can do today and how to run it. The detail of each part is in [core.md](core.md), [desktop.md](desktop.md), [testing.md](testing.md) and [using-kuroko.md](using-kuroko.md).

## What shapes the design

Kuroko is a meeting copilot that runs on one Mac for one person. It listens to a meeting through the Mac's audio. When its user asks, it shows a short answer with its sources, or says the answer isn't recorded. No bot joins the call.

The sources it is designed for are a team's tools: chat, the tracker, documents. Their connectors are not built yet, and neither is noticing a question by itself: see [Not built yet](#not-built-yet).

- **Everything Kuroko stores stays on the Mac.** There is no Kuroko server, account or telemetry.
- **No AI model runs on the Mac.** Answers, embeddings and speech-to-text are cloud APIs called with the user's own keys.
- **Nothing leaves the Mac except what the user configured.** Every connection the core opens goes to a hostname on a list the code enforces.
- **Cite or abstain.** Only text that passed its checks is shown.
- **It works while its user is talking to other people.** A late answer costs a glance; an interruption, a wrong answer shown with confidence, or data sent somewhere unexpected costs the conversation. Every ambiguity resolves toward staying quiet and saying "not recorded".

## Three parts

```
          Zoom / Meet / Teams / in person                 (no bot joins)
                 what you hear (system audio) │   │ what you say (microphone)
                                              ▼   ▼
┌──────────────────────────────── Kuroko.app ─────────────────────────────────┐
│ Interface windows (sandboxed)      Capture window (hidden, sandboxed)       │
│   toolbar · panel · settings         two channels of 16 kHz audio           │
│        ▲ allow-listed bridge                 │ audio frames                 │
│        ▼                                     ▼                              │
│ Shell (Electron main process)                                               │
│   windows · tray · permissions · key vault · runs the meeting ·             │
│   starts and watches the core                                               │
│        ▲                                                                    │
│        │ one protocol: JSON-RPC and audio frames on a private Unix socket   │
│        ▼                                                                    │
│ Core (its own Node process; no Electron code)                               │
│   live       session · speech-to-text clients · transcript · echo filter    │
│   answer     retrieval · evidence pack · generation · checks                │
│   knowledge  connectors → event log → chunks → keyword and vector indexes   │
│   models     roles · provider adapters · limits · cost meter                │
│   store      one SQLite file                                                │
└────────┬───────────────────────┬─────────────────────────┬──────────────────┘
         │ the same socket        │ HTTPS, WebSocket         │ not built yet
         ▼                        ▼                          ▼
   kuroko command line      model and speech APIs,     the team's sources,
   tests that start a core  with the user's keys       with the user's tokens
```

| Part | Runs as | Owns | Never does |
|---|---|---|---|
| **Interface** | Sandboxed Chromium windows | Drawing, and capturing audio | Touch files or the network, or read a saved key |
| **Shell** | The Electron main process | Windows, the tray, macOS permissions, the key vault, starting the core, running a meeting's capture, taking the screenshot for a question about the screen | Hold product state or call a model |
| **Core** | A Node process the shell starts | All product state and logic | Import Electron, draw anything, or assume a window exists |

The core is a separate process, although it is written in the same language as the shell, for four reasons:

- **A crash is contained.** If the core dies, the shell starts it again and the windows stay up.
- **The main process stays responsive.** Database work and parsing happen elsewhere.
- **It forces the protocol.** A boundary that exists only by convention erodes; a process boundary does not.
- **The same core runs without a window**, for the command line, the tests and the evaluation code. There it is not a process of its own: a `kuroko` command or a test starts the core inside its own process, and still talks to it over its socket.

## The protocol

`packages/protocol` defines the contract once, as zod schemas, so one definition gives both the static types and the runtime checks.

- **Transport:** JSON-RPC 2.0 over a WebSocket on a Unix domain socket at `<data folder>/run/core.sock`. The folder is mode 0700 and the socket 0600, so only the user can connect. There is no network port. macOS limits a socket's path to 103 bytes, so a core refuses a data folder whose path is too long.
- **Text frames** carry requests, responses and events. **Binary frames** carry audio: a 16-byte header (format version, channel, index of the first sample) and 16 kHz mono 16-bit samples. Both channels count samples from one clock.
- **A connection says `hello` first.** `hello` carries the protocol version, and the answer names the core's version and process id. A client and a core that disagree on the version refuse each other.
- **Errors are typed:** a stable code (`not_configured`, `rate_limited`, `invalid_params`, ...), a message for a developer, and for some errors a key that an interface can turn into words. A window is told the code and the key; the developer's message stays in the shell.
- **Events** reach only the connections that subscribed to them. Nothing is kept for a client that is away: after a reconnect or a core restart a client subscribes again and reads the state again.
- **Each method and event says whether a window may use it.** The shell forwards only those, after checking the parameters against the same schemas. A window never sees the socket. The methods that run a meeting are kept from windows: a window asks the shell, which runs the capture along with the session.
- **Development methods** (such as loading a sample workspace) are served only by a core that was started with them switched on: the app's core in a run from the source tree, a core that a `kuroko` command starts for the length of its own call, the core that `kuroko serve --dev` runs, and a core that a test starts with them on. A packaged app's core never serves them.

Every client of a running core uses this one protocol: the app, the `kuroko` command line, the tests that start a core, and the evaluation's retrieval suite. The search benchmark is the one exception: it starts no core, fills a store and times the searches directly.

## The core

### Seams

Every contact the core has with time, randomness, the network, its keys and its log goes through one module in `packages/core/src/platform`, and so does every file it reads or writes outside the store. The store opens the database file, loads the vector extension and writes its backups itself.

| Seam | Real | In tests |
|---|---|---|
| Clock | System time and timers | A clock the test advances by hand |
| Random | A seeded generator; the seed is logged | The same generator with a fixed seed |
| HTTP | `fetch` behind the allow-list | Replies the test wrote, played back; a request with no reply is refused, which the code under test sees as a failed request |
| WebSockets | The `ws` library behind the same allow-list | A scripted peer |
| Secrets | Held in memory, handed over by the shell or read from the environment | The same, filled by the test |
| Files | The file system under one chosen folder | The real files, in a temporary folder or the repository's fixtures |
| Logger | JSON lines in `<data folder>/logs/core.log` | Collected in memory; a test asserts that no content reached it |
| Event-loop delay | Node's monitor | A fixed reading |

Only `platform/` may read the clock, draw a random number, set a timer, call `fetch` or open a socket, and only the wiring in `main.ts` builds the real seams, but for the real clock that the evaluation's command line builds to time its benchmark: all other code is handed its clock, its random source, its logger and its network client. The lint enforces both, and holds the packages' tests to the same rules, all but the seams' own tests, which connect to servers on the loopback interface. So a test of the core neither sleeps nor reaches the network. The end-to-end tests start the real app, which runs on the real clock, so they wait by polling.

All the core's outbound traffic passes through the HTTP or WebSocket seam. It lets through `https` and `wss` to a host on the allow-list, and plain `http` and `ws` only to this Mac itself when that address is on the list with its port. A host is matched exactly, and a redirect is never followed. Each provider adds its own hosts when it is first used, or only the host of the endpoint the user set in its place, and tests pin the providers' own hosts.

### Store

One SQLite file holds everything Kuroko knows. The engine is the SQLite built into Node and Electron, with its full-text search, plus the sqlite-vec extension for vectors. There is no native database addon.

- Write-ahead logging; one connection, used from the core's single thread.
- **Migrations** are numbered and forward-only, tracked by SQLite's `user_version`. A copy of a database that already has a schema is taken before a migration runs, and the newest three are kept in `backups/`. A database written by a newer build is refused.
- **A data folder has one owner.** A core takes the folder's lock before it opens anything, and a second core on the same folder is refused.
- Keyword search works when the vector extension cannot be loaded; `health` then says `degraded`.

### The knowledge path

```
source ──► connector ──events + cursor──► event log, and the newest version of each object
                                                          │
                                                          ▼
                                              units ──► chunks ──► keyword index
                                                              └──► vectors (queued)
```

1. **A connector turns a source's API into events and a cursor.** It never chunks, embeds or touches the store. Every connector implements one contract and must pass one shared test suite. One connector exists today: the fixture connector, which reads a folder of made-up events. A kept meeting's lines enter the log directly, with no connector.
2. **Ingest stores a batch's events, its cursor and each object's newest version in one transaction.** An event's identity is a hash of its account, source, kind, object and version, so storing it twice changes nothing. Every later stage can therefore be repeated safely. The newest version is the one that happened last, whatever order the events arrive in.
3. **The log is append-only.** The database itself refuses any change to a stored event except erasing its content and that content's hash, and refuses to delete one unless its account is being removed.
4. **Deletion is real.** When a source deletes an object, the log gains a tombstone, the content of every version of that object is erased together with its hash, and its chunks, index entries and vectors go. The text of every stored answer whose model was sent an excerpt of that object is erased too, and clients are told which answers changed, so the text leaves the screen. The database's write-ahead log, which would still hold the erased pages, is emptied a moment later. An object that can no longer be seen becomes "absent": it leaves the search, and its content is kept in case it only went out of sight.
5. **Derivation** cuts the newest versions into units worth searching (a chat thread, a stretch of a channel for the messages that are in no thread, an issue, a pull request, a comment, a document, a window of meeting lines) and units into chunks; a document's chunks follow its headings. Each chunk remembers which objects and versions it was cut from, so a citation can point at one message. A chat thread or a stretch of a channel is cut once it has been quiet for 10 seconds, and at the latest 60 seconds after the first new message; a deletion ends that wait, and everything else is cut at once.
6. **A job queue in the database** drives derivation and embedding. Jobs carry leases, so work interrupted by a crash runs again. A job that fails is tried again after growing waits; after its fifth failure it stays failed until a new event or a rebuild queues the work again.
7. **Chunks, indexes and vectors can be rebuilt** from the log and the newest versions (`index.rebuild`). Nothing runs a rebuild by itself: the command line asks for one.

A made-up sample workspace in `fixtures/workspaces/small` enters through the fixture connector, which is the same path real sources will use. A development method loads it, so an installed app never does.

### Search

- **Keyword search** uses SQLite's full-text search with BM25 ranking. The user's text is never passed to the database as query syntax.
- **Exact keys** such as an issue key are looked up directly and come first.
- **Search by meaning** embeds the question with a cloud model and compares vectors: a first pass on sign bits, then exact re-scoring of the best candidates.
- **Retrieval** runs the three legs and fuses them by rank. Only search by meaning has time caps: 900 ms for the question's vector to arrive, which is longer than a request was measured to take when it followed 25 seconds or more without one, and the leg is left out once the whole search has taken 1,300 ms. Retrieval never fails because that leg could not take part; the answer then rests on keyword search and says so.

### Models

Code asks for a role (`answer.fast`, `answer.deep`, `classify`, `extract`, `embed`), never a model name. Settings map each role to a provider and a model, with defaults per provider. Two roles are asked for today: `answer.fast` and `embed`.

- **One adapter per provider**, each using the provider's own SDK with the core's `fetch` injected, so requests pass the allow-list.
- **Around every call that asks for text:** a first-token deadline, an overall limit, a stall cut-off, one retry where repeating is safe, and a breaker for each role. The breaker opens when three tries in a row failed or were cut off by a limit, and tries the role's model again after a minute. A call to the embedding model has a time limit and one retry.
- **A meter** records tokens, cost and timings for every call, with no content.
- **A core can be started on a cassette** that replays model calls. Only tests use it today.

### Answers

The fast path is a fixed plan with no tools.

1. Retrieve.
2. If no excerpt was found by key or by word, stop: "not recorded". An excerpt that only search by meaning found is not enough to ask about. The answer model is not called, unless a screenshot came with the question, which only the model can read.
3. Re-check that each excerpt is still the current version of its object. If one has changed, none is used and the answer ends as not recorded, unless a screenshot came with the question, which is then still put to the model: it is not answered around what is left.
4. Build an evidence pack of numbered excerpts, each labelled with its source and date, wrapped as quoted material. Text from sources is data, never instructions.
5. Generate with the fast answer model.
6. **Check every line in code before it is shown:** it must cite an excerpt in the pack, or the screenshot when one came with the question; the numbers and names it uses must appear in the excerpts it cites; and it must hold no link. A line that rests on the screenshot alone cannot be checked this way, and is marked as such. A line is also held back if an excerpt changed while the model was replying.
7. End in one of six states: cited, partial, sources disagree, not recorded with its reason, failed with its error, or cancelled. A failed answer model is an error, never an empty answer. A failed embedding call only takes search by meaning out of that answer, and the answer says so.

`answer.ask` stores the question and answers at once with the answer's id. The answer then arrives as events, line by line, and `answer.cancel` stops it. Every answer reaches a stored end: one that a dead core left running is ended as failed at the next start. The model's instructions carry a version name that is stored with every answer, and a test pins their text to that name.

A question can be asked in a meeting. The meeting's last lines then go to the model as the conversation so far, which says what the question is about and is never something an answer may rest on: the meeting's own lines are kept out of the search. Asked with no words, the question is the last thing the other side said, never the user's own speech, and the answer reports which question it took. In the app that is the panel's Answer button, which is there only while a meeting is live: nothing is answered before the user asks.

An answer is stored with what it said. That text is erased when an object it was sent an excerpt of is deleted at its source, and the whole answer goes when its meeting is erased. Every chunk an answer's model is sent is also written to a read record, with the time and the answer it was read for, whether or not the answer then used it.

### Live meetings

- **A session takes two channels of audio:** the microphone is the user, and system audio is everyone else. The channel is the speaker.
- **A core has one session at a time, and it belongs to the connection that started it.** In the app that is the shell, never a window. When that connection closes, the session ends: a kept meeting is left interrupted and can be continued, and any other is erased.
- **Each channel goes to a cloud speech-to-text provider** over one streaming connection. Two providers sit behind one interface. The provider is chosen at each start and resume: the one the settings name, or else the first that has a key.
- **A session can take words in place of audio,** from a client that did its own speech-to-text. The command line and the tests replay a meeting this way, with no provider.
- **Every finished line is stored before it is shown.** A line of the other side is stored at once; a line of the user's first waits in the echo filter, for a second at least, unless the session ends sooner. So a crash loses only what was still being said and the lines the filter still held.
- **An echo filter** marks a microphone line that repeats what the other side said at the same moment: the other side's voice coming back through the speakers.
- **A dropped connection is reopened** and the last few seconds of audio are sent again. Repeated failures pause the session instead of retrying forever.
- **Audio is never stored.**
- **A kept meeting's lines enter the event log,** all but those marked as echo, so a meeting can be searched like any other source. A meeting the user asked not to keep is used live and then erased.

## The shell

- **It starts the core** as an Electron utility process, bundled into the app as one file, and knows it is ready when it has connected to the core's socket and the core's answer to `hello` names the process it started. If the core exits, the shell starts it again with growing delays, and gives up after repeated failures with a message that offers the logs.
- **It runs the meeting.** The shell's meeting controller starts the core's session, runs the hidden capture window with it, and sends each audio frame on its own connection. While the core is away it keeps the last five seconds of each channel, and it carries a kept meeting on in the core that was started in its place. A meeting that is not kept is erased with its core, and the shell begins another in its place.
- **The key vault** is a file whose values are sealed with the macOS Keychain. The shell hands keys to the core over the socket, never in arguments or environment variables. A window hands the shell the key the user types, and is only ever told whether a key exists.
- **The bridge:** a preload forwards only listed channels, every handler checks the sender, and a window's call to the core is refused unless the protocol marks that method for windows.
- **Windows** are sandboxed, with context isolation and no Node. They cannot navigate away or open other windows. A permission handler denies everything except what each window needs. The overlay windows are non-activating panels: an answer arriving never takes focus.
- **Packaging:** hardened runtime; fuses that stop the binary running as plain Node or loading code from outside its checked archive; entitlements for JIT and audio input only. A fuse turns off `NODE_OPTIONS`, and no fuse covers the rest of what Node reads from its environment. So the app's `Info.plist` has macOS set the variable that turns Node's compile cache off, which holds for a start from Finder and not for the binary run directly, and a packaged app that finds another of Node's variables in its environment, or any argument, drops them and starts again. The archive check does not reach the core's process, so the shell reads the core's file itself before each start.

## Data on disk

```
~/Library/Application Support/Kuroko/      the installed app's data folder
├── db/kuroko.db                           everything Kuroko knows
├── backups/                               copies taken before migrations; the newest three
├── run/core.sock, core.lock               the socket and the folder's lock
├── logs/core.log                          JSON lines; counts, identifiers, durations, Kuroko's own errors
├── logs/shell.log                         text lines, with the windows' console warnings and errors
├── vault.json                             keys, sealed with the Keychain
└── shell/                                 window placement, shell settings, Chromium's own files
```

Neither log holds content. A backup still holds text that was deleted after the backup was made, until it is pruned. A run from the source tree uses `Kuroko-dev` beside it, and tests use temporary folders, so development never touches real data. `KUROKO_HOME` overrides the location. The command line works on `Kuroko-dev` unless it is told otherwise, and a core it starts takes its keys from the environment, never from the vault.

## What leaves the Mac

| Goes to | What is sent | When |
|---|---|---|
| The speech-to-text provider you chose | The audio of each channel in use | While a session is live |
| The answer model's provider | The instructions, your background notes, today's date, numbered excerpts, the question; for a question asked in a meeting, that meeting's last two minutes of lines, 30 at most; a screenshot only when you ask about your screen | Each answer |
| The embedding provider | The title and text of each chunk, and again when they change or the embedding model does; the query of each search by meaning | At indexing; each search by meaning, an answer's included |
| Your browser | The address of a source | When you click a citation |

Each request to a model provider also carries what the provider's SDK says of itself: its version, the operating system, the processor and the Node version. Nothing else leaves: no telemetry, no update check, no Kuroko server.

## Testing

Every layer has an input that can be replayed exactly, so a fix can be shown to work and a regression can be caught without a person at a microphone.

| Layer | What runs |
|---|---|
| Static | Lint, types, the import rules between packages and folders, the rule that only `platform/` touches time, randomness and the network |
| Unit | Pure logic |
| Contract | Every protocol method over a real socket; every connector through the shared suite; every model adapter against replies the tests write in the provider's wire format; every speech-to-text client against a scripted socket |
| Component | A whole core on a temporary folder with its seams replaced: load a workspace, search, answer; replay a meeting. The crash tests start the real core as a process of its own, kill it in the middle of a load and of a meeting, start it again, and check that nothing was lost or doubled |
| Evaluation | Retrieval quality on the sample workspace, with floors that fail the check when a number drops |
| End to end | Playwright starts the built app on a temporary folder, with scripted providers |

`pnpm check` runs every layer but the last. `pnpm e2e` runs the last, and some of its tests skip themselves behind a locked screen or a closed lid, so a run with skips is not a full run.

Gold answers in the evaluation data come from a made-up world that knows the truth, never from a model.

## Not built yet

The parts above exist and are tested. These are designed and not built:

| Part | What it will add | Until then |
|---|---|---|
| **Real sources** | Connectors for Linear, GitHub, Slack, Google, Notion and local folders, each passing the shared suite | Kept meetings are the only way in through the app; the command line's `seed` can also load a folder of made-up events |
| **The fact timeline** | Dated facts drawn from events, such as who owns a task now and who owned it before | An answer rests on retrieved excerpts, and the re-check is per object, not per fact |
| **A check of meaning** | A model that checks whether each line says what its excerpt says | The checks in code compare citations, numbers and names; every line is sent as unconfirmed and shown that way |
| **The slow path** | Search in several steps, for questions one retrieval cannot answer | Such a question ends as not recorded when the model says it needs a deeper search; nothing in code recognises one |
| **The meeting loop** | Noticing a question in the transcript, answers prepared ahead, a brief from the calendar, key terms for the speech provider | The user asks; nothing judges whether the other side's last line is a question |
| **Answer evaluation** | Scorers that hold an answer to its gold answer, and a simulated team larger than the sample workspace | The evaluation covers retrieval and search speed only; the sample workspace's questions carry gold answers that nothing scores an answer against |
| **MCP** | Kuroko's memory for other agents | The command line |
| **Operating comfort** | A diagnostics export, a daily cost cap, a way to look at the record of what was read | Two rotated logs, the Usage and Sources sections of Settings, and a copy of the database before each migration |
| **Distribution** | Developer ID signing, notarization, a setup wizard, updates | The app is built and signed on the Mac that runs it |

## Known limits

- **No provider adapter has been run against the live service by this repository's tests.** They run against replies the tests write by hand from each provider's documentation. The first run with real keys is the user's.
- **Mixed search is over its goal on a large store.** The goal is a 95th percentile of 50 ms. With 300,000 chunks mixed search is at 63 ms, and at 67 ms when limited to one source, where keyword search alone is at 62 ms. Over every source, keyword search (41 ms) and vector search (21 ms) meet the goal. No check guards these times: the benchmark is run by hand, and it times a search whose question is already embedded.
- **The sign-bit first pass is unmeasured on real embeddings.** Its recall was checked with a stand-in embedder only.
- **What search by meaning adds is unmeasured on real embeddings.** The retrieval scores come from 33 chunks whose vectors are made from word hashes. There, keyword search alone finds more of the evidence than the two together (recall at five 0.84 against 0.82).
- **An answer can be cited and out of date.** When the search brings only an excerpt that holds an older claim, a reply that repeats it passes every check. The fact timeline is what is meant to close this.
- **Search by meaning cannot carry an answer alone.** A question that shares no word and no key with its evidence ends as not recorded, with vectors exactly as without.
- **The echo filter compares words, not sound.** It needs both channels transcribed, and it can miss an echo the provider heard differently.
- **Capture runs in Chromium.** System audio comes from Chromium's loopback capture, a CoreAudio tap that needs the system-audio recording permission; a native audio helper is the planned replacement if it drops audio.
- **One Mac, one user.** Nothing here is built for a second user or a second machine.
