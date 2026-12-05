# Kuroko

Kuroko is an open-source meeting copilot for software teams that runs on your own Mac. It listens to a meeting through your Mac's audio. When you ask, it shows a short answer with its sources, or says the answer isn't recorded. Today Kuroko's sources are the meetings you keep and, for development, a made-up sample workspace. Answering from your team's Slack, GitHub, Linear and documents is designed and not built yet, and so is noticing a question by itself.

No bot joins the call: Kuroko sits beside it on your screen. The name comes from kabuki's kuroko, the black-clad stagehands who help actors in plain sight and are, by convention, invisible.

**Status: early.** Kuroko runs on a Mac from this source tree (`pnpm dev`), or as an app you build and sign yourself (`pnpm build:local`). What works today, with the detail in [docs/using-kuroko.md](docs/using-kuroko.md):

- **Meetings.** Listen captures your microphone and what your Mac plays, or one of the two if you choose, sends each to a speech-to-text provider on a key of your own (AssemblyAI or Deepgram), and shows the transcript. A meeting you keep can be searched afterwards; one you do not keep is erased when it ends.
- **Answers.** A question you type is answered from what Kuroko's sources hold, on a model key of your own (OpenAI or Anthropic). Each line shows the sources it rests on, or the answer says that it is not recorded. A question about your screen is answered from a picture of it as well, and a line that rests on the picture alone is marked so. While Kuroko listens to a meeting, the Answer button answers the last thing the other side said. Nothing is answered unless you ask.
- **Sources.** No connector to a real workspace exists yet. What Kuroko knows comes from the meetings you keep and, for development, from a made-up sample workspace.
- **Not built yet:** the connectors (Slack, GitHub, Linear, documents), the timeline of facts, answers that take several searches, and noticing a question by itself.
- **Not yet run against the real services.** Every provider is tested with a stand-in that runs on your Mac, and no test uses a real key. The provider clients are written from the providers' documentation, and nothing in this repository has run them against the providers themselves.

## How it works

- **One Mac, one user, your own keys.** Answers, embeddings and speech-to-text are cloud APIs you configure. Everything Kuroko stores stays on your Mac. There is no Kuroko server and no telemetry.
- **Project memory.** Connector events go into an append-only log. From the log, Kuroko builds a search index. The timeline of facts, which is to record when each fact was true and what replaced it, is designed and not built yet.
- **Cite or abstain.** An answer shows its sources, or says the answer isn't recorded.

## Layout

- `apps/desktop`: the Electron app. It started as [meetingly-ai](https://github.com/iskandaryv/meetingly-ai) 1.2.8 under Apache-2.0; see [NOTICE](NOTICE).
- `packages/core`: the core, a process of its own with no window and no Electron code, and the `kuroko` command line. The core holds what Kuroko knows, and does the searching and the answering. In a meeting it sends the audio to the speech-to-text provider and holds the transcript. The app keeps the key vault and its own settings, and captures the audio.
- `packages/protocol`: the contract the core and its clients speak over a private socket.
- `packages/evals`: the evaluation code. So far it holds the generator of the sample workspace, a retrieval suite with the floors its numbers may not fall under, and a benchmark of search at size. Their results are kept in `packages/evals/results`.
- `fixtures`: made-up test data. `fixtures/workspaces/small` is one project's history at an invented company, and `fixtures/sessions` holds a recorded meeting of the same people.

## The research question

When a team's facts change (a task gets a new owner, a decision is reversed), does a timeline that tracks when each fact was true make answers more correct and less stale than hybrid retrieval (RAG) over the same data? This is to be tested on synthetic project histories with known answers. Each answer is to be scored on correctness, citations, recognising questions that can't be answered, and latency. Neither is built yet: there is no timeline to compare, and nothing scores an answer. So far the repository holds one such history, the sample workspace, and the evaluation measures search alone.

The work is a final project for COMS E6998-007 at Columbia University, Fall 2026.

## Development

You need Node 24 and [pnpm](https://pnpm.io) 11.

```bash
pnpm install
pnpm check
```

`pnpm check` runs the lint, the format check, the typecheck, the check that the sample workspace is what its generator writes, and every unit test. It does not run the tests of the whole app: those run only with `pnpm e2e`. `pnpm format` rewrites files to the formatter's style, which is the fix when the format check fails. `gitleaks git` scans the repository's history for secrets: gitleaks is a tool to install yourself, and `.gitleaks.toml` lists the three made-up values in tests that it would flag otherwise. `pnpm dev` runs the desktop app from the source tree, and `pnpm build` builds it into `apps/desktop/out`. `pnpm e2e` builds it and starts it under Playwright on a temporary data folder, with Chromium's stand-in for the Keychain's key, so no test reads or writes your keychain. Its test that nothing which arrives takes the focus is skipped while the screen is locked or its screen saver is up, where no window takes the focus, and so is the test that the settings window takes it when you open it. A run there is not a full one: run `pnpm e2e` with the screen unlocked and in use, and see that it skips nothing. What each test covers is in [docs/testing.md](docs/testing.md).

`pnpm build:local` builds the app, signs it and installs it as `/Applications/Kuroko.app`. It needs an Apple Development certificate in your keychain, which Xcode makes under Settings > Accounts > Manage Certificates, and it refuses to run while Kuroko is running.

### The command line

`pnpm kuroko <command>` talks to the core that is running on a data folder, or starts one for the length of the command. `--home <dir>` names the data folder. Without it the commands use the folder the `KUROKO_HOME` variable names, which has to be an absolute path, or the development folder, `~/Library/Application Support/Kuroko-dev`, when that variable is not set. So they use the installed app's folder only when the flag or the variable names it. A data folder has one core, and `pnpm dev` uses the same folder as the commands unless told otherwise. While the app runs from the source tree, the commands talk to the app's core, and `pnpm kuroko serve` exits with 1; while `pnpm kuroko serve` runs there, the app's core cannot start. A command exits with 0 when it worked and with 1 when it failed. It exits with 2, and prints its usage, when its command line is not understood: an unknown command or option, a missing argument, or a value that does not fit its setting. Ctrl-C ends a command once the core it had started has stopped, with exit status 130, so an interrupted replay leaves no meeting behind that was not to be kept; SIGTERM does the same with status 143. `serve` differs: either signal stops its core, and it then exits with 0.

```bash
pnpm kuroko seed fixtures/workspaces/small          # load the made-up sample workspace as a source
pnpm kuroko search "who owns the billing migration"  # search it; --limit <n>, --source <name> and --json refine the answer
pnpm kuroko ask "what is the status of ENG-101"      # answer a question from it, with sources; --json prints the answer as JSON
pnpm kuroko ask --meeting <id>                       # answer what the other side said last in a meeting; a question may come with it
pnpm kuroko usage                                    # what the model calls used, by day and by role; --json prints it as JSON
pnpm kuroko sources                                  # list the connected sources and what each holds
pnpm kuroko rebuild index                            # derive the search index again from the event log, in place
pnpm kuroko settings                                 # every setting the core keeps; --json prints them as JSON
pnpm kuroko settings set answer.notes "I lead QA"    # change one setting; the value is JSON, or text that is not
pnpm kuroko secrets                                  # which keys the core holds, never the keys themselves
pnpm kuroko replay fixtures/sessions/cutover-check-in.jsonl --keep  # play a recorded meeting through a session, and keep it
pnpm kuroko meetings                                 # list the meetings the core keeps; --json prints them as JSON
pnpm kuroko meetings show <id>                       # print a meeting's lines in the order they were spoken
pnpm kuroko meetings delete <id>                     # erase a meeting, from the search too
pnpm kuroko status                                   # the core's health, its background work, its session and its sources
pnpm kuroko serve --dev                              # run the core in the foreground; --dev also serves the development methods
```

`seed` uses a development method, which a core serves only when it was started for development: the commands' own core is, and so are `kuroko serve --dev` and the core of the app when the app runs from the source tree. The core of an installed app never is. It exits with 1 when the folder holds lines that are not events, and says so when it left events dated after now for a later seed.

`search` prints each hit with the legs of the search that found it: `exact` for a key the query names, such as ENG-101, `keyword` for its words and `vector` for its meaning. Its last line says whether search by meaning took part, and whether it could reach every chunk.

`ask` prints the lines of the answer as they arrive, then each source by its number with its title, source, date and link, and how long the answer took. With `--meeting <id>` the question is asked in that meeting, whose id `meetings` lists: its last lines go to the model as context. With `--meeting` and no question, the core takes the last thing the other side said there as the question, and the command prints that question first; it exits with 1 when the other side said nothing in the meeting's last two minutes. When nothing is recorded it says why, and it says so when the answer rested on keyword search alone. It exits with 0 for an answer that ends as not recorded or cancelled, and with 1 for one that failed: with no model key set, it names the keys that are not set. It also exits with 1 when the core refuses the question, as for an id no meeting has.

`status` also says whether a model that answers and a model that embeds are set up, and how many chunks have their vector and how many wait for one.

`replay` plays a recording: a file of JSON lines, each `{ atMs, kind, channel, text, startMs, endMs }`, where `kind` is `partial`, `final` or `turnEnd`, and the times are whole milliseconds from the start of the recording, `startMs` and `endMs` a day at the most. It needs no key, because the words are already in the file. Each event is sent when the recording says it was, so a recording of a minute takes a minute, and the command prints every line as the core stores it. With `--fast` every event is sent at once. That leaves the echo filter no time to release the microphone's lines, so they are all stored after the other side's, when the session finishes; they are numbered in the order they were spoken all the same, and `meetings show` prints them in it. Without `--keep` the meeting is erased when the replay ends. A meeting that is kept is cut into chunks in the background, so a search may take a moment to find it; `status` shows the jobs still waiting. If the core a replay plays into stops on the way, the replay stops with it: it exits with 1 and says how far it came and what became of the meeting. It is not played again in another core, since its first lines would then be stored twice.

`settings` shows what the core keeps in its database: the background notes an answer may draw on, the speech-to-text provider, the addresses to use in place of the speech-to-text providers' own, and the three settings for the models. `settings set` changes one, and its value is JSON: `settings set stt.provider deepgram`, or `settings set stt.provider null` to leave the choice to the keys again. The command line has no way to type a key. Without the app, a core takes its keys from the environment of whatever starts it, a command's own core included: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ASSEMBLYAI_API_KEY` and `DEEPGRAM_API_KEY`. White space around a variable's value is dropped. A variable that then holds nothing, or not what a key can be, counts as not set. A key is 1 to 500 characters on one line, each of them a visible character of ASCII, a space or a tab: it is sent in a header of every request, which holds nothing else. So a key that was pasted with an invisible character in it, or copied from where it is shown masked, is not taken. The core refuses such a key from the app as well.

### The evaluation

`pnpm eval fixtures` writes the sample workspace again from its generator in `packages/evals`; with `--check` it changes nothing and fails if the files differ.

`pnpm eval retrieval` loads the sample workspace into a test core, asks every question of its `questions.json` that has an answer, ten of the twelve, through search in the question's own words, and prints how much of the evidence the first five and ten hits held and the mean reciprocal rank, for keyword search, for search by meaning and for both. The two questions that have no answer are not asked: the result only counts them. It calls no model: its vectors are made from word hashes, so its numbers say how the search behaves, not how a real embedding model would do. The result is kept in `packages/evals/results/retrieval-small.json`. `packages/evals/gates.json` gives each of those numbers a floor, and `pnpm check` fails when one falls below its floor, or when the kept result is no longer what the suite measures.

The sample workspace is smaller than a search is deep. The first pass of a search by meaning keeps a hundred chunks and each leg brings fifty hits to the fusion, and the workspace has 33 chunks. So no number of the suite moves for a change to the first pass. In the search by all legs every hit of keyword search counts as found by meaning too, so that search's numbers say how the fusion orders what keyword search found, and not what fusing two searches that each found some chunks is worth. The result lists what its workspace cannot show for that reason, as `cannotShow`, and the floors guard its numbers as they are. A larger workspace is not in the repository yet.

`pnpm eval bench-search` times keyword search, search by meaning and both together over a temporary database of 300,000 made-up chunks, and keeps the result in `packages/evals/results/bench-search.json`. It takes several minutes. Its questions are four words drawn as a text's are, from all but as many of the commonest as keyword search has stop words, so they hold the common words a real question keeps. Its vectors are made up and lie in tight clusters, which the first pass of a search by meaning cannot miss: the recall it reports shows that the two passes work together, and not what the first drops on a real embedding model's vectors, which nothing measures yet. A test runs the benchmark at 2,000 chunks and holds that recall to what the two passes reach there, so a first pass that keeps too few chunks fails it. With `--chunks <n>` the benchmark runs at another size, and a smaller one is quicker. A run at any size overwrites the kept result, and no test reads that file: `pnpm check` does not notice a result of 300,000 chunks that a smaller run replaced.

## Documentation

- [docs/architecture.md](docs/architecture.md): how Kuroko is put together and why.
- [docs/using-kuroko.md](docs/using-kuroko.md): what the app does today, in detail.
- [docs/core.md](docs/core.md) and [docs/desktop.md](docs/desktop.md): how the core and the desktop app are built.
- [docs/testing.md](docs/testing.md): what the tests of the whole app cover.
- [CLAUDE.md](CLAUDE.md): the rules the code follows, and the steps for adding a protocol method, a model provider or a speech-to-text provider.

## Licence

[Apache-2.0](LICENSE)
