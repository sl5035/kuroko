# The core

How the core (`packages/core`) and the protocol (`packages/protocol`) work today, and the rules that hold inside them. [architecture.md](architecture.md) says how the parts fit together, and [command-line.md](command-line.md) covers the `kuroko` command. A bare folder such as `server/` is under `packages/core/src`.

## The process and its socket

- **A data folder has one owner.** A core takes the folder's lock (`run/core.lock`) before it opens anything, and a second start fails with `HomeInUseError`. The socket accepting a connection is the signal that the core is ready.
- **An event reaches only the connections subscribed to it at that moment** (`server/rpc.ts`). Nothing is kept for a client that is away, so after a reconnect a client subscribes and reads the state again.
- **Development methods** (`dev: true`, today only `dev.seed`) are off unless a core is started with them. Any other core answers one exactly as a method that does not exist, and no window may call one.

## The store and the event log

- **The event log is the truth.** Connectors yield events and a cursor, and ingest stores both in one transaction. Chunks and vectors are derived from the log and can be rebuilt. What is live and what the chunks say never depend on the order the events arrived in.
- **Write before you act.** An event is stored before it is acknowledged, and a transcript line before any client is told that it is final. The removal of an account is marked and queued before anything of it goes, and one that is cut short goes on after the next start.
- **Nothing runs a rebuild by itself.** Only the command line's `rebuild index` calls `index.rebuild`, so chunks cut by an older chunker stay until then, or until a new event has their unit cut again.
- **Live work never waits for background work.** Background work gives the event loop its turn after every job and every batch it stores, and no job is longer for a larger account. A core that stops calls off the job in flight by the signal every job is handed.
- **On a move to another Electron, the core's tests are run once under it.** The unit tests run on the developer's Node and the app's core on Electron's, each with the SQLite built into it. From the repository's root, `node node_modules/electron/install.js` fetches the binary, and `ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/Electron.app/Contents/MacOS/Electron node_modules/vitest/vitest.mjs run --project core` runs the tests, with the output sent to a file.

## Deletion

- **Deletion is real.** When a source deletes an object, the log keeps a row that says it existed, with nothing of what it said and no hash of it: a guess at a short text could be checked against a hash. Content from before the deletion is erased whenever it arrives, and the database overwrites what it deletes, in the full-text index too.
- **What an answer said goes as well.** `answer_object` names every object whose excerpts the answer's model was sent, cited or not. When one is deleted, or its account removed, the answer stays as a record with no line.
- **Whatever erases content asks for the job `truncate-log` in the same transaction** (`ingest/truncate.ts`). The write-ahead log holds the deleted pages until a truncating checkpoint empties it. The job waits 2 seconds after the last erasure and at most 10 after the first, and holds the event loop for up to 40 ms.
- The store copies the database before it migrates, keeps the copy only if the schema then changed, and keeps the newest three. Such a backup holds text that was deleted later until it is pruned.

## Ingest and search

- **Keyword first, vectors behind.** A chunk is searchable by keyword the moment it is written. With an embedding model and its key, derivation queues it in `embed_queue` for the `embed` job. The `embed-backlog` job queues every chunk without a vector at a start, and when a key or a setting gives the core an embedding model.
- Each embedding model and vector size has an index of its own, and the `drop-vector-index` job removes an older model's once the one in use lacks nothing. A vector is deleted in the same transaction as its chunk.
- **Search by meaning never fails a search.** Search (`index/retrieval.ts`) runs three legs, by key, by word and by meaning, fuses them by rank and says how each ended. The leg by meaning is told as `partial`, not `ok`, while chunks wait for their vectors.
- The question's vector is asked for first, and the event loop is given two turns so that the request has left before the other legs hold the loop. The embedding model then has 900 ms (`EMBEDDING_CAP_MS`), and the whole search 1,300 ms (`SEARCH_CAP_MS`). In a run by hand against OpenAI, an embedding request took 195 to 330 ms when another had been made within about 15 seconds, 570 to 870 ms after 25 seconds or more without one, and from 400 ms to over 900 ms as the first after a start.

## Models

- **Code asks for a model role** (`answer.fast`, `answer.deep`, `classify`, `extract`, `embed`), never a model name.
- A model given a role at the effort `none` needs a line in `THINKING_OFF` (`models/anthropic.ts`) or `TAKES_NONE` (`models/openai.ts`). Without one it is sent `low`, or left to think, and nothing warns of it.
- `models/config.ts` picks what serves a role: what `models.roles` names, or else the catalog's choice for the first provider that has a key, OpenAI before Anthropic. A role whose provider has no key fails as `not_configured`. **Nothing falls back to another provider.**
- Every call goes through the `ModelRunner` (`models/run.ts`). It holds a call to its time limits, tries it again once when nothing of it was handed on, keeps a breaker for each role, and meters every try into `model_call` with no content.
- A role's breaker opens with the third try in a row that failed or was too slow. For a minute the role's calls go to its backup with the same provider, which only `answer.fast` has. A role without one fails fast with no request sent (`breaker_open`).
- Run by hand against the real services: the OpenAI adapter (answers and embeddings) and the Deepgram client. The hand run of the OpenAI adapter was on version 7.34.0 of the SDK, before the move to 7.71.0. Not run, and written from the providers' documentation: the Anthropic adapter and the AssemblyAI client. No automated test uses a real key.

## Outbound requests

- **Every outbound request goes through the `platform/` HTTP or WebSocket seam**, which refuses any host that is not on the allow-list. Connectors use plain HTTP through it, not vendor SDKs.
- Through `withOwnHeaders` (`models/ownHeaders.ts`) a model SDK's request carries the adapter's headers and, of the SDK's own, only `user-agent` and those that start with `x-stainless-`, whatever `OPENAI_CUSTOM_HEADERS` or `ANTHROPIC_CUSTOM_HEADERS` holds.
- A model provider's hosts join the allow-list when its client is first built, which needs its key, and leave when the key is forgotten or its endpoint replaced. They are a part of the list of their own (`part()` in `platform/http.ts`), so a host that speech-to-text uses too stays.
- A speech-to-text provider's hosts join when a session that takes audio starts or resumes, and nothing takes them off before the core stops.

## Answers

- **Cite or abstain.** Only text that passed its checks is shown. The fast path (`answer/fastPath.ts`) is a fixed plan with no tools: search, pack at most eight excerpts, ask the model once, and hand on each line that passes the checks in `answer/checks.ts`.
- It ends as `nothing_found` when no key or word of the question led to a chunk. What search by meaning alone found counts for nothing while the search by word ended well.
- It ends as `source_stale` when a chunk it found is gone, or was cut from a version that is no longer live. A changed hit is never answered around, and the excerpts' chunks are read again before each line is handed on.
- **The checks.** A line has to cite an excerpt it was sent. Its numbers, issue keys and capitalised names have to be in an excerpt it cites. A line with a link is dropped.
- The checks compare words, so a line that passes can still say the opposite of its excerpt, and `cited` does not say that the excerpt still holds: nothing built knows that a later message replaced a claim. `confirmed` is false for every line: no check of what a line claims is built.
- **The screen.** With an `image` in `answer.ask`, a line may cite the screen in place of an excerpt: it is then held only to the ban on links, and told as `screenOnly`. The model is then asked even when the search left no excerpt.
- **Outcomes.** An answer ends as `cited`, `partial`, `conflicting`, `not_recorded` with its reason, `failed` with its error, or `cancelled`. A failed dependency is never told as an empty answer.
- **The instructions** are in `answer/prompts/`, under a version name stored with every answer, `fast-3` today. A change to their text takes a new name, and a test holds the text's hash to the name.
- **An answer is stored before it is worked out, and always ends.** `answer.ask` answers with an id at once, and the answer follows as the events `answer.state`, `answer.citations`, `answer.line` and `answer.done`. One that a core died in the middle of is ended as `failed` with `interrupted` at the next start, and a core that stops cancels every running answer.
- Each answer worked out to its end logs one line with no content, `answer` / `timing`: how it ended, and the milliseconds its search took, until the first text, until the first line that passed and in all.
- **`answers.changed` carries only the ids of stored answers that changed**: one whose lines were erased with a source or an account, and one that went with its meeting. The store and ingest publish nothing, so the ids are handed up (`eraseAnswersFrom`, `erasedAnswers`, `onAnswersErased`) to `tellAnswersChanged` in `server/answers.ts`, the one place that publishes, once the erasing transaction is stored.

## Questions in a meeting

- `answer.ask` takes a `meetingId` beside the question or in its place (`answer/conversation.ts`). The engine reads the lines that ended in the last two minutes of the meeting's own clock. In the meeting in session that clock stands where the newest words heard ended (`saidTo` in `live/session.ts`).
- The last thirty lines that are no echo go to the model as the conversation so far, behind `You` for the microphone or `Them` for system audio, wrapped and escaped as the evidence is. **They are context and no evidence**: the pack, the checks and what a line may cite are as they are without them.
- With no question in words, the question is the other side's last line in those two minutes, and never one of the user's own. When the other side said nothing, the call is refused with `invalid_params` and the message key `NO_QUESTION_HEARD`. Such an answer is stored as `manual`, and a question in words as `typed`.
- A question of under four words is searched with the other side's line before it (`lineBefore`).
- `answer.ask` with only `again`, the id of an answer, asks that answer's question once more, where and as it was asked.
- An answer goes with its meeting. `MeetingLog.erase` first has the engine stop every answer asked in that meeting (`cancelAskedIn`), so no request that holds its lines leaves afterwards. It returns the answers that changed, so it is called before the meeting's row is deleted.
- **A meeting is never a source of a question asked in it.** The legs by word and by meaning leave its chunks out (`exceptMeeting`). `meetingChunkRowids` in `store/chunks.ts` finds them by their units' key, `meeting:<id>:<number>`.

## Live meetings

- **A core holds one meeting session, and the connection that starts it owns it** (`live/session.ts`, served by `server/session.ts`). `session.start` stores a meeting row before it answers. Only the owner's audio and transcript events are taken, but any connection may pause, resume, finish or discard the session. Of its methods a window may call only `session.get`.
- When the owner's connection closes, or the core stops, a meeting that is kept is left `interrupted` with its lines, for `session.start { continues }` to carry on in, and one that is not kept is erased.
- A session takes audio, or a client's own transcript (`source: "transcript"`, through `session.transcriptEvent`), which is how a recording is replayed.
- **The speech-to-text provider is chosen afresh at each start and resume** (`server/stt.ts`): the one `stt.provider` names, or with `null` the first of AssemblyAI and Deepgram that has a key. A named provider that has no key is never replaced by the other: the session is refused with `not_configured`.
- **Audio is sent on and dropped.** Each channel is one stream at the provider. Nothing of it is written to disk or to a log.
- A stream that fails is opened again after a wait and sent the channel's last five seconds again. The fifth failure of one channel within a minute, a refused key, or a change of the key the provider was built with (`stt_key_changed`) pauses the session with a notice, which closes the streams a provider bills for.
- **Each stream is a row of `stt_usage`** (`live/sttMeter.ts`), written when it opens, every 30 seconds and when it closes, with nothing of what was said. The count is the session's own: from the moment a stream is asked for, and of the audio it was handed. So a stream that never connected still counts: the time it was waited for, five seconds at the most, and the audio it was handed meanwhile. For a stream opened in place of one that failed that is up to ten seconds of audio, since it is handed the channel's last five seconds first. Its row is priced like any other, though none of that audio reached the provider: at Deepgram by the audio, at AssemblyAI by the wait. Time the Mac slept with a meeting in session counts as time open: the core is not told before a sleep, and closes no stream for one. A row outlives its meeting and then names none. A start closes the rows a process that died left open. `usage.summary` totals the rows by provider and by the UTC day a stream was opened on.
- **A row is priced by `STT_PRICES`** (`live/stt/prices.ts`), the providers' pay-as-you-go list prices: Deepgram by the audio a stream was sent, AssemblyAI by the time it was open. A cost is written with the row and never worked out again, so one written as unknown stays unknown. Deepgram's price is a promotion known to hold through 2027-02-13, and a stream opened on a later day, by UTC, has no cost: Deepgram's pricing page is to be read again, and a new table shipped, before that day.
- **A transcript is rows of the database** (`meeting`, `meeting_segment`). A line of the system channel is stored the moment it is final. A line of the microphone is held a second for the echo filter (`live/echo.ts`), then stored with its verdict: an echo is kept in the meeting and out of everything else.
- **A meeting that is kept is a source like any other.** `server/meetingLog.ts` appends each stored line that is no echo as a `transcript_segment` event, through `appendBatch`, under the account `meetings`. A line the log refuses stays owed: the job `meeting_catch_up` appends it a minute later, across restarts, until the log has it.
- **A meeting that is not kept never reaches the log.** Its rows are deleted when it finishes, when its owner goes, when the core stops, or at the next start after a crash: before the store is opened when a migration is due (`main.ts`), so that the backup taken then does not hold them.
- **Erasing a meeting appends a tombstone for each of its lines** and cuts their units again, in the transaction that deletes its rows (`session.discard`, `meetings.delete`). So its text has left the log, the chunks and the full-text index when the call is answered, which holds the event loop for about a third of a second for 2,400 lines. `meetings.delete` refuses the meeting in session. For a meeting it erased it logs one line, `live` / `meeting_deleted`, with the meeting's id and how many answers changed with it.

## Settings and secrets

- **A key is held in memory and nowhere else.** `secrets.set` hands the core a key under one of the protocol's `SECRET_NAMES`, or has it forget one, and the log gets the name alone. No method answers with a key: `secrets.status`, the one a window may call, says only which are set.
- The app's core is handed its keys by the shell. A core started without the app reads them from its environment, by `SECRET_VARIABLES` in `platform/secrets.ts` (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ASSEMBLYAI_API_KEY`, `DEEPGRAM_API_KEY`).
- **The product settings are the core's, in its database.** The protocol's `SETTINGS` table gives each its schema, its default and whether a window may change it: `answer.notes`, `stt.provider`, `stt.endpoints`, `models.roles`, `models.embedding` and `models.endpoints`. No window may change `stt.endpoints` or `models.endpoints`, which decide where audio and prompts are sent.
- `settings.update` changes only the settings a window may change, and `settings.set`, which is kept from windows, any. A call's changes are stored all together or not at all, and `settings.changed` then names the settings whose value changed.

## Adding a method, an event or a provider

**A protocol method.** Once it is in the table, the compiler asks for its sample, its handler and its contract call.

1. Add it to `METHODS` in `packages/protocol/src/methods.ts`, with strict schemas for its parameters and its result, `window` (a window may call it) and `dev` (development only).
2. In `packages/protocol/test/methods.test.ts`, add a valid call to `SAMPLES`, tests of what its schemas must refuse, and its name to the lists the test pins: the window list too when a window may call it.
3. Add its handler in the file of its family under `server/` (`secrets.ts`, `settings.ts`, `search.ts`, `sources.ts`, `answers.ts`, `usage.ts`, `index.ts`, `session.ts`, `meetings.ts`, `dev.ts`), and spread a new family into `createHandlers`. A handler checks what it is asked and shapes the answer. The folders it calls do the work.
4. Add a valid call to `VALID_PARAMS` in `packages/core/test/server/contract.test.ts`, which then calls the method over a real socket with that call and with parameters of every wrong shape.
5. Test what the handler does over a socket, as `search.test.ts` in that folder does, and through a whole core in `packages/core/test/component/` when it changes what the core stores.

**An event** is added the same way: its schema in `EVENTS` in `packages/protocol/src/events.ts`, with `window: true` if the shell may pass it on, and a sample and its refusals in `packages/protocol/test/events.test.ts`. A shape that a method and an event both carry lives in `packages/protocol/src/shapes.ts`.

**A model provider.**

1. Name it in `PROVIDER_NAMES` (`models/types.ts`) and in the provider list of the settings (`packages/protocol/src/settings.ts`). Name its key `<provider>.apiKey` in `SECRET_NAMES`, and pair it with its variable in `SECRET_VARIABLES` (`platform/secrets.ts`).
2. Write its adapter in `models/`. It turns an `LlmRequest` into the provider's own request (effort, cached context, a JSON schema, images). It sends the cached context with a user's standing and never among the instructions, since it holds what people wrote. It reads the reply as text pieces and one end event, whose usage is null, never zeros, when the provider gave no count. It tells every failure as a `ProviderError`, which carries what the provider counted of a reply it refused or cut short and whether it bills that. It sets no time limit and sends each call once: the `ModelRunner` owns both.
3. Add the SDK to `MODEL_SDKS` in `eslint.config.js`, which lets the adapter import it and nothing else. Hand the SDK the adapter's `fetch` through `withOwnHeaders`, with every header the provider acts on: the key, the content types and the API version. Switch off whatever else the SDK reads from the environment, option by option.
4. Add its entry to `CATALOG` in `models/catalog.ts`: its hosts, the model and effort each role starts with, the backup of each role that has one, its embedding model or null, and its prices with the day they were read: for input, for what is read from the provider's cache, for what is written there for as long as the adapter has it kept, and for output.
5. Add the adapter to `ADAPTERS` in `main.ts`.
6. Test the adapter against recorded responses, as `packages/core/test/models/openai.test.ts` does, and add its hosts by hand to the list in `packages/core/test/component/hosts.test.ts`.
7. Add a case to `adapters.test.ts` in that folder. It starts a core through `startCore` with no adapters of its own, on the HTTP double's recordings, and checks the answer and the host that was called: the one test that fails when `ADAPTERS` gives a provider another's adapter.

Every other test of a whole core runs on scripted stand-ins: `startTestCore` hands back `providers`, a `ScriptedLlm` for each provider, which a test scripts replies for and which embeds with word-hash vectors. A core uses one only while it holds that provider's key, so a test sets the key first.

A core can record its model calls, or run on a recording: `startCore` and `startTestCore` take a `cassette` (`models/cassette.ts`). `{ record }` is handed every call to a provider as one JSON line once it has come back, under a hash of its request. `{ replay }` answers every call from such lines and reaches no provider, and a request with no unused line fails. A recording holds replies whole, and of each request only a hash and the model's name, so one is made over made-up data only and is kept out of every log. Neither the app nor the command line can ask for one, and nothing writes one to a file yet.

**A speech-to-text provider.** A stream transcribes one channel, and the session opens one for each.

1. Add its name to `STT_PROVIDER_NAMES` in `live/stt/types.ts` and to `STT_PROVIDER_NAME_SCHEMA` in `packages/protocol/src/settings.ts`, and give it an address of its own in the `stt.endpoints` setting there. The compiler holds the two lists to each other.
2. Add the name of its key to the protocol's `SECRET_NAMES`, the key's variable to `SECRET_VARIABLES` in `platform/secrets.ts`, and the pair to `SECRET_OF` in `server/stt.ts`.
3. Write its client in `live/stt/<name>.ts` as a `Dialect` for `openStream` (`stream.ts`), which runs what every stream shares: connecting, the audio that waits for the connection, telling the listener what of it could not wait, messages of the size the provider asks for, finishing, and telling the listener exactly once that the stream closed. The dialect says where the provider is, how the key travels, what its messages mean, how key terms are replaced and what a close says went wrong.
4. Its schema has to take a message the provider sends whether or not anyone speaks: a stream that has had no message its schema takes, once it was sent five seconds of audio, has failed. Turn on whatever keeps the provider from retaining audio, and whatever has it end a stream it is sent nothing for, with a keep-alive for while no audio flows: a Mac that sleeps ends no stream, and a provider bills one until it ends. Ask for no formatting that holds a finished line back. Times reach the listener in milliseconds from the start of the stream.
5. Add it to `STT_PROVIDERS` in `live/stt/index.ts` with the hosts its streams reach. Nothing else puts a host on the allow-list for it, except an address that `stt.endpoints` gives for it: that address's host is then allowed in place of these.
6. Add its price to `STT_PRICES` in `live/stt/prices.ts`: the model its client asks for, whether it bills the audio a stream is sent or the time it is open, the price of an hour and what key terms add to it, with the day they were read, and the last day of a price the provider has said will end.
7. Test the client on `ScriptedSockets`, as `packages/core/test/live/stt/deepgram.test.ts` does, and add it to the lists the protocol's tests pin. A session is tested with `ScriptedStt`, never with a real provider.
8. Raise `PROTOCOL_VERSION`: a client built before cannot read the new name in a setting or in `health`.

**A source.** The first source that reads over HTTP also records a rate-limit response, and adds to the shared connector suite the check that only that source pauses and that its sync resumes.
