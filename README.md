# Kuroko

Kuroko is an open-source meeting copilot for software teams that runs on your own Mac. It listens to a meeting through your Mac's audio. When you ask, and only then, it shows a short answer with its sources, or says the answer isn't recorded. No bot joins the call.

The name comes from kabuki's kuroko, the black-clad stagehands who help actors in plain sight and are, by convention, invisible.

## Status: early

What works today:

- **Meetings.** Listen sends your microphone and what your Mac plays to a speech-to-text provider on your own key (Deepgram or AssemblyAI), and shows the transcript. Key terms, off until switched on in Settings, also send it your own terms and your sources' names. A meeting you keep can be searched later, and one you do not is erased when it ends. Suggestions, off until switched on, offer an answer to the other side's question.
- **Answers.** A question you type is answered from what Kuroko's sources hold, on your own model key (OpenAI or Anthropic), each line with its sources. A second, small model then checks each line a model wrote from your sources, which reads Confirmed or Not confirmed. A plain question about an issue's owner, state or due date is answered from its tracker's record with no model, marked From the record. When the first search cannot answer a question you asked, Kuroko searches further by itself, on an OpenAI model. While Kuroko listens, the Answer button answers the last thing the other side said. A question about your screen is answered from a picture of it.
- **Your data.** A daily backup, made anew soon after a deletion and kept out of Time Machine, and a cap of $5 in any 24 hours on what Kuroko spends by itself.
- **Sources.** The meetings you keep; a folder of Markdown, text and PDF files that you add in Settings (not yet tried in the installed app); Linear and GitHub, connected in Settings, Sources, with a key or token that can only read; and, for development, a made-up sample workspace.

Not built yet: Slack's live events, facts from what people write and say, and answers that take several searches on Anthropic's models.

Only OpenAI's answers and embeddings and Deepgram's speech-to-text have been run by hand against the real services. Anthropic, AssemblyAI and the connectors to [Linear](docs/setup/linear.md) and [GitHub](docs/setup/github.md) are written from the services' documentation, and neither connector has read a real workspace or repository. Slack's connector polls the conversations chosen, and has read no real workspace either ([docs/setup/slack.md](docs/setup/slack.md)). Notion's is written too, from Notion's reference, and Settings connects it, but it has read no real workspace ([docs/setup/notion.md](docs/setup/notion.md)).

## How it works

- **One Mac, one user, your own keys.** Answers a model writes, embeddings and speech-to-text are cloud APIs you configure, and no AI model runs on your Mac. Everything Kuroko stores stays there, with no Kuroko server and no telemetry.
- **Three parts.** The windows draw and capture audio; the app's main process keeps the windows, the macOS permissions and your keys, sealed with the Keychain; a separate process, the core, holds what Kuroko knows and answers. The two processes talk over a private socket, with no network port.

## Run it

You need an Apple Silicon Mac, Node 24 and [pnpm](https://pnpm.io) 11.

```bash
pnpm install
pnpm dev            # run the app from the source tree
pnpm build:local    # or build, sign and install /Applications/Kuroko.app
```

`pnpm build:local` needs an Apple Development certificate, which Xcode makes under Settings > Accounts > Manage Certificates.

Open Settings from Kuroko's menu bar icon, paste one key for answers and one for speech-to-text, then press Listen or type a question. For something to answer from, connect a source or load the sample workspace:

```bash
pnpm kuroko seed fixtures/workspaces/small
pnpm kuroko ask "what is the status of ENG-101"
```

These use the development data folder, as `pnpm dev` does, and `ask` answers this question from the issue's record with no model key: [docs/command-line.md](docs/command-line.md) says how to give it a key or another folder.

## Development

```bash
pnpm check    # lint, format check, typecheck and every unit test: run it before every commit
pnpm e2e      # build the app and run the tests of the whole app under Playwright
pnpm format   # rewrite files to the formatter's style
```

`pnpm e2e` uses a temporary data folder and a stand-in for the Keychain, never yours. Run it with the screen unlocked and in use, or the tests that need the focus or the microphone skip themselves.

Work is branched from `dev` and merged back into it. `dev` goes to `main` only for a release.

## Layout

- `apps/desktop`: the Electron app. It started as [meetingly-ai](https://github.com/iskandaryv/meetingly-ai) 1.2.8 under Apache-2.0; see [NOTICE](NOTICE).
- `packages/core`: the core and the `kuroko` command line, with no window and no Electron code.
- `packages/protocol`: the contract the core and its clients speak.
- `packages/evals`: the sample workspace's generator, a retrieval suite, a search benchmark, labelled lines scoring the model that checks a line, and the commands that record a source's responses.
- `fixtures`: made-up test data: a project's history at an invented company, recorded meetings of its people, and the recorded responses connectors are tested on.

## The research question

When a team's facts change (a task gets a new owner, a decision is reversed), does a timeline that tracks when each fact was true make answers more correct and less stale than hybrid retrieval (RAG) over the same data? It is to be tested on synthetic project histories with known answers. The timeline holds what a tracker's record says, which answers read. Nothing yet compares the two or scores answers.

The work is a final project for COMS E6998-007 at Columbia University, Fall 2026.

## Documentation

- [docs/using-kuroko.md](docs/using-kuroko.md): what the app does today.
- [docs/command-line.md](docs/command-line.md): the `kuroko` command line and the evaluation's commands.
- [docs/architecture.md](docs/architecture.md): how Kuroko is put together and why.
- [docs/core.md](docs/core.md) and [docs/desktop.md](docs/desktop.md): how the core and the app are built.
- [docs/testing.md](docs/testing.md): what the tests of the whole app cover.
- [CLAUDE.md](CLAUDE.md): the rules the code follows.

## Licence

[Apache-2.0](LICENSE)
