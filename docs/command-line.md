# The command line

`pnpm kuroko <command>` talks to a core, the process that holds everything Kuroko knows ([architecture.md](architecture.md), [core.md](core.md)). `pnpm eval <command>` writes the made-up sample workspace, measures search on it, times search at size and a model's embedding of a question, records the model that checks an answer's lines on labelled lines, and records a source's responses from a throwaway account.

```bash
pnpm kuroko seed fixtures/workspaces/small          # load the sample workspace as a source
pnpm kuroko search "who owns the billing migration" # search it
pnpm kuroko ask "what is the status of ENG-101"     # answer from it, with sources
```

## The data folder

- `--home <dir>` names the data folder. Every `kuroko` command takes it.
- Without it, `KUROKO_HOME` names the folder, and has to be an absolute path.
- With neither, it is the development folder, `~/Library/Application Support/Kuroko-dev`, which `pnpm dev` uses too.
- The installed app's folder, `~/Library/Application Support/Kuroko`, is used only when one of the two names it.

## The core

A data folder has one core.

- Every command but `serve` talks to the core running on the folder, or starts one for the length of the command. A core that is just starting or stopping there is waited for.
- While the app runs on the folder, commands talk to the app's core, and `serve` exits with 1.
- While `serve` runs there, the app's core cannot start.

## Exit status and signals

- **0**: the command worked. **1**: it failed.
- **2**, with the usage: an unknown command or option, a missing argument, or a value that its option or its setting does not take.
- **130** after Ctrl-C and **143** after SIGTERM, once the core the command had started has stopped. So an interrupted replay leaves no meeting behind that was not to be kept.
- `serve` differs: either signal stops its core, and it exits with 0.

## Keys without the app

A key is never typed on the command line. A core the app did not start takes its keys from the environment of whatever starts it, `serve` or a command:

- `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ASSEMBLYAI_API_KEY` and `DEEPGRAM_API_KEY`.
- White space around a value is dropped. A value that is then empty, or not 1 to 500 visible ASCII characters, spaces or tabs, counts as not set. So a key pasted with an invisible character, or copied from where it is shown masked, is not taken.

A source's credential is read by `sources connect` alone, and by no core. Its variable is `KUROKO_SOURCE_<SOURCE>_<SLOT>`, in capitals with an underscore before each capital letter of the slot: `KUROKO_SOURCE_FIXTURE_TOKEN` for the fixture source's `token`, `KUROKO_SOURCE_LINEAR_API_KEY` for Linear's `apiKey`, `KUROKO_SOURCE_GITHUB_TOKEN` for GitHub's `token`. Its value is held to the rule for a key. The command hands it to the core that serves the folder, which holds it until it stops. Nothing saves it, so a core the command started for itself is handed none: with a credential set and no core serving the folder, the command makes no account, says to run `kuroko serve --dev` first and exits with 1. The secret of a throwaway account, which a source's recording is made with, is read by the evaluation's `record` and `probe` alone, from a variable of their own (below).

## Commands

`--json` prints the answer as one line of JSON.

- `status [--json]` prints the core's health, its background jobs, its session and its sources, whether a model that answers and one that embeds are set up, and how many chunks wait for their vector. The jobs that wait count the next daily check of each account the core checks, the next read and the next sweep of each stream it reads, and a stream's next re-read where items of it are set aside, none of which is work that is behind.
- `serve [--dev]` runs a core in the foreground. `--dev` also serves the development methods.
- `seed <folder>` loads a workspace folder such as `fixtures/workspaces/small` as a source. It needs a core that serves the development methods: the command's own, `serve --dev`, or the app's in a run from the source tree. A packaged app's core and plain `serve` refuse it. A line whose version the data folder already holds changes nothing there, so once a workspace's files have changed, load them into a new folder (`--home`).
- `search "<query>" [--limit <n>] [--source <name>] [--json]` searches what the sources hold. `--limit` is 1 to 50, and `--source` may be repeated. Each hit names the legs that found it: `exact` for a key the query names, such as ENG-101, `keyword` for its words, `vector` for its meaning. The last line says whether search by meaning took part and reached every chunk.
- `ask ["<question>"] [--meeting <id>] [--json]` prints the answer's lines as they arrive, then what the check of each line came to and its numbered sources, or why nothing is recorded, and the timings.
  - Under `checks:` each line has a row by its number: `confirmed`, `not confirmed` or `withdrawn`, with the reason in brackets as the protocol names it. A sentence under the rows says how to read a line that is not confirmed, and another that a line withdrawn after it was printed is to be disregarded. A source that only a withdrawn line cited is not listed. A core withdraws a line only while `answer.withdraw` is on.
  - With `--json`, `lines` holds each line as its check left it, and `citations` the sources as they are listed.
  - The timings are in milliseconds: the search, the first text, the first line, the first line confirmed when one was, and the total, which runs to the last settled check.
  - A plain question about one issue or pull request, such as `ask "Who owns ENG-101?"`, is answered from its record where the record holds one answer. It then needs no model key, and the row of its line under `checks:` reads `confirmed (record)`. Its timings name no search and no first text, since neither took place.
  - `--meeting <id>` asks in that meeting, with its last lines as context. Alone, it answers the last thing the other side said there and prints that question first, or exits with 1 when they said nothing in the meeting's last two minutes.
  - An answer that is not recorded or cancelled exits with 0. One that failed exits with 1, and with no model key set it names the keys that are not set.
- `facts <key> [--json]` prints what the fact timeline holds of an issue or a pull request, named by its key such as `ENG-101`: who owns it, what state it is in and when it is due. Under each property its values stand oldest first, each with the days it held, by UTC: `since` a day for one that still holds.
  - The key is taken in any letter case, and an issue is found by a key it had before. A name that names nothing, a person or more than one thing prints `not recorded`, and so does a thing the timeline holds no fact of, such as a project. Both exit with 0: that is an answer.
  - After the days comes how the first of them is known, unless the source recorded the change itself: `from when it was made` for a value the item has had since it was made, and `first shown by a version of that day` for one that a stored version shows and no recorded change explains. That day is the version's own, which is its source's time of the item's last update: neither the day the value began nor the day Kuroko read it.
  - `none` is a stretch with no value, such as an issue nobody owns, and `no name on record` a value that no source gave a name. A property that is not printed is one the timeline holds no fact of: read it as not recorded, never as an item with no owner, state or day.
  - A stretch that ends in `proposed` or `disputed` is no value the thing had, and one whose first day is known `as a text stated` or `as was said` rests on what people wrote or said: nothing reads either into the timeline yet.
  - The core reads a version of the item that still waits for its facts before it answers. With `--json` the answer is the result of `facts.get` as it stands.
- `usage [--json]` prints what the model calls used by day and by role: their number, tokens and cost. It also prints what the speech-to-text streams came to by day and by provider: their number, the audio they were sent, how long they were open, and the cost of those whose price is known.
- `sources [--json]` lists the connected sources and what each holds. With `--json` an account also says who runs it, how it is set up, what its last check said and which of its secrets the core holds, and each stream of an account the core runs how long ago it was read to its end, when it is read next, until when its source is asked nothing, how many of its items are set aside, the sweep of it that is held back and the last one that was given up. Without `--json` a stream's line ends with `last sweep failed with <code> at <time>` where a sweep was given up since the last that compared or was held, and with `a sweep is held: <n> of <m> items were not listed` where one is held back, which is confirmed in the app alone.
- `sources connect` makes an account the core runs itself, and `sources check`, `configure`, `pause`, `resume`, `sync`, `sweep` and `remove` act on one, named by its id. **They are for development:** a credential handed over this way is saved nowhere, and the fixture source, Linear and GitHub connect. An account is read in the background by whichever core serves the folder: a core a command started for itself reads only until the command ends, and the next core goes on from where that one came to. Such a core holds no source's secret, so a read of an account that needs one ends at once there, having asked nothing. On the app's data folder, the app removes an account that was never set up when its core next starts, unless Settings was given a credential for it: nothing saved the one the command handed over. Each takes `--json`, and exits with 1 and the core's own words when the core refuses.
  - `sources connect <source> [--label <text>] [--options <json>]` prints the new account's id, then whether the core was handed its credential or which variable held none. `--options` is the source's own options as a JSON object. The fixture source takes `{"path": "<folder>"}` with an absolute path, needs no credential, and connects only on a core that serves the development methods. Linear and GitHub need no option, and connect on any core. If the core is lost while the credential is handed over, the command exits with 1 and names the account: run again, it would connect a second one.
  - `sources check <account>` asks the source about the account's credential and waits for the check to end. It prints when the check ended, who the credential acts as and what the source's last answer offers to read, or with `--json` the account as the list has it. It exits with 1 when the source refused the credential, when the credential lacks a permission, when the check could not be made, and when it stored nothing, as a check does that needs a credential the core does not hold: the account is then printed as `not checked`. If the core goes once the check was asked for, the command says so in one line and asks nothing again.
  - `sources configure <account> [--container <id>] [--since <date>]` chooses what the account reads, and prints how many containers that is. Each call replaces the choice before it. `--container` names one the last check offered and may be repeated; with none the account reads nothing. `--since` is a day such as `2026-01-31`, taken as its first moment in UTC, or a time such as `2026-01-31T09:00:00.000Z`: nothing older is read, and without it everything is. A day or a time that does not exist, such as 30 February, is refused with the usage.
  - `sources pause <account>` has an account rest, deletes its queued reads, re-reads and sweeps and calls off one that is under way, `sources resume <account>` queues them again, `sources sync <account>` queues a read at once, and `sources remove <account>` takes the account away with everything read through it. Each prints one line.
  - `sources sweep <account>` has each stream of the account compared now with everything its source lists, as it is once a day: what the source then says was deleted is erased, and what it does not show is hidden. It prints `queued a sweep of account <id>` and waits for nothing: `sources` then shows a sweep that was held back or given up in the stream's line. A stream whose first read has not ended is not swept, and the sweep of a stream whose own read the source refused is given up with that code. A core started for the command holds no credential, so there the sweeps stay due, and run once a core that holds one serves the folder. An account is erased in the background, so `sources remove` needs a core that goes on serving the folder, `serve` or the app: with none it removes nothing, says to run `kuroko serve` first and exits with 1.
- `rebuild index` derives the search index again from the event log, in place. It exits with 1 when a unit could not be derived.
- `settings [--json]` prints every setting: `answer.notes` (notes an answer may draw on), `answer.withdraw` (whether a line its check finds against is withdrawn, and a line that rests on search by meaning alone waits for its check: `false` until it is changed, and an answer goes by what it was when its question was asked), `stt.provider`, `stt.endpoints` (addresses used in place of the providers' own), `models.roles`, `models.embedding`, `models.endpoints` and `sources.endpoints` (an address on this Mac used in place of a source's own, for a stand-in server).
- `settings set <key> <value> [--json]` changes one, then prints them all. The value is JSON, and text that is not JSON is taken as a string. `settings set stt.provider null` leaves the choice to the keys again, and `settings set answer.withdraw true` turns that setting on, which no window can.
- `secrets [--json]` prints which keys the core holds, never a key.
- `meetings [--json]` lists the meetings the core keeps with their ids, newest first. `meetings show <id>` prints a meeting's lines in the order they were spoken. `meetings delete <id>` erases one, from the event log and the search too. Both take `--json`.
- `replay <file> [--fast] [--keep]` plays a recording such as `fixtures/sessions/cutover-check-in.jsonl` through a session. It prints each line as the core stores it, then the meeting's id. It needs no key: the words are in the file.
  - The file is JSON lines, each `{ atMs, kind, channel, text, startMs, endMs }`. `kind` is `partial`, `final` or `turnEnd`, and the times are whole milliseconds from the recording's start.
  - Each event is sent at its recorded time, so a recording of a minute takes a minute. `--fast` sends them all at once. The echo filter then has no time to release the microphone's lines, so they are stored last.
  - Without `--keep` the meeting is erased when the replay ends. A kept meeting is cut into chunks in the background, so a search may take a moment to find it.
  - A replay is not played twice, since its first lines would be stored twice. If its core stops on the way, it exits with 1 and says how far it came and what became of the meeting.

## The evaluation

`pnpm eval fixtures` writes the sample workspace, `fixtures/workspaces/small`, from its generator. With `--check` it changes nothing and exits with 1 if the files differ.

`pnpm eval retrieval` measures search on the sample workspace: how much of the evidence the first five and ten hits held, and the mean reciprocal rank, for keyword search, for search by meaning and for both. It writes `packages/evals/results/retrieval-small.json`.

- It loads the workspace into a test core and asks the ten of its twelve questions that have an answer, through search in each question's own words. The other two are only counted.
- It calls no model. Its vectors are made from word hashes, so the numbers say how the search behaves, not how a real embedding model would do.
- `packages/evals/gates.json` gives each number a floor. `pnpm check` fails when one falls below it, or when the kept result is no longer what the suite measures.
- The workspace has 34 chunks. The first pass of a search by meaning keeps a hundred, and each leg brings fifty hits to the fusion. So no number moves for a change to the first pass. In the search by all legs every hit of keyword search counts as found by meaning too, so its numbers show how the fusion orders what keyword search found, not what fusing two searches is worth. The result lists both limits as `cannotShow`.

`pnpm eval record-checks` puts 120 labelled lines over the sample workspace to the model that checks an answer's lines, the `classify` role, and scores what it made of them. It needs a model key and is run by hand.

- The lines are written by hand (`packages/evals/src/lines/small.ts`). 60 state the answer to a question of the workspace from the excerpts they cite. 60 were made from those to be wrong: another name or value, an inserted "not" or "no longer", the value the answer replaced, or a citation of an excerpt that does not say it. A test redoes each making from the sample world, so no label is a model's.
- The key is read from `OPENAI_API_KEY`, or from `ANTHROPIC_API_KEY` when that holds none, as "Keys without the app" above says. With neither, the command exits with 1.
- It starts a core of its own on a temporary data folder, which is removed when the command ends, loads the workspace there and asks the model once for each line. A call that was cut before it left a reply, because it came late or the role's breaker was open, is asked again, at most twice more.
- A check has 2,500 ms for its whole reply and one try, as in an answer: the core cuts a late call there and does not send it again. After three late checks in a row the role is left alone for a minute. Every line asked in that minute gets no verdict, however often the command asks, and the run keeps nothing: run it again. No time above 2,500 ms can be read from a run.
- It prints two numbers with what the owner's rule makes of each. A line the check objects to may be taken off the screen, which is what turning `answer.withdraw` on does, only if at most 2 of the 60 good lines were withdrawn. The mark on a line the check agrees with may be called confirmed only if at most 6 of the 60 wrong lines were confirmed.
- It writes the model's replies to `packages/evals/recordings/line-check-<provider>.jsonl`, and their score with what each line came to, to `packages/evals/results/line-check-<provider>.json`. A recording holds each reply whole, and of each request only a hash and the model's name.
- It keeps nothing, names the lines concerned and exits with 1 when a line got no verdict or a call failed: the two numbers are read against every line, and a call that failed would not replay as it ran.
- `pnpm check` replays every kept recording on a core that reaches no provider, and fails when one no longer gives the score and the lines of the result kept for it. A recording answers a request by a hash of all of it. So it rests on the checker's instructions and schema, its cap of output tokens, the catalog's model and effort for the role, how a chunk and its label line are written, the chunker, the sample world, and the text, pack and cites of every labelled line.
- A change to any of these takes a new recording, which takes a key. Without a key, remove the stale recording and its result in the same change, and ask the owner to record again. A recording is never edited.

`pnpm eval bench-search [--chunks <n>]` times keyword search, search by meaning and both together over a temporary database of 300,000 made-up chunks, and writes `packages/evals/results/bench-search.json`. It takes several minutes and is run by hand.

- Its vectors are made up and lie in tight clusters, which the first pass of a search by meaning cannot miss. Its recall shows that the two passes work together, not what the first drops on a real embedding model's vectors, which nothing measures yet.
- `--chunks <n>` runs it at another size, and a smaller one is quicker. Any run overwrites the kept result, and no test reads that file: `pnpm check` does not notice a 300,000-chunk result that a smaller run replaced.

`pnpm eval time-embeddings <model> [--cold <n>] [--warm <n>]` times how long OpenAI's embedding model `<model>` takes to embed a question, on the key in `OPENAI_API_KEY`. It starts a core of its own, which serves the development methods, on a new folder in the system's temporary one, gives it the key and the model at 512 dimensions, and has it embed ten fixed made-up questions in turn with `dev.embedQuestion`, one try a call and no search's time limit ([core.md](core.md)): first the cold calls, each after 25 s in which nothing was asked, 20 unless `--cold` says from 0 to 100; then one call that is not counted; then the warm calls back to back, 50 unless `--warm` says from 1 to 500. It prints the model and the vectors' length the core answered with, and for each phase the median, the 95th percentile and the slowest. With the defaults the waits alone take over eight minutes, so a run takes about nine. It is run by hand.

- It keeps no reply. Nothing is written, and as the run ends the core is stopped and its folder removed. A run stopped with Ctrl-C, or killed, ends at once and leaves that folder, `kk-time-` and six characters, in the system's temporary folder. It holds no key, and may be deleted.
- It exits with 2: with the usage when its command line is not understood, a model the setting would not take included, and with a line that names `OPENAI_API_KEY` when that is not set, before any core is started. A call the core refuses ends the run with 1, the core's code and its words; a refused setting ends it with 1 and the words of the refusal.
- It is run on `text-embedding-3-small` and on `text-embedding-3-large` to choose Kuroko's embedding model: `-small` stays unless `-large`'s slowest calls are within 100 ms of `-small`'s.

`pnpm eval record <source> --container <id> --during <instant> --planted <text> [options]` asks a throwaway account of a source as the shared connector suite asks it, and writes `fixtures/recordings/<source>/recorded.json` with the shape of its answers beside it. It is run twice, by the source's page in `docs/recording/` ([linear.md](recording/linear.md), [github.md](recording/github.md)): once the scenario's two groups of changes are made, and again with `--after-removals` once its removals are. It proposes the suite's lists, which whoever staged the account checks by count and by title, and says each check of the suite that failed. `pnpm eval probe <source> [--container <id>] [--during <instant>] [options]` asks the account as the connector does and prints counts, statuses and the headers that tell of a limit. It writes nothing.

- Both read the account's secret from `KUROKO_RECORD_<SOURCE>_<SLOT>` alone, such as `KUROKO_RECORD_GITHUB_TOKEN`, and hand it to the source's connector alone. They send only reads, and ask nothing but the source's own hosts. With `--home <folder>` they ask nothing but the address on this Mac that the setting `sources.endpoints` of the core serving that folder holds for the source, and nothing at all where it holds none. They are run by hand.
- `--container`, `--header`, `--reads <path>` and `--replace <text>=<made-up>` may each be given more than once, and so may `--planted`, which with `--after-removals` is `record`'s alone. `--since <instant>`, `--options <json>`, `--out <folder>` and `--home <folder>` are given once. An instant is written `2026-12-06T10:00:00.000Z`.
- They exit with 0 when the source was asked and every check, or every read, ended well. They exit with 1 when something failed, with a line `kuroko recorder: <reason>` or the checks that failed, and with 2, and such a line in place of the usage, when the command line is not understood or the secret's variable is not set.
