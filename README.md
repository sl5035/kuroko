# Kuroko

Kuroko is an open-source meeting copilot for software teams that runs on your own Mac. It listens to a meeting through your Mac's audio. When a question comes up, it shows a short answer with sources from your team's Slack, GitHub, Linear, documents and past meetings, or says the answer isn't recorded.

No bot joins the call: Kuroko sits beside it on your screen. The name comes from kabuki's kuroko, the black-clad stagehands who help actors in plain sight and are, by convention, invisible.

**Status: early.** The desktop app answers typed questions and questions about your screen. It cannot listen to a call yet, because it has no speech-to-text engine. The core that reads a team's sources and answers with citations is being built in this repository: so far it can load a made-up sample workspace and search it by keyword. The app starts the core and keeps it running, but does not use it for answers yet. Nothing here connects to a real workspace yet.

## How it works

- **One Mac, one user, your own keys.** Answers, embeddings and speech-to-text are cloud APIs you configure. Everything Kuroko stores stays on your Mac. There is no Kuroko server and no telemetry.
- **Project memory.** Connector events go into an append-only log. From the log, Kuroko builds a search index and a timeline of facts that records when each fact was true and what replaced it.
- **Cite or abstain.** An answer shows its sources, or says the answer isn't recorded.

## Layout

- `apps/desktop`: the Electron app. It started as [meetingly-ai](https://github.com/iskandaryv/meetingly-ai) 1.2.8 under Apache-2.0; see [NOTICE](NOTICE).
- `packages/core`: the core, a process of its own with no window and no Electron code, and the `kuroko` command line. Everything Kuroko stores and all of its work are moving there.
- `packages/protocol`: the contract the core and its clients speak over a private socket.
- `packages/evals`: the evaluation code. So far it holds the generator of the sample workspace.
- `fixtures`: made-up test data. `fixtures/workspaces/small` is one project's history at an invented company.

## The app and its core

The app starts the core when it starts and stops it when it quits. The two talk over a socket inside Kuroko's data folder, which only your user can reach. There is no network port. The app uses no core but the one it started: a core says which process it runs in, and the app checks that against the process it started.

- **The data folder** is `~/Library/Application Support/Kuroko` for the installed app, and `Kuroko-dev` beside it for a run from the source tree.
- **Each keeps a log there:** `logs/shell.log` is the app's and `logs/core.log` is the core's.
- **The core's settings are in its database there.** A key the core is handed stays in its memory: the core writes none to disk, and tells a window whether a key is set, never the key.
- **If the core stops by itself, the app starts it again:** after 1 second, then 2, then 5, then 10. If it stops five times within two minutes, the app leaves it stopped. Kuroko's menu in the menu bar then says so and offers to open the logs. Quit Kuroko and start it again to have another try.
- **A core has 120 seconds to become ready.** That is time enough for it to copy and migrate a large database after an update. One that is still not ready by then is stopped and started again, and counts as one that stopped by itself. The time it was waited for does not count toward the two minutes, so a core that is not ready in time at five starts in a row is left stopped as well.
- **Settings shows what the core is doing.** Open Settings from Kuroko's menu in the menu bar, or with the gear on the toolbar. Its Diagnostics section says whether the core is running, why it is being started again when it is, and what to do once it has been left stopped. While the core runs, it also shows the core's version and uptime, the version of the database's schema, whether search by meaning is available, and how late the core's event loop is running. A button there opens the log folder.

## The research question

When a team's facts change (a task gets a new owner, a decision is reversed), does a timeline that tracks when each fact was true make answers more correct and less stale than hybrid retrieval (RAG) over the same data? This is tested on synthetic project histories with known answers. Each answer is scored on correctness, citations, recognising questions that can't be answered, and latency.

The work is a final project for COMS E6998-007 at Columbia University, Fall 2026.

## Development

You need Node 24 and [pnpm](https://pnpm.io) 11.

```bash
pnpm install
pnpm check
```

`pnpm check` runs the lint, the format check, the typecheck, the check that the sample workspace is what its generator writes, and every test. `pnpm dev` runs the desktop app from the source tree, and `pnpm build` builds it into `apps/desktop/out`. `pnpm e2e` builds it and starts it under Playwright on a temporary data folder.

`pnpm build:local` builds the app, signs it and installs it as `/Applications/Kuroko.app`. It needs an Apple Development certificate in your keychain, which Xcode makes under Settings > Accounts > Manage Certificates, and it refuses to run while Kuroko is running.

### The command line

`pnpm kuroko <command>` talks to the core that is running on a data folder, or starts one for the length of the command. `--home <dir>` names the data folder; without it the commands use a development folder, never the installed app's.

```bash
pnpm kuroko seed fixtures/workspaces/small          # load the made-up sample workspace as a source
pnpm kuroko search "who owns the billing migration"  # search it; --limit <n>, --source <name> and --json refine the answer
pnpm kuroko sources                                  # list the connected sources and what each holds
pnpm kuroko rebuild index                            # derive the search index again from the event log, in place
pnpm kuroko settings                                 # every setting the core keeps; --json prints them as JSON
pnpm kuroko settings set answer.notes "I lead QA"    # change one setting; the value is JSON, or text that is not
pnpm kuroko secrets                                  # which keys the core holds, never the keys themselves
pnpm kuroko status                                   # the core's health, its background work and its sources
pnpm kuroko serve --dev                              # run the core in the foreground; --dev also serves the development methods
```

`seed` uses a development method, which a core serves only when it was started for development: the commands' own core is, and so is `kuroko serve --dev`. It exits with 1 when the folder holds lines that are not events, and says so when it left events dated after now for a later seed.

`settings` shows what the core keeps in its database, so far the background notes an answer may draw on, and `settings set` changes one. The command line has no way to type a key. Without the app, a core takes its keys from the environment of whatever starts it, a command's own core included: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ASSEMBLYAI_API_KEY` and `DEEPGRAM_API_KEY`. White space around a variable's value is dropped. A variable that then holds nothing, or not what a key can be (1 to 500 characters on one line), counts as not set.

`pnpm eval fixtures` writes the sample workspace again from its generator in `packages/evals`; with `--check` it changes nothing and fails if the files differ.

## Licence

[Apache-2.0](LICENSE)
