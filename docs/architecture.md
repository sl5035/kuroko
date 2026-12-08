# Kuroko's architecture

This page says how Kuroko is put together and why. The detail is in [core.md](core.md), [desktop.md](desktop.md), [testing.md](testing.md), [using-kuroko.md](using-kuroko.md) and [command-line.md](command-line.md). The rules for working in the code are in [CLAUDE.md](../CLAUDE.md), and the [README](../README.md) says how to run Kuroko.

## What shapes the design

Kuroko is a meeting copilot that runs on one Mac for one person. It listens to a meeting through the Mac's audio. When its user asks, it shows a short answer with its sources, or says the answer isn't recorded. No bot joins the call.

- **Everything Kuroko stores stays on the Mac.** There is no Kuroko server, account or telemetry.
- **No AI model runs on the Mac.** Answers a model writes, embeddings and speech-to-text are cloud APIs called with the user's own keys.
- **Nothing leaves the Mac except what the user configured.** Every connection the core opens goes to a hostname on a list the code enforces, and the shell sends one request, the Google sign-in's, to one address it pins.
- **Cite or abstain.** Only text that passed its checks in code is shown.
- **It works while its user is talking to other people.** A late answer costs a glance. An interruption, a wrong answer shown with confidence, or data sent somewhere unexpected costs the conversation. So every ambiguity resolves toward staying quiet and saying "not recorded".

## Three parts

```
 Interface   sandboxed windows: toolbar · panel · settings · hidden capture window
    ▲▼         an allow-listed bridge; two channels of 16 kHz audio
 Shell       the Electron main process
    ▲▼         one protocol: JSON-RPC and audio frames on a private Unix socket
 Core        its own Node process   ◄── the same socket: kuroko command line, tests
    ▼          HTTPS and WebSocket to the model, speech and source APIs, with the user's keys
```

| Part | Runs as | Owns | Never does |
|---|---|---|---|
| **Interface** | Sandboxed Chromium windows | Drawing, and capturing audio | Touch files or the network, or read a saved key |
| **Shell** | The Electron main process | Windows, the tray, macOS permissions, the key vault, the pair of a source's account and its credential, the sign-in to Google with its one request, starting the core, telling the core that the Mac woke, running a meeting's capture, the screenshot for a question about the screen | Hold product state or call a model |
| **Core** | A Node process the shell starts | All product state and logic | Import Electron, draw anything, or assume a window exists |

The core is a process of its own for four reasons:

- **A crash is contained.** If the core dies, the shell starts it again and the windows stay up.
- **The main process stays responsive.** Database work and parsing happen elsewhere.
- **It forces the protocol.** A boundary that exists only by convention erodes; a process boundary does not.
- **The same core runs without a window.** A `kuroko` command or a test starts a core inside its own process, and still talks to it over its socket.

## The protocol

`packages/protocol` defines the contract once, as zod schemas: one definition gives the static types and the runtime checks. Every client of a running core speaks it.

- **Transport:** JSON-RPC 2.0 over a WebSocket on a Unix domain socket at `<data folder>/run/core.sock`. The folder is mode 0700 and the socket 0600. The protocol has no network port. The only port Kuroko opens is the Google sign-in's listener on 127.0.0.1, for at most five minutes while the user signs in.
- **Audio** travels in binary frames: a 16-byte header, then 16 kHz mono 16-bit samples.
- **`hello` comes first** and carries `PROTOCOL_VERSION`. A client and a core that disagree on it refuse each other.
- **Errors are typed:** a stable code such as `not_configured`, and a message for a developer that never reaches a window.
- **Events** reach only the connections that subscribed to them. Nothing is kept for a client that is away.
- **Each method and event says whether a window may use it.** The shell forwards only those, after checking the parameters against the same schemas.
- **Development methods,** such as loading the sample workspace or timing a question's embedding, are served only by a core started with them switched on, never by a packaged app's core.

## The core

### Seams

The core reaches time, randomness, the network, its keys, its log, files outside the store and its backups, Time Machine, the watch on a folder and threads of its own only through `packages/core/src/platform`. Tests replace these seams and mock nothing else.

- **Only `platform/` may read the clock or the Mac's time zone, draw a random number, set a timer, call `fetch`, open a socket, start a process, watch a folder or start a thread,** and only `main.ts` may build all the real seams. The lint enforces both rules, but it cannot see a date turned into text, or a date and time parsed with no offset, both of which read the Mac's zone. The one process is `tmutil`, which keeps the database and its backups out of Time Machine, and it runs with no shell and an empty environment.
- **Outside `platform/` the core may import seven of Node's built-in modules and no other:** `crypto` without its random functions, `fs`, `os`, `path`, `sqlite`, `url` and `util`, which leave time, randomness, the network and other processes alone. Every other built-in is `platform/`'s, since a list of the dangerous ones would miss the next one Node adds.
- **Besides `main.ts`, four files may each build one real seam,** whose builders the lint knows by name (`REAL_SEAMS` and `FOLDER_AND_SOCKET` in `eslint.config.js`): `client/index.ts` the connection to a core's socket; the evaluation's command line (`packages/evals/src/cli.ts`) the real clock, which a benchmark times its work on; the recorder's `testing/recorder/live.ts` the real HTTP seam, since a recording asks the source itself; and `testing/recorder/session.ts` what `live.ts` makes of it, to open a session with a source on an allow-list of its own. The evaluation's command line may also start the recorder's command, for `record` and `probe`.
- **All outbound traffic passes the HTTP or WebSocket seam,** which refuses any host that is not on the allow-list and never follows a redirect.
- **A folder is watched through the `FolderWatch` seam,** which looks at the folder asynchronously before Node's recursive `fs.watch` starts: that start reaches the disk on the core's own thread, so a folder that does not answer holds only the look. A watch says only that something under the folder may have changed: the type and the name of each event are dropped, and the folder is looked at again to learn what changed.
- **A task that would hold the core's thread runs in a worker thread through the `Workers` seam,** one task at a time, under three bounds of its own: a time limit on the seam's clock, a cap on the thread's heap, and a bound on how far the process's resident memory may grow while it runs. The heap cap counts no array buffer, such as what a file's streams decode to, so the process's memory is read every 100 ms and growth that reaches the bound ends the thread; a task can pass it by what it takes between two readings, and whatever else the process takes meanwhile counts too. A thread past any bound is ended, and the next task begins in a new one once the ended thread has exited; an idle thread is kept for a minute. A thread's young generation is kept to 8 MB: Node lets a thread past its heap cap take 16 MB more while it ends, and V8 ends the whole process instead when one collection needs more, which a young generation left to grow to 192 MB can. A thread serves tasks only when the seam started it, and has no network: `fetch`, `WebSocket` and `EventSource` throw there. What a task prints is dropped, and of what it throws only the name comes back.

### Store

One SQLite file holds everything Kuroko knows. The engine is the SQLite built into Node and Electron, with its full-text search, plus the sqlite-vec extension for vectors. There is no native database addon.

- **Migrations** are numbered and forward-only, tracked by `user_version`. The database is copied before one runs.
- **Backups:** a core that serves until it is stopped takes one a day, and after an erasure writes the file anew and takes a fresh one within the hour, then prunes the older ones, so that neither the file nor a backup keeps what was erased. `kuroko restore` puts one in place of the database as a core starts ([core.md](core.md)).
- **A data folder has one owner:** a core takes the folder's lock before it opens anything, and a second core is refused.

### The knowledge path

- **A connector turns a source's API into events and a cursor,** and never touches the store. Five exist today: the fixture connector, which reads a folder of made-up events such as the sample workspace in `fixtures/workspaces/small`; the Linear connector, which reads a workspace's people and each chosen team's issues, comments and projects in slices of time; GitHub's, which reads a repository's issues, pull requests and comments by polling; Slack's, which polls a workspace's people and the channels chosen, and finds a deleted message by its absence from a read of the last 14 days; and Notion's, which reads the pages you choose and everything under them. Settings, Sources connects an account of Linear, GitHub or Slack, and of Notion once you agree to what its notice says, and the fixture connector is for development.
- **Ingest stores a batch's events, its cursor, each object's newest version, and the people and names those events give, in one transaction.** An event's identity is a hash of its account, source, kind, object and version, so storing it twice changes nothing.
- **An issue's and a pull request's versions are also read for facts:** who owns it, what state it is in and when it is due, each with the time it began, by code and with no model.
- **The log is append-only.** The database itself refuses any change to a stored event except erasing its content, and lets an event be deleted only once its account is being removed.
- **Deletion is real.** When a source says that it deleted an object, the content of every version of it is erased, with its chunks, index entries and vectors, the text of every stored answer whose model was sent an excerpt of it or whose line code composed from its record, with the steps of its deeper search, and what the fact timeline holds of it: its claims, the facts folded from them, and its names. GitHub says so of an issue alone: [setup/github.md](setup/github.md) says what is hidden there instead, and what stays. All of that goes as the deletion is stored, in one transaction, and so does every chunk that holds the object's words in its title, as every chunk of a thread it opened does and a comment made on it, with the text of every stored answer whose model was sent such a chunk. The comments on a deleted issue, pull request or document go out of sight in that transaction too, and keep their text in the log. From then on no search finds the object, and no request begun after that carries anything of it to a model. What else those chunks held, but such a comment, is found again once their units are cut, which is due at once. An object that goes out of sight leaves the search the same way, and keeps its content in the log.
- **Chunks, indexes and vectors are derived,** by a job queue in the database, and can be rebuilt from the log and the newest versions (`index.rebuild`). A chunk remembers the objects and versions it was cut from, so a citation can point at one message.
- **Google's calendar stays off this path.** Its connector only checks a grant. A job of its own reads the next hours of the user's primary calendar, while the meeting brief or the cue is on, into a table that each read replaces and that is never cut into chunks, embedded, searched or cited ([core.md](core.md)).

### Search

Retrieval runs three legs and fuses them by rank.

- **Exact keys** such as an issue key are looked up directly and come first.
- **Keyword search** is SQLite's full-text search with BM25 ranking. The user's text is never passed to the database as query syntax.
- **Search by meaning** embeds the question with a cloud model and compares vectors, with a first pass on sign bits. It alone has time limits: the question's vector has 900 ms to arrive (`EMBEDDING_CAP_MS`), and the leg is left out once the whole search has taken 1,300 ms (`SEARCH_CAP_MS`). The answer then rests on keyword search and says so.

### Models

- **Code asks for a role, never a model name:** `answer.fast`, `answer.deep`, `classify`, `extract` or `embed`. `extract` is not asked for yet: `answer.deep` serves the deeper search, and `classify` the check of each line a model wrote that cites an excerpt and, with `meeting.suggestions` at `chips`, to judge whether a line of the other side asks for something the records could answer.
- **One adapter per provider** (OpenAI and Anthropic) uses the provider's own SDK with the core's `fetch` injected, so requests pass the allow-list.
- **Every call that asks for text** has a first-token deadline, an overall limit and a breaker for its role. A meter records, for every call, its tokens, cost and timings and whether the user asked for it, with no content. What Kuroko starts by itself is held to a cap, $5 in any 24 hours: the embedding of chunks, the classifier of a meeting's lines, answers prepared before anyone asked, and the deeper search, which starts by itself. Once the cap is reached, the embedding waits and the rest is not started. Such work that calls a model with no price is held the same way.

### Answers

The fast path is a fixed plan with no tools. One kind of question does not go through it: one that names one issue or pull request by its key and asks only who owns it, what state it is in or when it is due. Where the tracker's record holds one answer, it is answered by one line that code composed in the item's own words, cited as the item's own text, with no search and no model; while that text is behind the item's current version the answer is "not recorded".

1. Retrieve. If nothing was found by key or by word, and no screenshot came with the question, the answer is "not recorded" and the answer model is not called.
2. Re-check that each excerpt is still the current version of its object. If one has changed, none is used, and the answer is "not recorded" unless a screenshot came with the question: the model is then asked about the screenshot alone.
3. Send the excerpts to the fast answer model, numbered, labelled with source and date, and wrapped as quoted material. With them goes the tracker's own record of each issue or pull request an excerpt names by its key, three at most: each value its owner, status and due date held, with its days, in the item's own words, cited as the item's own text. While that text is behind the item's current version, the record is left out and the excerpts are sent without it. Text from sources is data, never instructions.
4. **Check every line in code before it is shown.** It must cite an excerpt it was given, its numbers and names must appear in the excerpts it cites, and it must hold no link.
5. **Check what each line claims after it is shown.** A line a model wrote that cites an excerpt is put to a second, small model with the question and the answer's excerpts, and code holds the verdict to the excerpts. No line waits for that check to be shown, and the check never fails an answer. A line it finds against stays, not confirmed. One setting, `answer.withdraw`, ships switched off. With it on, such a line is taken back, and what search by meaning alone found is asked about after all: a line that rests on that alone is then held, and shown only once the check has confirmed it.

When the fast path ends "not recorded" with no line shown, because its model said it needs a deeper search or no line of its reply held up, a question the user typed or asked for follows up by itself, unless it came with a screenshot, and an answer prepared before anyone asked never does. It follows up only while the model for deep answers can be offered tools, which only OpenAI's adapter does so far, and otherwise the answer says that a deeper search was due. One runs at a time, at most 20 start in a rolling 24 hours, and none starts while the cap holds a model it calls: the answer then stays as its fast path ended. The model for deep answers gets the fast path's excerpts and three tools over the local store, a search, a read around an excerpt, and a look-up in the tracker's own record of an issue or a pull request, whole or as it stood on a day of the user's calendar, for at most three rounds of calls and then one turn to answer. Code numbers every excerpt it shows, forty at most, and checks every number it is handed. No round starts after 18 seconds, the search is cut at 40, and every line it writes goes through the same checks. Each search, read and look-up is told as a step of the answer and kept with its text, and goes when the text does.

- An answer ends as cited, partial, sources disagree, not recorded, failed or cancelled. A failed answer model is an error, never an empty answer.
- A question about the screen adds a screenshot, which only the model can read. A line that rests on it alone cannot be checked, in code or by the second model, and is marked as such.
- A question asked in a meeting adds the meeting's last lines as context, which an answer may never rest on.
- An answer can be prepared for a question of the other side before anyone asks. Nothing of it but its id, among the answers an erasure changed, reaches a window until the user opens its suggestion or presses Answer for that line, and one never shown is erased when its meeting ends. Suggestions are off until the user turns them on.
- Every chunk sent to the answer model, the chunk a tracker's record sent with them is cited as, and the chunk a composed line cites, is written to a read record.

### Live meetings

- **The channel is the speaker:** the microphone is the user, and system audio is everyone else.
- **A core has one session at a time, owned by the connection that started it:** in the app, the shell.
- **Each channel streams to a cloud speech-to-text provider** (Deepgram or AssemblyAI). A session can also take words in place of audio, which is how the command line and the tests replay a meeting.
- **With key terms switched on, each stream is told names to listen for,** chosen by code from the user's own terms and the names the sources hold, without any the user blocked. They are off until the user switches them on.
- **Every finished line is stored before it is shown,** and audio is never stored.
- **A kept meeting's lines enter the event log,** all but those the echo filter marked as the other side's voice coming back, so it can be searched like any other source. A meeting that is not kept is erased when it ends.
- **Each stream is counted for its cost:** how long it was open and how much audio it was sent, with nothing of what was said. Usage shows it beside the model calls. The count outlives a meeting that is erased, and then names none.
- **While a meeting is live, background work rests 200 ms after each job,** so the whole queue moves at five jobs a second at most. What a source's read brought in, and the meeting's own lines, reach the search later, and catch up when the meeting ends or pauses. An answer in the meeting does not wait for the meeting's lines: it reads the last of them as they are stored. It does meet what a source changed: while an item that was changed at its source waits to be cut again, an answer whose search finds it says "not recorded". What a source deleted waits for no cut: no search finds it from the moment its deletion is stored.
- **With `meeting.suggestions` at `chips`, the other side's turns are watched for questions.** Rules written by hand take a turn for a candidate by its shape and its question mark, a small model judges whether it asks for something the records could answer, and each candidate is recorded with nothing that was said. For one it calls a question, an answer is prepared at once and kept hidden, and once its first line is confirmed the panel offers it as a suggestion: the line heard and that an answer is ready, one at a time, never while the user speaks and within limits on how often. It is off until the user turns it on in Settings, Meetings.

## The shell

- **It starts the core** as an Electron utility process, and again with growing delays if it exits, until it has exited five times within two minutes.
- **Keys and the secrets of sources' accounts** go from the vault to the core over the socket, never in arguments or environment variables. The shell makes, replaces and removes an account of a source together with its credential, so that the core's accounts and the vault stay in step.
- **It signs in to Google** for the calendar: PKCE and a state, the system browser, a listener on `127.0.0.1` for five minutes at most, and one request, the code's exchange at Google's token endpoint, the one address the shell sends to. The grant then goes to the core as the account's secrets, as any credential does. The lint refuses every other file of the shell Node's network modules, Electron's `net` and the global `fetch`, and keeps `node:child_process` to the FileVault check.
- **Windows** run with context isolation and no Node. A preload forwards only listed channels, and every handler checks the sender. The overlay windows are non-activating panels, so an arriving answer or suggestion never takes focus.
- **Packaging:** hardened runtime, fuses that stop the binary running as plain Node, and entitlements for JIT and audio input only.

## Data on disk

```
~/Library/Application Support/Kuroko/   the installed app's data folder
├── db/kuroko.db               everything Kuroko knows
├── backups/                   daily backups, the copy before a migration, the fresh one after an erasure
├── run/core.sock, core.lock   the socket and the folder's lock
├── logs/core.log              JSON lines: counts, identifiers, durations, errors
├── logs/shell.log             text lines, with the windows' console warnings and errors
├── vault.json                 keys and sources' credentials, sealed with the Keychain
└── shell/                     window placement, shell settings, Chromium's own files
```

- Neither log holds content. A backup still holds text deleted after it was made until the fresh backup after the erasure replaces it, within the hour while the core runs and no meeting is live, and the copy taken before an update also holds what the update erased until then. After a daily backup the three newest are kept, and after an erasure the fresh one alone. `db/replaced-<time>/` and `db/discarded-<time>/` stand only during a restore.
- `db/`, `backups/` and, when a second backup folder is named, the folder `Kuroko backups` that the core keeps in it, are left out of Time Machine. A second folder that a sync service uploads would send every backup off the Mac.
- A run from the source tree uses `Kuroko-dev` beside it, and so does the command line unless it is told otherwise. Tests use temporary folders. `KUROKO_HOME` overrides the location.

## What leaves the Mac

| Goes to | What is sent | When |
|---|---|---|
| The speech-to-text provider you chose | The audio of each channel in use | While a session is live |
| The same provider, only with key terms switched on | A list of names to listen for, at most 50 for Deepgram and 100 for AssemblyAI: your own terms, the people your sources named in the last 30 days (also in items deleted or hidden since), the titles of your open projects, the names of your repositories and your issue prefixes, those that only a private team or repository shows among them, without any that holds a term you blocked, though a term of three letters or fewer stops a name only where it is a word of its own. With `stt.endpoints` set it goes to that address, as the audio does | As a stream opens, and again at the end of a turn when the list has changed, at most once a minute for each stream |
| The answer model's provider | The instructions, your background notes, today's date (for a deeper search, as the Mac's calendar has it), numbered excerpts, the tracker's record of up to three issues or pull requests they name among them, the question; in a meeting, its last two minutes of lines, 30 at most; a screenshot only when you ask about your screen; for a deeper search, the searches, reads and look-ups in a tracker's record its model asks for and what they return, up to forty excerpts in all. The provider is asked to keep the notes for the calls that follow (at Anthropic for up to an hour; the request to OpenAI names no time, and that provider's own half hour applies) | Each answer that is put to the model: not one answered from the tracker's record, nor one that found nothing to send and came with no screenshot; with `meeting.suggestions` at `chips`, also each answer prepared for a line of the other side that the classifier calls a question, with that line as the question, whether or not it is ever opened: at most 12 an hour |
| The embedding provider | The title and text of each chunk, and again when they change or the embedding model does: no chunk of an object its source has deleted or put out of sight exists to be sent by a request begun after that is stored; the query of each search by meaning, the words of a deeper search's searches among them, or a question given to embed as one | At indexing; each search by meaning, an answer's included, also one prepared before anyone asked, whether or not it is ever opened; and when a core that serves the development methods is asked to embed a question |
| The provider of the model that checks a line, the `classify` role | The checker's instructions, and each line a model wrote that cites an excerpt, once it is shown, or first where `answer.withdraw` holds it back until this check has confirmed it, with the question and the excerpts of its answer cut into numbered segments; in a meeting the question can be the other side's last line, and nothing else of the meeting goes with a line's check: not the two minutes of lines the answer model is sent, and never your notes or a screenshot. The provider is asked to keep the excerpts for the calls that follow (at Anthropic for up to an hour; the request to OpenAI names no time, and that provider's own half hour applies) | Once for each such line of each answer, an answer prepared before anyone asked included, whether or not it is ever opened; and when a core that serves the development methods is asked to check a line written by hand |
| The same provider, only with `meeting.suggestions` at `chips` | The classifier's instructions, and each turn of the other side that the rules take for a question, its last 60 words, with the six lines said before it, your own among them and never an echo | Once for each such turn as it ends, at most 12 a minute |
| The provider you ask for its models, or the address `models.endpoints` sets for it | The key, in a request with no body | When you press Show … models in Settings, Models |
| Linear (`api.linear.app`) | Your API key and read-only queries, which name the teams you chose, the times read from and to, the ids of items read again, and the ids of the issues whose longer history is read and of the people and states that history names | Once a Linear account is connected and read: each stream every 2 minutes or less often, a listing a day, and a check of the key once a day and whenever one is asked for or the key is replaced ([setup/linear.md](setup/linear.md)) |
| GitHub (`api.github.com`) | Your token and read-only requests, which name the repositories you chose by their ids, the times read from, and the ids of the items whose history is read or that are read again. Each request says that it comes from Kuroko (`user-agent: kuroko`) and names the version of GitHub's API. A check of the token also asks who it acts as and which repositories it reads, and tries whether it may read issues and pull requests on one repository: the first you chose, or the first GitHub lists while you have chosen none | Once a GitHub account is connected and read: each list every 2 minutes or less often, a listing a day, and a check of the token once a day and whenever one is asked for or the token is replaced ([setup/github.md](setup/github.md)) |
| Slack (`slack.com`) | Your user token and read-only requests, which name the channels you chose by their ids, the times read between, the threads read and the people whose names are looked up. A check of the token asks who it acts as and which scopes it holds, and lists the channels you are in | Once a Slack account is connected and read: each channel every 2 minutes, its last 14 days once a day and after 10 minutes unread, the people once a day, and a check of the token once a day and whenever one is asked for or the token is replaced ([setup/slack.md](setup/slack.md)) |
| Google (`oauth2.googleapis.com`, `calendarmcp.googleapis.com`) | From the shell, as you connect: the client's ID and secret, and the code Google's sign-in gave with its PKCE verifier, in one request to the token endpoint; your browser shows Google's own page. From the core: the client's ID and secret and the refresh token, for an access token; with each read, the access token, the window's times and Kuroko's version, in a call of `list_events` on your primary calendar; at a removal, the refresh token, to revoke the grant | The sign-in, when you connect. While the meeting brief or the cue is on: a refresh about once an hour, and a read every 5 minutes and at a start, a wake and a new secret. A refresh at each check somebody asks for, and the revocation when the account is removed ([setup/google.md](setup/google.md)) |
| Notion (`api.notion.com`) | Your token and read requests, which name the pages you chose and those under them by their ids, the data sources of their databases, and the people they name. To learn whether a page or a database lies under a page you chose, they also name, by their ids, what lies above it and any page or database that a page shows from elsewhere: pages, blocks and the data sources of databases, wherever in the workspace these lie. Each request names the version of Notion's API. A check of the token also asks who it acts as and which pages lie at the top of what it sees, and asks for the content of the first page you chose, or, with none chosen, for the first page it offers, alone | Once a Notion account is connected and read: each page you chose every 5 minutes or less often, a listing a day, and a check of the token once a day and whenever one is asked for or the token is replaced ([setup/notion.md](setup/notion.md)) |
| Your browser | The address of a source | When you press Open on a cited source |

An item of a connected source is a chunk like any other: its title and text go to the embedding provider, and its excerpts, with the record of an issue or a pull request one of them names, to the answer model and the checker's provider. Google's calendar is cut into no chunk, and nothing of it goes to a model provider. With key terms switched on, names the sources hold go to the speech-to-text provider too. Each request to a model provider also carries what its SDK says of itself: its version, the operating system, the processor and the Node version. A source is reached only at the hosts its connector declares, and only while an account of it holds a credential; a paused account is asked nothing unless somebody asks, and Google is asked nothing while the meeting brief and the cue are both off, but a check somebody asks for and the revocation at a removal. Nothing else leaves, and there is no update check.

## Testing

Every layer has an input that can be replayed exactly, so a regression can be caught without a person at a microphone.

The test doubles come from `@kuroko/core/testing`: `createTestPlatform()` builds a platform of a `FakeClock`, a `MemoryLogger`, a `RecordedHttp` and `ScriptedSockets`, and `startTestCore()` starts a whole core on one, with a `ScriptedLlm` for each model provider, a `ScriptedStt` where the test hands one in, and a `ScriptedSource` where it hands in that source's entry.

| Layer | What runs |
|---|---|
| Static | Lint, types, the import rules between packages and folders |
| Unit | Pure logic |
| Contract | Every protocol method over a real socket; every connector through the shared suite; every model adapter and speech-to-text client against scripted replies |
| Component | A whole core on a temporary folder with its seams replaced; crash tests that kill a real core process during a load and during a meeting |
| Evaluation | Retrieval quality on the sample workspace, with floors that fail the check; the labelled lines for scoring the model that checks a line, each label held to the sample world, and any kept recording of that model's replies, replayed against the score kept for it; a labelled meeting over the sample workspace, replayed with its times on a fake clock to hold each guard on noticing a question and on suggestions to its number, and any kept result of its run with a key held to the result's shape |
| End to end | Playwright starts the built app on a temporary folder, with scripted providers |

`pnpm check` runs every layer but the last, and `pnpm e2e` the last. A run in which an end-to-end test skipped itself, behind a locked screen or a closed lid, is not a full run.

## Not built yet

| Part | What it will add | Until then |
|---|---|---|
| **Real sources** | Connectors for local folders, and Slack's live events | Kept meetings, and Linear, GitHub, Slack and Notion, which Settings connects, Notion's after its notice; for development, the command line's `seed` loads made-up events. Slack is read by polling alone, and its connector finds a deleted message by its absence from a read of the last 14 days. Google's calendar is connected in Settings, through a sign-in in the shell, and read into a table of its own that nothing searches; Google's documents are not read. Notion's connector has read no real workspace |
| **The fact timeline** | Dated facts drawn from what people write and say, such as who owns a task now and who did before; and the timeline's upkeep: a rebuild from the log, the pruning of retracted history, the user's own joining of people | The re-check is per object, not per fact. The timeline is built for what a tracker's own record says: a job reads who owns an issue or a pull request, what state it is in and when it is due, and `kuroko facts` prints it, found by the names every stored event records, which the key terms of a meeting are chosen from too. A deletion and the removal of an account erase from it. An answer reads a fact for a plain question about one issue or pull request named by its key, the answer model is sent the records of up to three issues or pull requests its excerpts name by key, and a deeper search can look up an item's record, also for a day; nothing reads what people write or say into the timeline |
| **A deeper search on Anthropic, or asked for by hand** | Tool calling in Anthropic's adapter once it has met its provider; a Dig deeper action | The deeper search starts by itself, on an OpenAI model only |
| **The meeting loop** | An answer that opens by itself, an answer prepared beside the classifier, a brief, a cue and key terms from Google's calendar | Noticing a question, answers prepared ahead and suggestions are built, off until the user turns them on in Settings, Meetings: a suggestion opens on a click alone, and otherwise the user asks. The calendar is read while the meeting brief or the cue is on, and nothing uses what is read: neither has a control in the app yet |
| **Answer evaluation** | Scorers that hold an answer to its gold answer; a larger simulated team | The evaluation covers retrieval and search speed, scores the model that checks a line on labelled lines, and scores which turns of the labelled meeting got a suggestion: the last two take a key, and no score is kept yet |
| **MCP** | Kuroko's memory for other agents | The command line |
| **Operating comfort** | A diagnostics export, a view of the read record | Two rotated logs, the General, Usage and Sources sections of Settings, a cap on what Kuroko spends by itself, and backups kept out of Time Machine |
| **Distribution** | Developer ID signing, notarization, a setup wizard, updates | The app is built and signed on the Mac that runs it |

## Known limits

- **Only part of Kuroko has been run against the real services.** By hand on 2026-12-05 and 2026-12-06, with the installed app and the owner's keys, these worked: the OpenAI adapter (answers and embeddings), the Deepgram speech-to-text client, the real Keychain sealing the key vault across restarts, system audio capture, the question about the screen, and deleting meetings. The Anthropic adapter and the AssemblyAI client are written from documentation and have not been run against their providers, and Linear's connector and GitHub's have read no real workspace or repository. No automated test uses a real key. Not yet tried: echo with loudspeakers, a real call with another person, a meeting that is not kept, the deeper search, the check of what a line claims, which no real provider has been sent, key terms, which none has been sent either, the classifier of a meeting's lines and the answers prepared for what it calls a question, which have not been sent to one either, and the backups, a restore and the exclusion from Time Machine on the installed app's data folder.
- **An embedding request is slow after a pause.** In that run it took 195 to 330 ms when another request had been made within about 15 seconds, 570 to 870 ms after 25 seconds or more without one, and from 400 ms to over 900 ms as the first request after a start. A new connection costs under 0.1 s, so the connection is not the cause.
- **Mixed search is over its goal on a large store.** The goal is a 95th percentile of 50 ms. With 300,000 chunks mixed search is at 63 ms, and at 67 ms when limited to one source. The benchmark is run by hand, so no check guards these times, and it times a search whose question is already embedded.
- **Search by meaning is unmeasured on real embeddings.** Its sign-bit first pass was checked with a stand-in embedder only. The retrieval scores come from 34 chunks whose vectors are made from word hashes, where keyword search alone finds more of the evidence than the two together (recall at five 0.84 against 0.82).
- **Search by meaning cannot carry an answer alone.** A question that shares no word and no key with anything the sources hold, and comes with no screenshot, ends as not recorded while `answer.withdraw` is off, as it ships.
- **An answer can be cited and out of date.** When the search brings only an excerpt that holds an older claim, a reply that repeats it passes every check. The fact timeline closes this for a plain question about one issue's owner, state or due date where the tracker's record holds one answer, as of the last version Kuroko read, and narrows it where a found excerpt names the issue by its key: the model is then sent the tracker's record and told to go by it for those fields, and the checker is sent the record's lines with their days, so that a line it finds replaced by one of them is not confirmed. How often it finds so is not measured. It still holds for an excerpt that names no key, for an issue whose text is behind its current version, and for anything a tracker does not record.
- **A deletion that a source does not announce takes about a day to arrive.** An item deleted that way stays in search and answers until the stream's next sweep has found it missing and the source has answered for it by id: about a day, and longer while the source cannot be asked, while a sweep fails (the stream then says so) or is held back for the user, while the stream's own read is refused, and where the item's read by id fails. It stays until the account is removed in a stream whose source says the stream is gone, such as a deleted repository or one the token no longer reaches, unless a read of the stream works again, and in a container that is chosen no more, unless it is chosen again.
- **The echo filter compares words, not sound.** It needs both channels transcribed, and it can miss an echo the provider heard differently.
- **Capture runs in Chromium.** System audio comes from its loopback capture, a CoreAudio tap that needs the system-audio recording permission. A native audio helper is the planned replacement if it drops audio.
- **Time Machine keeps what Kuroko cannot reach.** Kuroko leaves its database and backups out of Time Machine from this version on, and the Time Machine backups made before keep both for as long as Time Machine keeps them. With Time Machine on, macOS also keeps local snapshots of the whole disk for up to a day, which no app can reach or remove: what was erased can be read from one until it goes.
