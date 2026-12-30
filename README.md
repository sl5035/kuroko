<p align="center"><img src="apps/desktop/resources/icon-1024.png" width="112" alt="Kuroko's icon"></p>

# Kuroko

![CI](https://github.com/sl5035/kuroko/actions/workflows/ci.yml/badge.svg) ![Mac](https://github.com/sl5035/kuroko/actions/workflows/mac.yml/badge.svg) ![Licence](https://img.shields.io/github/license/sl5035/kuroko) ![Release](https://img.shields.io/github/v/release/sl5035/kuroko)

Kuroko is an open-source meeting copilot for software teams that runs on your own Mac. It listens to a meeting through your Mac's audio. When you ask, and only then, it shows a short answer, each line marked with what it rests on, or says a fact about your team isn't recorded. No bot joins the call.

The name comes from kabuki's kuroko, the black-clad stagehands who help actors in plain sight and are, by convention, invisible.

<p align="center"><img src="docs/images/answer-demo.gif" width="560" alt="The panel answers a question about the made-up sample workspace: it searches, writes the answer, checks each line and marks it Confirmed, under an earlier answer From the record"></p>

The pictures show the real interface with made-up data from the sample workspace. The animation plays an answer's steps at a set pace.

## Status: early

What works today:

- **Meetings.** Listen sends your microphone and what your Mac plays to a speech-to-text provider on your own key (Deepgram or AssemblyAI), and shows the transcript. Key terms, off until switched on in Settings, also send it your own terms and your sources' names. A meeting you keep can be searched later, and one you do not is erased when it ends. Suggestions, off until switched on, offer an answer to the other side's question. With Google's calendar connected, a cue marks a meeting a minute before it starts and a brief tells its answers who is in it, each off until switched on.
- **Answers.** A question you type is answered from your sources, the meeting or general knowledge, on your own model key (OpenAI or Anthropic). A second, small model marks each line a model wrote from your sources Confirmed or Not confirmed. A plain question about an issue's owner, state or due date is answered from its tracker's record with no model. When the first reply falls short, Kuroko searches further on an OpenAI model. A question about how your software works can be answered from the code of your GitHub repositories, with the file and the lines, once you switch that on. While Kuroko listens, the Answer button answers the last thing the other side said. A question about your screen is answered from a picture of it.
- **Your data.** A daily backup, made anew soon after a deletion and kept out of Time Machine, and a cap of $5 in any 24 hours on what Kuroko spends by itself.
- **Sources.** The meetings you keep. A folder of Markdown, text and PDF files (not yet tried in the installed app), Linear, GitHub, Slack, Notion and Google's calendar, connected in Settings. For development, a made-up sample workspace.

<p align="center"><img src="docs/images/meeting.png" alt="A made-up meeting: its transcript beside the answer to the other side's last question"></p>

Not built yet: Slack's live events, Google's documents, and searching further on Anthropic's models.

Only OpenAI's answers and embeddings, Deepgram's speech-to-text and Slack's connector, on a real workspace, have been run by hand against the real services. Anthropic, AssemblyAI and the other connectors to services are written from their documentation, and none has been run against its service: [docs/setup](docs/setup) has a page for each source.

## How it works

- **One Mac, one user, your own keys.** Answers a model writes, embeddings and speech-to-text are cloud APIs you configure, and no AI model runs on your Mac. Everything Kuroko stores stays there, with no Kuroko server and no telemetry.
- **Three parts.** The windows draw and capture audio; the app's main process keeps the windows, the macOS permissions and your keys, sealed with the Keychain; a separate process, the core, holds what Kuroko knows and answers. The two processes talk over a private socket, with no network port.

## Run it

You need an Apple Silicon Mac on macOS 13 or newer, Node 24 and [pnpm](https://pnpm.io) 11.

```bash
pnpm install
pnpm dev            # run the app from the source tree
pnpm build:local    # or build, sign and install /Applications/Kuroko.app
```

`pnpm build:local` needs an Apple Development certificate, which Xcode makes under Settings > Accounts > Manage Certificates.

Or download the disk image of a [release](https://github.com/sl5035/kuroko/releases), made at every push to `main`. The first time, macOS refuses to open it: allow it under System Settings > Privacy & Security.

The first time it starts, Kuroko opens a setup guide: save one key for answers and one for speech-to-text ([how to get them](docs/setup/keys.md)), let it hear your microphone and your Mac, then press Listen or type a question. The guide opens again from Kuroko's menu bar icon. For something to answer from, connect a source in the guide or in Settings, or load the sample workspace as below.

<p align="center"><img src="docs/images/settings-sources.png" width="560" alt="Settings, Sources, with a made-up Linear account"></p>

## Try it without a Mac or keys

The command line and the tests need no Mac: CI runs `pnpm check` on Linux.

```bash
git clone https://github.com/sl5035/kuroko.git
cd kuroko
pnpm install
pnpm check
pnpm kuroko seed fixtures/workspaces/small
pnpm kuroko ask "what is the status of ENG-101"
```

The output of `ask` begins:

```text
ENG-101 is In Review (since 2026-11-03; was In Progress) [1]
checks:
  line 1: confirmed (record)
```

None of it needs a key: `seed` loads the made-up sample workspace into the development data folder, which `pnpm dev` uses, and `ask` answers from the issue's record. [course/README.md](course/README.md#check-the-results-without-keys) says how to check the study's results without keys.

## Troubleshooting

[Installing and starting](docs/using-kuroko.md#installing-and-starting), [while Kuroko runs](docs/using-kuroko.md#while-kuroko-runs) and [the experiments](course/timeline-comparison.md#troubleshooting).

## Development

```bash
pnpm check    # lint, format check, typecheck and every unit test: run it before every commit
pnpm e2e      # build the app and run the tests of the whole app under Playwright
pnpm coverage # every unit test, and how much of the source they reach
pnpm format   # rewrite files to the formatter's style
```

`pnpm e2e` uses a temporary data folder and a stand-in for the Keychain, never yours.

The unit tests reach 92% of the source's lines and 88% of its branches (`pnpm coverage`, 2026-12-14). Every folder of the core is at 95% or more, but for the two files a process starts from. The windows' React code is at 45%: the tests of the whole app cover it instead.

Work is branched from `dev` and merged back into it. `dev` goes to `main` only for a release.

## Layout

- `apps/desktop`: the Electron app. It started as [meetingly-ai](https://github.com/iskandaryv/meetingly-ai) 1.2.8 under Apache-2.0; see [NOTICE](NOTICE).
- `packages/core`: the core and the `kuroko` command line, with no window and no Electron code.
- `packages/protocol`: the contract the core and its clients speak.
- `packages/evals`: the sample workspace's generator, the retrieval suite, benchmarks, scorers and the recorder's commands.
- `fixtures`: made-up test data: a project's history at an invented company, recorded meetings of its people, and the written responses connectors are tested on.

## The research question

When a team's facts change (a task gets a new owner, a decision is reversed), what keeps answers correct? A timeline of facts a model read from what people write and say did not beat hybrid retrieval (RAG) over the same data. Notes did: a small model writes down once what each chunk settles, search ranks chunks by those notes, and the answer reads up to 12,000 characters of the chunks themselves, each line with the day it was first written. On 20 made-up team workspaces no run had seen, the app answered 90.8% of the questions the comparison is decided on, against 35.1% before. The timeline now holds only what a tracker's record says. [course/](course/) holds the studies, their results and the report.

The work is a final project for COMS E6998-007 at Columbia University, Fall 2026.

## Documentation

- [docs/using-kuroko.md](docs/using-kuroko.md): what the app does today.
- [docs/command-line.md](docs/command-line.md): the `kuroko` command line and the evaluation's commands.
- [docs/architecture.md](docs/architecture.md): how Kuroko is put together and why, and its measured [performance](docs/architecture.md#performance).
- [docs/core.md](docs/core.md) and [docs/desktop.md](docs/desktop.md): how the core and the app are built.
- [docs/testing.md](docs/testing.md): what the tests of the whole app cover.
- [CLAUDE.md](CLAUDE.md): the rules the code follows.

## Licence

[Apache-2.0](LICENSE)
