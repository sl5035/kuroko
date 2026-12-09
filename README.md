# Kuroko

Kuroko is an open-source meeting copilot for software teams that runs on your own Mac. It listens to a meeting through your Mac's audio. When you ask, it shows a short answer with its sources, or says the answer isn't recorded. No bot joins the call: Kuroko sits beside it on your screen.

The name comes from kabuki's kuroko, the black-clad stagehands who help actors in plain sight and are, by convention, invisible.

## Status: early

What works today:

- **Meetings.** Listen captures your microphone and what your Mac plays, sends each to a speech-to-text provider on your own key (Deepgram or AssemblyAI), and shows the transcript. A meeting you keep can be searched afterwards; one you do not keep is erased when it ends.
- **Answers.** A question you type is answered from what Kuroko's sources hold, on your own model key (OpenAI or Anthropic), or, when it asks only who owns an issue, its state or its due date, from the issue's own record with no key. Each line shows the sources it rests on, or the answer says that it is not recorded. While Kuroko listens, the Answer button answers the last thing the other side said. A question about your screen is answered from a picture of it. Nothing is answered unless you ask.
- **Sources.** The meetings you keep; Linear and GitHub, which you connect in Settings, Sources, with a key or token that can only read; and, for development, a made-up sample workspace.

Not built yet: the connectors to Slack and documents, a timeline of facts beyond what a tracker records of each issue, answers that take several searches, and noticing a question by itself. Linear's connector and GitHub's are written from the services' documentation, and neither has read a real workspace or repository ([docs/setup/linear.md](docs/setup/linear.md), [docs/setup/github.md](docs/setup/github.md)).

The OpenAI and Deepgram paths have been run by hand against the real services. The Anthropic and AssemblyAI paths have not: they are written from the providers' documentation. No automated test uses a real key.

## How it works

- **One Mac, one user, your own keys.** Answers a model writes, embeddings and speech-to-text are cloud APIs you configure. No AI model runs on your Mac. Everything Kuroko stores stays there: there is no Kuroko server and no telemetry.
- **Three parts.** The windows draw and capture audio. The app's main process keeps the windows, the macOS permissions and a vault for your keys, sealed with the Keychain. A separate process, the core, holds everything Kuroko knows and does the searching and the answering. They talk over a private socket, with no network port.
- **Cite or abstain.** An answer shows its sources, or says the answer isn't recorded.

## Run it

You need an Apple Silicon Mac, Node 24 and [pnpm](https://pnpm.io) 11.

```bash
pnpm install
pnpm dev            # run the app from the source tree
pnpm build:local    # or build, sign and install /Applications/Kuroko.app
```

`pnpm build:local` needs an Apple Development certificate in your keychain, which Xcode makes under Settings > Accounts > Manage Certificates.

Open Settings from Kuroko's menu bar icon and paste one key for answers and one for speech-to-text. Then press Listen, or type a question. To give Kuroko something to answer from, connect Linear or GitHub in Settings, Sources, or load the sample workspace:

```bash
pnpm kuroko seed fixtures/workspaces/small
pnpm kuroko ask "what is the status of ENG-101"
```

These use the development data folder, which is the one `pnpm dev` uses. `ask` answers this question from the issue's own record, with no model key; a question the record does not answer needs one, which it has while the app is running, or when `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` is set. The installed app keeps a data folder of its own: to load the sample workspace there, quit the app first and add `--home "$HOME/Library/Application Support/Kuroko"`.

## Development

```bash
pnpm check    # lint, format check, typecheck and every unit test: run it before every commit
pnpm e2e      # build the app and run the tests of the whole app under Playwright
pnpm format   # rewrite files to the formatter's style
```

`pnpm e2e` uses a temporary data folder and a stand-in for the Keychain, so it never touches yours. Run it with the screen unlocked and in use: behind a lock or a screen saver, the tests that need the focus or the microphone skip themselves.

Work is branched from `dev` and merged back into `dev`. `dev` goes to `main` only for a release.

## Layout

- `apps/desktop`: the Electron app. It started as [meetingly-ai](https://github.com/iskandaryv/meetingly-ai) 1.2.8 under Apache-2.0; see [NOTICE](NOTICE).
- `packages/core`: the core and the `kuroko` command line. It has no window and no Electron code.
- `packages/protocol`: the contract the core and its clients speak.
- `packages/evals`: the evaluation code: the sample workspace's generator, a retrieval suite, a search benchmark, labelled lines that score the model that checks an answer's lines, and the commands that record a source's responses.
- `fixtures`: made-up test data: one project's history at an invented company, a recorded meeting of the same people, and the recorded responses that connectors are tested on.

## The research question

When a team's facts change (a task gets a new owner, a decision is reversed), does a timeline that tracks when each fact was true make answers more correct and less stale than hybrid retrieval (RAG) over the same data? This is to be tested on synthetic project histories with known answers. The timeline holds what a tracker's own record says. An answer reads it for a plain question about one issue's owner, state or due date, and the answer model is sent the record of each issue its excerpts name. Nothing yet compares the two, and the evaluation measures search alone.

The work is a final project for COMS E6998-007 at Columbia University, Fall 2026.

## Documentation

- [docs/using-kuroko.md](docs/using-kuroko.md): what the app does today, in detail.
- [docs/command-line.md](docs/command-line.md): the `kuroko` command line and the evaluation's commands.
- [docs/architecture.md](docs/architecture.md): how Kuroko is put together and why.
- [docs/core.md](docs/core.md) and [docs/desktop.md](docs/desktop.md): how the core and the desktop app are built.
- [docs/testing.md](docs/testing.md): what the tests of the whole app cover.
- [CLAUDE.md](CLAUDE.md): the rules the code follows.

## Licence

[Apache-2.0](LICENSE)
