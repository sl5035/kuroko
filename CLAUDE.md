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
| `server/` | The socket, JSON-RPC, subscriptions, the method handlers, the scheduler that runs queued jobs, the choice of a speech-to-text provider and what takes a meeting's lines into the event log: wiring only |
| `cli/` | The `kuroko` command |
| `testing/` | Test doubles and the shared connector suite, exported as `@kuroko/core/testing` |

Built so far: the seams, the store with the event log and the chunks derived from it, the `fixture` connector, ingest up to searchable chunks, keyword search, the product settings, the keys a core is handed, the meeting session with its echo filter and its two speech-to-text clients (`live/`), the server and the command line. `models/`, `ledger/` and `answer/` do not exist yet, and neither do vector search, the embedding queue or any connector to a real source. Of `live/`, the triggers, the meeting brief and the key terms sent to a provider do not exist yet either, and neither speech-to-text client has been run against its provider: their message shapes are the ones the providers documented on 2026-12-04 and 2026-12-05. The database already has the tables the missing parts will write (model calls, vector bookkeeping, answers), and nothing writes them yet.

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
- `live/` imports `answer/`, `models/` and `store/`. It may not import `ingest/`, so a session never touches the event log: `server/meetingLog.ts` is handed each line a session keeps, and takes it there.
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
- **The product settings are the core's, in its database.** The protocol's `SETTINGS` table gives each setting its schema, its default and whether a window may change it. It holds `answer.notes`, `stt.provider` and `stt.endpoints`; no window may change the last, which decides where audio is sent. `settings.get` answers with every setting. `settings.update` changes the settings a window may change and refuses any other key, and `settings.set` changes any setting and is kept from windows. A call's changes are stored all together or not at all, and `settings.changed` then names the settings whose value is now another. A stored value that no longer fits its schema reads as the default, with a warning in the log that names the setting and not the value.
- **Write before you act.** An event is stored before it is acknowledged; a transcript line is stored before any client is told that it is final; the removal of an account is marked on the account and queued before anything of it goes. From then on the account is listed, searched, loaded into and derived no more, and a removal that is cut short goes on after the next start.
- **A core holds one meeting session, and the connection that starts it owns it** (`live/session.ts`, served by `server/session.ts`). `session.start` stores a meeting row before it answers. Only the owner's audio frames and transcript events are taken. When the owner's connection closes, or the core stops, a meeting that is kept is left `interrupted`, with every line it had, for `session.start { continues }` to carry on in; one that is not kept is erased. A session takes either audio, which the core sends to a speech-to-text provider, or the words of a client that already did (`source: "transcript"`), which is how a recording is replayed. `session.transcriptEvent` is kept from windows. The times such a client gives count from the start of its session and lie within a day of it (`MAX_SESSION_MS`). The session adds where a meeting that is carried on had got to, and refuses a line, a provider's as well, whose end is then beyond what a number holds exactly: stored, the line could not be read back.
- **Audio is sent on and dropped.** Each channel is one stream at the provider. Nothing of it is written to disk or to a log. A stream that fails is opened again after a wait, and sent the channel's last five seconds again; the fifth failure of one channel within a minute, or a refused key, pauses the session with a notice, which also closes the streams a provider bills for. A stream that cannot be opened, or whose provider has not answered within five seconds, has failed like any other, and so has one whose provider has sent no message its client expects once it was sent five seconds of audio. What the new stream says again of words that are stored is dropped word by word, by the times of the words: no provider times the same audio alike twice. What a failed stream had said in progress is stored as a line, as far as the next stream is not sent its audio again or lets go of it while it connects: a provider that ends a line with the speaker's turn has said nothing finished of a long turn. The rest stays owed until the next stream has said it finished, since what a stream says in progress is lost with it. When that stream fails in its turn, the rest is cut again where the audio of the stream after it begins, together with what the failed one had itself said in progress beyond it. A session that is paused, finished or stopped while something is still owed stores it at once, and so does one in which no stream follows. A stream that is replaced before its provider's time limit keeps its audio to itself: the new one begins a stretch of its own, so the old one's last words are stored whenever they come. A stream logs what it lost when it closes, as counts (`stt/stream_closed`). It keeps the audio it is sent while its connection is made, five seconds of it at the most, and once it is connected it tells the session how much older audio it let go of. The session logs that (`live/audio_dropped`) and tells the channel's clients of a gap (`audio_gap`), which it also counts, unless the stream was opened in place of one that failed: of that break they were told when it happened.
- **A transcript is rows of the database** (`meeting`, `meeting_segment`). A line of the system channel is stored the moment it is final. A line of the microphone is held a second for the echo filter, then stored with its verdict: an echo is kept in the meeting and out of everything else. An echo repeats, in order, most of the words the other side said around it, by the words' own times where a line brings them, and holds three words or more: a short answer of the user's own is never one. A line is held longer while the system channel's stream waits to be reopened, and while that stream works through the seconds it was sent again, which a provider takes only a quarter faster than they were said: until then the words the line may echo have not come. Only audio counts toward that wait: a stretch of the meeting the stream was sent no audio of adds nothing to it. A line of the microphone that the database refuses stays held, with the lines after it, and is tried again a second later and when the session is finished. Lines are numbered in the order they were said, as far as that is known when each is stored: a microphone line that still waits takes the lower number when a line the other side began after it is stored first. A crash loses what was being said, and the microphone's lines that were still held: a number such a line had been given then stays unused.
- **A meeting that is kept is a source like any other.** `server/meetingLog.ts` appends each stored line that is no echo as a `transcript_segment` event, through `appendBatch`, under the account `meetings` (source `meeting`), which it makes with the first such line. Derivation then cuts it into chunks as it does any source's text. A start appends again the lines of a meeting a dead process left live, which the log takes only where it lacks one. A line the log refuses when it is stored stays owed to it: a job (`meeting_catch_up`) appends the lines the log lacks of that meeting a minute later, and is asked for again, across restarts, until the log has taken them.
- **A meeting that is not kept never reaches the log.** Its lines are in the two tables while it runs, so a client can read them, and the rows are deleted when it finishes, when its owner goes, when the core stops, or at the next start after a crash. A start that has a migration to run deletes them before it opens the store (`main.ts`): the store copies the database before it migrates, and a meeting deleted only afterwards would stay in that backup.
- **Erasing a meeting appends a tombstone for each of its lines**, in the transaction that deletes its rows, and cuts the units those lines were in again in that same transaction: `session.discard` and `meetings.delete` both do. So the log, the chunks and the full-text index have lost its text by the time the call is answered, and nothing of it waits for the background work, which a core that stops leaves undone. An erasure therefore holds the event loop for as long as the meeting is long: a few milliseconds for a short one, about a third of a second for one of 2,400 lines. `meetings.delete` refuses the meeting in session, which is discarded instead.
- **The speech-to-text provider is chosen afresh at each start and resume of a session** (`server/stt.ts`): the one `stt.provider` names, or with `null` the first of AssemblyAI and Deepgram that has a key. A provider that was named and has no key is never replaced by the other: the session is refused with `not_configured`, and the refusal names the key. The provider's hosts, or the host of the address `stt.endpoints` gives for it, join the allow-list only then.
- **Live work never waits for background work.** Background work gives the event loop its turn after every job it runs and every batch it stores, and no job is longer for a larger account: an account is removed a few rows to a job.
- **Cite or abstain.** Only text that passed its checks is shown.
- **Every outbound request goes through the `platform/` HTTP or WebSocket seam**, which refuses any host that is not on the allow-list. Connectors use plain HTTP through it, not vendor SDKs. A model SDK is allowed because it accepts the injected `fetch`. The WebSocket seam gives up on a connection that has not opened within five seconds, which its listeners hear as an error and a close.
- **Code asks for a model role** (`answer.fast`, `classify`, `embed`, ...), never a model name.

### The desktop app today

The app in `apps/desktop` is mid-move onto the core. Paths below are relative to `apps/desktop`.

| Folder | Holds |
|---|---|
| `src/main/` | The shell: the entry, `windows/`, `bridge/`, `capture/`, `meeting/`, `services/`, `supervisor/`, the tray and the shortcuts |
| `src/preload/` | The preload that exposes the bridge to a window |
| `src/renderer/` | The interface the windows on screen draw, with its `index.html`, and `capture.html`, the page of the audio capture |
| `src/capture/` | The interface's audio capture: the device policy, the worklet, the resampler, the framer and the page that runs them |
| `src/shared/` | What both sides import: types, the bridge contract, interface text |
| `resources/` | Icons and the entitlements file |
| `tests/` | The app's tests |
| `out/` | What `pnpm build` writes; not in the repository |
| `release/` | The packaged app that `pnpm build:local` signs; not in the repository |

- **The shell starts the core and keeps it running** (`src/main/supervisor`). The build bundles the core's process into one file, `out/main/core.js`, beside the shell's own. Once the app is ready, the shell starts that file as an Electron utility process named `Kuroko Core` on the app's data folder, and takes the core as ready when it has connected to the folder's socket and the core's answer to `hello` names the process the shell started. A core that is not ready within 120 seconds is killed. Those 120 seconds count everything a core does before it serves its socket, which includes copying its database and migrating it: that is why they are so many, and a start that needs longer still never succeeds. A core that dies is not waited for: its exit is seen at once. When the core's process ends without being asked to, the shell starts it again after 1 second, then 2, 5 and 10. The fifth exit within two minutes leaves the core stopped: the tray and the settings window say so and offer the logs, and the app has to be started again for another try. A core that hangs at every start comes to that too: the 120 seconds a start was waited for in vain do not count toward forgetting the exits before it, so the fifth start in a row that is not ready in time leaves the core stopped. Quitting asks the core's process to end, waits for it to end, and kills it if it is still there 5 seconds later. The shell asks by a signal to the process it started and never over the connection, so it cannot stop a core that is not its own.
- **The shell uses no core but the one it started.** It never connects to a socket that was there before its core's process started: such a socket is another core's, or one a dead core left behind. A core it does reach must name the shell's own utility process in its answer to `hello`. One that names another process took the folder in the moment after the shell started its own: the shell closes that connection and tries again until the deadline, exactly as after a refused connection. So while another core owns the data folder, as `pnpm kuroko serve` on the same folder does, the app's core cannot start and the shell gives up as above, without using or stopping the other one.
- **The core's process gets two arguments and a bare environment.** The arguments are the data folder and the path of the sqlite-vec library, which electron-builder copies into the packaged app's Resources because a library cannot be loaded from inside `app.asar`. The environment holds `HOME` and `TMPDIR` and nothing else of the shell's, so no key and no setting of Node's reaches the core that way. Both are always set, from the system when the shell's own environment lacks one: Electron takes an empty environment for none at all, and gives such a process the shell's whole one. The one line the core writes to stderr when it fails goes into `logs/shell.log`; anything else written there is passed on to the shell's own stderr and reaches no file.
- **Answers do not use the core yet.** They still run in the shell (`src/main/services`: `chat.ts`, `llm.ts`, `ownKey.ts`), on the user's own key, and are given nothing of a meeting. The shell keeps no transcript, so an answer has no context from one, and nothing calls the hands-free answer any more: the auto-answer setting and its control do nothing until answers move to the core. The shell hands the core no key yet either: nothing in the app calls `secrets.set`, so the app's core refuses every meeting with `not_configured`, and a core that starts again in a meeting will have to be handed its keys before the meeting is carried on in it.
- **Windows hold no state.** Services in `src/main/services` take their collaborators in a `deps` object, so tests pass stand-ins.
- **One typed contract for the bridge.** `src/shared/ipc.ts` lists every channel, and a test fails when the interface does not use one. The preload forwards only those. Every handler rejects senders that are not the app's own top-level frames (`src/main/bridge/guard.ts`). A window can change only the settings it has a control for: what to listen to, the microphone and auto-answer. Of the microphone the control is the way back to the default one: no window on screen may use a device, so none can list the microphones by name, and the source menu offers the default one in place of one that was picked earlier. One more channel, `CAPTURE_PORT_CHANNEL`, carries a port and is no page's to use: the shell sends it to the capture window alone, and the preload posts the port into that window's page.
- **A window reaches the core through the shell, and only for what the protocol marks for windows** (`src/main/bridge/core.ts`). A window never sees the socket. `window.api.core.call(method, params)` asks on the `core:call` channel. The shell refuses a method that is not in the protocol's `WINDOW_METHODS`, checks the parameters against that method's schema, and only then calls the core over the supervisor's connection. The call resolves to `{ ok: true, result }` or to `{ ok: false, error: { code, messageKey } }`, and does not reject for a failure: an error thrown across the bridge would keep only its message. The code is one of the protocol's, `unavailable` while the core is not ready and when it has not answered within 15 seconds, and the message written for a developer never reaches a window. Each time the core becomes ready, the shell subscribes that connection to the protocol's `WINDOW_EVENTS` and passes each event on to every window on `core:event`. The toolbar and the panel listen there for where the core's session stands and for a meeting's lines (the hooks in `src/renderer/lib/meeting.ts`). `core:state` tells a window how the core is doing, when it asks and at each change: the state, and the supervisor's reason for it. In the interface, `src/renderer/lib/core.ts` has the typed client and the hooks `useCoreStatus` and `useCoreCall`.
- **A method or an event that a window needs is marked in the protocol, and nowhere in the app.** Give it `window: true` in the protocol's method or event table. The bridge, the types of `api.core.call` and the bridge's tests all read those tables, so the app has no list of its own to keep up. A window is never given a channel of its own to the core.
- **Three settings have no control yet:** hiding the windows from screen capture (on), starting at login (off) and the global shortcuts (none bound). Each keeps its default until the settings window has a control for it.
- **The shell and the interface share code only through `src/shared`.** The interface is `src/renderer` and `src/capture`. Neither side imports from the other, and `src/shared` imports from neither. A window runs the interface and `src/shared`, so they import no `electron` and no Node built-in. Of the protocol they take types alone, with `import type`: any other import puts the contract's schemas and their library into every window's script. The lint enforces all of it (`eslint.config.js`), for an `import()` expression as for an import statement, and for a path that climbs out of an alias as for a relative one. One file of the interface runs in no window: the worklet (`src/capture/worklet.ts`) runs on the audio thread, and the lint refuses it every global that thread lacks, since TypeScript checks it against a window's. The shell has a folder named `capture` as well, `src/main/capture`: from a folder beside it the lint lets a file of it be named outright, as `../capture/manager`, and refuses every other way into a folder of that name.
- **The overlay windows are non-activating panels** (`src/main/windows`).
- **The settings window is an ordinary window, and only the user opens it:** from the tray's menu, or from the toolbar, with its gear or with the button it offers when a start was refused for want of a key, and from nowhere else in the shell. It has a frame and a title and takes focus. There is only ever one, which asking again brings forward, and closing it closes nothing else. It is hidden from screen capture as the overlay is, hidden and brought back with the overlay without taking focus, and given no permission at all. Unlike the overlay's windows it is throttled while out of sight, which is what lets its page know that it is out of sight.
- **A section of the settings window is one line** in `SECTIONS` (`src/renderer/windows/SettingsWindow.tsx`), with its component beside that file. The first, Diagnostics, shows the core's state in words and, while the core runs, what `health` says, which it asks again every five seconds while the window is in sight and the last answer is not still awaited. While audio is captured it shows the capture as well: where it stands, the frames, the last sample and the gaps of each channel, and how often the capture window was made again. The shell says on `capture:state` when the capture starts, changes and ends, and the counts are asked for there every second. The second, Meetings (`SettingsMeetings.tsx`), lists the meetings that are over, which `meetings.list` gives newest first: by day, each with the time it began, its title, its length and its lines. The list is asked for again at each `meetings.changed`. One that is opened shows every line `meetings.get` gives, an echo marked as one, and is deleted with `meetings.delete` after a confirmation that says the search loses it too. The helpers that put a day, a length and a count of lines into words are in `src/renderer/lib/meetings.ts`. The other sections arrive with their features.
- **Only the window manager makes windows** (`src/main/windows/WindowManager.ts`): each is sandboxed, cannot leave the app's page and cannot open another window. A test fails when a window is made anywhere else. The capture window is one of them (`createCapture`) and is none of the kinds a page can name: it is made hidden and not focusable, nothing shows it, no event of the bridge is sent to it and the bridge answers it on no channel. Whoever asked for it destroys it.
- **The page loads only the app's own files.** The content security policy in `src/renderer/index.html` allows the app's own script, stylesheet and fonts and no connections, and it is what a packaged window gets. The development server's page gets a looser one (`developmentPolicy.ts`), so anything new the interface loads must be allowed in `index.html`, or it works in development and fails in the packaged app. The capture page has a policy of its own in `capture.html`, which allows its script, the worklet that script loads, and nothing else.
- **A window is given no permission it does not need** (`src/main/permissions.ts`). Every request and check is refused but two: the capture window's, while it shows the capture page, for the microphone (never the camera) and for system audio, and the panel's, while it shows the app's own page, for writing to the clipboard. No window on screen may use a device. A request to capture the display is answered with what the Mac plays for the capture window's own top frame, and with nothing for any other frame. A new use of a permission-gated web API needs a line there and a test.
- **Audio has two channels, and the channel is the speaker.** The microphone is the user; system audio is everyone else.
- **The shell runs the capture in a window of its own, and only a meeting starts one** (`src/main/capture`). `CaptureManager` has `start({ source, deviceId })` and `stop()`, a sink it is given for frames and listeners for what it says of itself. A start has the window manager make the capture window, hands the page one end of a `MessageChannelMain` once the page has loaded, and asks it over the other for the capture. A stop destroys the window, which lets go of every device. Each frame the page posts is checked like any input, placed on the manager's clock and passed to the sink. A page counts its samples from the start of its own capture, so the manager adds where its clock had got to: the clock never goes back, across a window that is made again and from one capture to the next, and a frame that would take it back is dropped. The window is made again, and the capture started in it, when its process goes, when its page does not load, and when it has posted nothing for five seconds after its capture began to run. A page that has not started is not timed, since opening a source can wait on the user. The fifth time the window has to be made again, each time less than a minute after the time before, the capture ends instead. The manager counts for each channel the frames, the last sample and the gaps, and how often the window was made again; `capture:state` tells a window where the capture stands and those counts, and no channel starts or stops a capture: the sink is the meeting controller's `hear`, and the controller alone starts and stops one.
- **The shell runs a meeting through the core, and keeps no line of it** (`src/main/meeting`). `MeetingController` takes the supervisor, the capture manager, what to capture, a timer and the logger as its `deps`. `start({ keep })` calls `session.start` with `source: "audio"` on the supervisor's connection, and starts the capture once the core has accepted: each frame goes out with `client.sendAudio`, which encodes it, on that same connection, the one that may feed the session. A start the core refuses answers with the core's code and message key and leaves nothing running. `pause`, `resume`, `finish` and `discard` ask the core likewise, and the core's own rules decide: the controller refuses at once only what needs no core to refuse, a control with no meeting, a second start, and a pause, a resume or a discard while the core is away. Each connection is subscribed to `session.state`, and the capture follows what the core says there: it runs while the session is live and stops when the session is paused, finishing or over, whoever brought that about, a provider that kept failing and another client included. No meeting starts on a connection the core would not send those events on. A capture that ends by itself pauses the meeting. A change of what to listen to, or of the microphone, starts a running capture again. A call the core has not answered within 15 seconds is given up as `unavailable`.
- **A meeting waits for a core that went away.** When the supervisor's connection is no longer the one the session was on, or the core says that it is stopping, the capture runs on and the controller keeps each channel's last five seconds of frames in memory, and nowhere else. Once the core is ready again it starts a session that continues the same meeting (`continues`), sends the kept frames first, in the order they were captured, and then the live ones; a meeting that was paused is paused again. A meeting that was not kept went with its core, so a new one that is not kept is started in its place. While it waits, a finish ends the meeting in the shell, which is how a user stops the capture then, and a pause, a resume and a discard are refused. A core that is given up on, or that will not carry the meeting on, ends the meeting in the shell: the capture stops and the windows are told whether its lines so far are stored. A meeting that was being finished when its core went ends there too.
- **Windows control a meeting on five channels and hear of it from the core.** `meeting:start { keep }`, `meeting:pause`, `meeting:resume`, `meeting:finish` and `meeting:discard` are answered with `{ ok: true }` or `{ ok: false, error: { code, messageKey } }`, behind the sender check like every channel. Where the meeting stands and what is said in it reach a window as the core's `session.state`, `session.transcript` and `session.notice` on `core:event`, and a window that comes to a meeting under way asks the core for its lines (`meetings.get`). What only the shell knows goes out on `meeting:notice` (`src/shared/meeting.ts`), as codes: what the capture says of its sources and of its window, that a capture starts and that it runs, that the core went away in a meeting, and that a meeting ended in the shell. None of these shows or activates a window.
- **A window shows the meeting the core has** (`src/renderer/lib`). `meetingState.ts` is where the meeting stands for a window, as a reducer over what the core says: its answer to `session.get` when the window is made, each `session.state` after that, and `meetings.get` for whether the meeting is kept. Of its own a window adds only when it first saw the meeting, for the toolbar's clock. An event can overtake the answer to a question asked before it, so an answer that comes after an event is dropped. `transcript.ts` is the transcript, as a reducer too: words in progress replace each other for each channel, a finished line takes the place of the words in progress that began before it ended, a line is added once, by its number, in the order it was said, and an echo is left out. A window that comes to a meeting under way merges the lines it asks for with the ones it hears of. `meetingNotices.ts` is what there is to say of the meeting, as a third reducer, over the notices of the core and of the shell, and it picks the one line a window shows, whose words are in `meetingText.ts`. It keeps what was said of the meeting as a whole, of each source and of each channel's stream. The whole comes first, then a stream, then a source, except that why no source could be opened is said in the source's own words. System audio comes before the microphone, unless it is merely silent, as it is whenever nothing plays. A capture that starts clears what the sources said before, a capture that runs takes back that it was being started again, a session that is live again clears what was said of the whole, and once no meeting is in session only how one ended in the shell is kept. The toolbar shows the controls of whatever meeting the core's session is in, whoever started it, and the shell refuses a control of a meeting it did not start. Of the windows only the toolbar starts a meeting, with its Listen. The switch beside it starts one with `keep: false`, with a line that says what that means, and the toolbar marks a meeting the core says is not kept. The switch is the toolbar's own: the shell's listen shortcut, which nothing binds yet, and a run from the source tree that listens at start begin a meeting that is kept, whatever the switch says. A start the core refuses for want of a speech-to-text key is said in words, with a button that opens the settings window: it has no section for keys yet.
- **Quitting finishes a meeting first** (`src/main/quit.ts`). On `before-quit`, before Electron closes any window, the shell asks the controller to finish and waits for that for five seconds at the most, then stops the capture, then stops the core, and lets the quit through once the core has gone. A capture window that Electron closed first would be taken for one that died.
- **The interface's side of the capture is `src/capture`.** No window on screen captures anything, lists a device or asks for one. The capture is a page of its own, `src/renderer/capture.html`, for a window that is never shown, so that no window the user looks at can stop the audio. The page waits to be handed a port, by a message posted into its own window with the port as its transfer (`CAPTURE_PORT_MESSAGE` in `src/shared/capture.ts`, which also has the commands and the statuses). Over the port it takes `start`, with what to listen to and the microphone that was picked, and `stop`, one after the other, and answers each with `started` or `stopped`. It opens the microphone raw, with echo cancellation, noise suppression and automatic gain off, and system audio through the display-media request, as two sources. Each source goes through the worklet (`worklet.ts`), which does nothing on the audio thread but hand every block to the page with the frame of the audio clock the block starts at, then through the resampler (`resampler.ts`: any device rate to 16-bit samples at 16 kHz, with a filter that keeps its state from block to block) and the framer (`framer.ts`), which cuts frames of 320 samples and places each on that one clock. Both channels count from it, so they stay in step, and a source the audio thread heard nothing of for a while comes back at its true time: the gap shows as missing indexes. A track that ended is not such a source: Chromium goes on sending its silence, which is what the dead-microphone watchdog hears. The audio context plays to no device and nothing is connected to its destination, so a change of the default output cannot stall the capture. A frame is the protocol's `AudioFrame`, posted as a copy: Electron's main process reads a message that comes with a transferred buffer as null. A status carries a code and never a device's label: a source opened or failed, was swapped in place, sends only silence or is heard again. The build writes the page to `out/renderer/capture.html`, its script to `out/renderer/assets/`, and the worklet beside the script as a file of its own, which the script finds from its own address; the development server serves the worklet from the source tree.
- **Keys live in the Keychain** through `safeStorage` (`src/main/services/secretBox.ts`).
- **Everything it stores is in one data folder** (`src/main/paths.ts`): `~/Library/Application Support/Kuroko` for the installed app, `Kuroko-dev` beside it for a run from the source tree, or wherever `KUROKO_HOME` points. The log is `logs/shell.log`; settings and Chromium's own files are under `shell/`. The shell stores nothing of a meeting. The core keeps its own files in the same folder: its log is `logs/core.log`, its database is under `db/` with copies under `backups/`, and `run/` holds its socket and its lock. The settings the core owns are rows of that database, apart from the shell's own in `shell/`, and so are the meetings the core holds. Folders are created `0700` and files `0600`.
- **An installed app takes one thing from outside: `KUROKO_HOME`.** The log level, listening at start and the development server's address are read only in a run from the source tree (`src/main/environment.ts`). No fuse covers what the Node and Chromium inside Electron read for themselves, so an installed app that finds any `NODE_*` variable or any command-line argument starts again without them, before it opens its data folder: a proxy for its requests, more trusted certificates and Chromium's remote debugger all come in that way. It also removes the model client's `OPENAI_*` variables. Only the entry touches `process.env`, and it hands it on whole.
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
- `pnpm e2e` builds the desktop app and starts it under Playwright (`apps/desktop/e2e`), on a temporary data folder. The app's windows appear on screen while it runs, and the screen has to be unlocked: behind a locked screen no window takes the focus, which the settings test checks its window does. The capture tests give the app Chromium's stand-in microphone, fed a tone from a file the test writes, and never this Mac's own. They start a meeting as a window does, and for the core to accept it they hand the app's core, as a client of their own, a made-up key and the address of a scripted speech-to-text provider they run on this Mac (`e2e/support/sttServer.ts`): no test reaches a real provider. That provider plays Deepgram's part and says what a test has it say; a unit test fails when anything under `src/` names a file of `e2e/` or `tests/`. macOS starts no audio input behind a locked screen or under a closed lid, and Chromium's audio service waits for the Mac's input even then, so the test of the capture's frames is skipped there. The meeting tests (`e2e/meeting.spec.ts`) check what the toolbar, the transcript tab and the Meetings section show against what the core holds. One meeting is run by a client of the test's own that says the words itself, as a replay does, so its lines need no audio. Another is started with Listen, kept and not kept, and what its provider says is checked only where audio flows.
- `pnpm build:local` builds the desktop app, packages it, signs it with the first Apple Development certificate in the keychain, and replaces `/Applications/Kuroko.app` with it. It refuses to run while Kuroko is running.
- `pnpm kuroko <command>` runs the command line. Every command but `serve` uses the core that is running on the data folder, or starts one for the length of the call; a core that is just starting or stopping there is waited for, and the command then asks its whole question again. SIGINT or SIGTERM ends a command with status 130 or 143, once the core it had started has stopped: left to itself the signal would end that core with the process, and leave in the data folder what a core erases and closes as it stops. `--home <dir>` names the data folder; without it the command line uses the development folder, never the installed app's.
  - `status [--json]` prints the core's health, the depth of its job queue, which speech-to-text provider a session would use, where the session stands, and its sources.
  - `serve [--dev]` runs the core in the foreground; `--dev` also serves the development methods.
  - `seed <folder>` loads a workspace folder such as `fixtures/workspaces/small` as a source, through `dev.seed`. It says how many events dated after now it left for a later seed, and exits with 1 when the folder holds lines that are not events.
  - `search "<query>" [--limit <n>] [--source <name>] [--json]` searches what the sources hold.
  - `sources [--json]` lists the connected sources and what each holds.
  - `rebuild index` derives the search index again from the event log, in place, through `index.rebuild`. It exits with 1 when a unit could not be derived.
  - `settings [--json]` prints every setting the core keeps. `settings set <key> <value>` changes one through `settings.set` and prints them all; the value is JSON, and text that is not JSON is taken as a string.
  - `secrets [--json]` prints which keys the core holds, and never a key. The command line has no way to type a key: without the app, a core takes its keys from the environment of the process that starts it.
  - `replay <file> [--fast] [--keep]` plays a recorded session, such as `fixtures/sessions/cutover-check-in.jsonl`, through a session that takes transcript events, and prints each line as the core stores it, then the meeting's id and how many lines it held. The file is JSON lines, each `{ atMs, kind, channel, text, startMs, endMs }`. Each event is sent when the command's clock reaches its `atMs`, or all at once with `--fast`; without `--keep` the meeting is erased at the end. A replay is not asked again: when its core goes away once its session has started, it exits with 1 and says how far it came and what became of the meeting, since played again its first lines would be stored twice. A replay at once leaves the echo filter's wait no time to pass, so the microphone's lines are all stored when the session finishes, after the system's, under the numbers of the order they were said in.
  - `meetings [--json]` lists the meetings the core keeps, newest first. `meetings show <id>` prints one meeting's lines in the order they were spoken, and `meetings delete <id>` erases one.
- `pnpm eval fixtures` writes the sample workspace from its generator; `--check` changes nothing and fails if the files differ.

## Testing

- **No test reaches the network.** The HTTP and WebSocket seams refuse.
- **No test reads the clock or sleeps.** Tests advance a fake clock.
- **No test touches a real data folder.** Each test gets its own temporary folder and passes in any order. A test arranges the stop of what it starts before the start is over (`ownTestCore`, or `stoppedAfterTest` around a start of its own), so a test whose time runs out while a core starts leaves neither the core nor its folder behind.
- **Tests replace seams and mock nothing else.** The doubles come from `@kuroko/core/testing`. What a test needs of a double and the double lacks is added to it there, with tests of its own: a second double of the same seam, kept beside the tests that use it, drifts from what the real thing does. A whole test core is handed a `ScriptedStt` in place of the speech-to-text providers (`startTestCore({ stt })`), and still needs a key set to use it. A stream of a `ScriptedStt` hears its script in step with the audio it is sent, and says at once what a test has it say: of the audio it was sent and none beyond it, and nothing once it is over. Like a real stream it never calls its listener from inside a call the code under test makes to it.
- **A limit is tested as the number it is.** A test that only moves the clock by the constant the code exports passes whatever that constant says: the test of a wait of 2,500 ms advances 2,499 ms, and then 1.
- **No test loads Electron.** In the app's tests `electron` resolves to an empty stand-in (`apps/desktop/tests/electronStub.ts`), because the real package fetches Electron's binary when it is first loaded. A test that needs something from Electron supplies it with `vi.mock("electron", …)`.
- **A bug fix starts with a test that fails,** and that test stays.
- What a change must include:

| Change | Must include |
|---|---|
| A new source | Recorded responses, with every version they hold listed by hand for the suite to check the log against; the shared connector suite (`connectorSuite`) passes; its hosts added to the allow-list test |
| A new protocol method | Its schema; a contract test; `window: true` in the method table if windows may call it |
| A change on the live path | The `[timing]` numbers before and after, from a replay |
| A new speech-to-text provider | Its addresses, messages and close codes as its own documentation gives them, with the date they were read; tests of its client on scripted sockets; its hosts in the test of the provider table |
| A schema change | A numbered migration; a test that migrates a copy of the previous schema with data |

The first source that reads over HTTP also records a rate-limit response, and adds to the shared connector suite the check that only that source pauses and that its sync resumes.

To add a protocol method. Once the method is in the table, the compiler asks for its sample, its handler and its contract call.

1. Add it to `METHODS` in `packages/protocol/src/methods.ts`: strict schemas for its parameters and its result, whether a window may call it (`window`), and whether it is for development only (`dev`).
2. Add a valid call to `SAMPLES` in `packages/protocol/test/methods.test.ts`, tests of what its schemas must refuse, and its name to the lists that test pins. A method a window may call is one more name in the window list there.
3. Add its handler under `packages/core/src/server/`, in the file of its family (`secrets.ts`, `settings.ts`, `search.ts`, `sources.ts`, `index.ts`, `session.ts`, `meetings.ts`, `dev.ts`), and spread a new family into `createHandlers`. A handler checks what it is asked and shapes the answer; the work is done by the folders it calls.
4. Add a valid call to `VALID_PARAMS` in `packages/core/test/server/contract.test.ts`. The contract test then calls the method over a real socket, with that call and with parameters of every wrong shape.
5. Test what the handler does over a socket, as `packages/core/test/server/search.test.ts` does, and through a whole core in `packages/core/test/component/` when it changes what the core stores.

To add a speech-to-text provider. A stream transcribes one channel, and the session opens one for each.

1. Add its name to `STT_PROVIDER_NAMES` in `packages/core/src/live/stt/types.ts` and to `STT_PROVIDER_NAME_SCHEMA` in `packages/protocol/src/settings.ts`, and give it an address of its own in the `stt.endpoints` setting there. The compiler holds the two lists of names to each other, through `server/stt.ts` and the result of `health`.
2. Add the name of its key to the protocol's `SECRET_NAMES`, the variable the key is read from to `SECRET_VARIABLES` in `platform/secrets.ts`, and the pair to `SECRET_OF` in `server/stt.ts`.
3. Write its client in `packages/core/src/live/stt/<name>.ts` as a `Dialect` for `openStream` (`stream.ts`), which runs what every provider's stream shares: connecting, the audio that waits for the connection, telling the listener what of it could not wait, messages of the size the provider asks for, finishing, and telling the listener exactly once that the stream closed. The dialect says where the provider is, how the key travels, what its messages mean, how key terms are replaced and what a close says went wrong. Its schema has to take a message the provider sends whether or not anyone speaks: a stream that has had no message its schema takes, once it was sent five seconds of audio, has failed. Turn on whatever keeps the provider from retaining audio, and whatever has it end a stream it is sent nothing for, with a keep-alive for while no audio flows: a Mac that sleeps ends no stream, and a provider bills one until it ends. Ask for no formatting that holds a finished line back. Times reach the listener in milliseconds from the start of the stream.
4. Add it to `STT_PROVIDERS` in `live/stt/index.ts` with the hosts its streams reach. Nothing else puts a host on the allow-list for it.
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
