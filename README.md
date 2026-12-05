# Kuroko

Kuroko is an open-source meeting copilot for software teams that runs on your own Mac. It listens to a meeting through your Mac's audio. When a question comes up, it shows a short answer with sources from your team's Slack, GitHub, Linear, documents and past meetings, or says the answer isn't recorded.

No bot joins the call: Kuroko sits beside it on your screen. The name comes from kabuki's kuroko, the black-clad stagehands who help actors in plain sight and are, by convention, invisible.

**Status: early.** The desktop app answers typed questions and questions about your screen. It runs a meeting through the core: Listen starts one there, the app captures your microphone and what your Mac plays in a window that is never shown, sends both to the core, and shows the transcript the core keeps. It cannot listen to a real call yet all the same. The core needs a speech-to-text key, and the app has no way to hand it one yet, so Listen says that the key is missing and offers to open Settings, which has no place for a key yet. An answer is also given without the meeting for now: the app's own answer code no longer sees what is said in one, so a typed question gets no context from the transcript and no question heard in a meeting is answered unasked, until answers move to the core as well. The core that reads a team's sources and answers with citations is being built in this repository. So far it can load a made-up sample workspace and search it by keyword, and it can hold a meeting: it takes the two channels of a call's audio over its socket, sends each to AssemblyAI or Deepgram on your own key, stores every finished line as it arrives, and lets a meeting you keep be searched like any other source. The two speech-to-text clients are written from the providers' documentation and have not been run against the providers yet. The app starts the core and keeps it running, and uses it for meetings but not for answers yet. Nothing here connects to a real workspace yet.

## How it works

- **One Mac, one user, your own keys.** Answers, embeddings and speech-to-text are cloud APIs you configure. Everything Kuroko stores stays on your Mac. There is no Kuroko server and no telemetry.
- **Project memory.** Connector events go into an append-only log. From the log, Kuroko builds a search index and a timeline of facts that records when each fact was true and what replaced it.
- **Cite or abstain.** An answer shows its sources, or says the answer isn't recorded.

## Layout

- `apps/desktop`: the Electron app. It started as [meetingly-ai](https://github.com/iskandaryv/meetingly-ai) 1.2.8 under Apache-2.0; see [NOTICE](NOTICE).
- `packages/core`: the core, a process of its own with no window and no Electron code, and the `kuroko` command line. Everything Kuroko stores and all of its work are moving there.
- `packages/protocol`: the contract the core and its clients speak over a private socket.
- `packages/evals`: the evaluation code. So far it holds the generator of the sample workspace.
- `fixtures`: made-up test data. `fixtures/workspaces/small` is one project's history at an invented company, and `fixtures/sessions` holds a recorded meeting of the same people.

## The app and its core

The app starts the core when it starts and stops it when it quits. The two talk over a socket inside Kuroko's data folder, which only your user can reach. There is no network port. The app uses no core but the one it started: a core says which process it runs in, and the app checks that against the process it started.

- **The data folder** is `~/Library/Application Support/Kuroko` for the installed app, and `Kuroko-dev` beside it for a run from the source tree.
- **Each keeps a log there:** `logs/shell.log` is the app's and `logs/core.log` is the core's.
- **The core's settings are in its database there.** A key the core is handed stays in its memory: the core writes none to disk, and tells a window whether a key is set, never the key.
- **If the core stops by itself, the app starts it again:** after 1 second, then 2, then 5, then 10. If it stops five times within two minutes, the app leaves it stopped. Kuroko's menu in the menu bar then says so and offers to open the logs. Quit Kuroko and start it again to have another try.
- **A core has 120 seconds to become ready.** That is time enough for it to copy and migrate a large database after an update. One that is still not ready by then is stopped and started again, and counts as one that stopped by itself. The time it was waited for does not count toward the two minutes, so a core that is not ready in time at five starts in a row is left stopped as well.
- **Settings shows what the core is doing.** Open Settings from Kuroko's menu in the menu bar, or with the gear on the toolbar. Its Diagnostics section says whether the core is running, why it is being started again when it is, and what to do once it has been left stopped. While the core runs, it also shows the core's version and uptime, the version of the database's schema, whether search by meaning is available, and how late the core's event loop is running. While audio is being captured, it shows for the microphone and for system audio how many frames have been passed on, up to which sample and with how many gaps, and how often the window that captures had to be made again. A button there opens the log folder.
- **The toolbar and the panel show the meeting the core has.** While a meeting runs, the toolbar shows its clock with Pause or Resume, Stop and Discard, because the core says that one runs. The panel's Transcript tab shows its lines as they come: You for your microphone, Them for what your Mac plays. Words still being said are shown dimmed, and the finished line takes their place. A line your microphone only picked up from the speakers is left out. The tab follows the newest line unless you have scrolled up. A panel that is opened in the middle of a meeting asks the core for the lines so far, and shows each line once.
- **A meeting can be started so that it is not kept.** Turn on Don't keep beside Listen: the next meeting is used live and then erased, and nothing of it can be searched later. The toolbar marks such a meeting as not kept while it runs. Among the windows, only the toolbar's Listen starts a meeting.
- **Settings lists your meetings.** Its Meetings section lists the meetings that are over, by day, each with the time it began, its title, how long it ran and how many lines it holds. Open one to read every line the core keeps of it; a line your microphone only picked up from the speakers is marked as an echo. Deleting a meeting asks first, and says what it erases: the meeting's lines, from the database and from search. It also says that a backup of the database made before an update can still hold them, and how to erase them there.
- **Kuroko listens on the default microphone.** No window on screen may use a device, so none can list the microphones by name, and there is nowhere to pick another one yet. If the default input is a Bluetooth headset, Kuroko uses the built-in microphone instead. A microphone that was picked in an earlier build is still the one used, and the source menu of the Transcript tab goes back from it to the default one. The microphone and what your Mac plays are opened side by side, and a meeting listens on whichever has opened. When one of them has not opened after five seconds, the toolbar and the Transcript tab say that it is still waited for, and what to do. When one of them stops in the middle of a meeting and cannot be opened again, they say so: pausing and resuming the meeting tries it again.
- **A meeting outlives a core that stops.** If the core stops in the middle of a meeting, the app goes on capturing and keeps the last five seconds of each channel in memory. When the core is running again, the app has it carry the same meeting on and sends it those seconds first. A meeting that was not to be kept went with the core, so another one begins in its place. While the app waits for the core, the toolbar goes on showing the meeting, and Stop ends it there. If the app has given up on the core, the meeting ends, and the toolbar says so and that its lines so far are saved. Of a meeting that was not to be kept it says instead when what was stored of it is erased: only the core erases that, so it is there until the core next starts, and the toolbar says to quit Kuroko and start it again. A core that runs but answers nothing gives the app no such sign. When it has not answered a Pause, a Stop or a Discard within 15 seconds, the meeting ends in the app, which lets go of the microphone, and the toolbar says so. A Listen it has not answered in that time is given up, and if the core begins that meeting after all, the app has it erased. When the audio capture ends by itself, the meeting is paused. Should the core refuse that pause, the toolbar says that nothing is heard, and the app asks again every five seconds. Quitting Kuroko in a meeting finishes the meeting first.

## Meetings in the core

The core holds one meeting session at a time. A client starts it, sends it audio or the words it heard itself, and finishes it.

- **Audio has two channels, and the channel is the speaker.** The microphone is you; system audio is everyone else. Each channel goes to the speech-to-text provider as a stream of its own. Audio is sent on and dropped: none of it is stored or logged.
- **The provider is yours to choose.** The setting `stt.provider` names `assemblyai` or `deepgram`. Left at `null`, the core uses whichever it holds a key for, AssemblyAI first. It never falls back to a provider you did not choose: with no key for the one you named, a session that takes audio is refused and the refusal names the key to set. `stt.endpoints` gives an address to use in place of a provider's own, for a proxy or a test server. It takes `wss://` addresses, and `ws://` only for this Mac, and none with a `#` in it. No window can change it, since it decides where your audio goes: the app's own process and the command line can.
- **A transcript is kept in the core's database**, in the data folder under `db/`. Each line is stored before any client is told that it is final, so a crash loses nothing a client was shown as finished. A line of the other side is stored the moment it is final. A line of the microphone waits a second first, for the echo filter, and a crash in that second loses it: when the microphone only picked up the other side from your speakers, the line is stored marked as an echo and kept out of search. A line of one or two words is never taken for an echo, so a short answer of your own is kept. The wait is longer for a few seconds after the other side's stream had to be opened again, until that stream has caught up with what was said. Lines are numbered in the order they were said, so an answer follows its question even when it was stored first.
- **A stream that fails loses as little as it can.** It is opened again after a short wait and sent the channel's last five seconds again. What it had said of a sentence that was still going on is stored as far as the new stream will not hear it again, and the rest too if the new stream ends before it has said that part as a finished line. A provider that takes the audio and says nothing for five seconds has failed too. A channel that fails five times in a minute pauses the session with a notice. A stream keeps the audio it is sent while its connection is made, five seconds of it at the most. When older audio had to go, the core logs how much, and tells the client of a gap on that channel unless the stream was opened in place of one that had failed, which the client was told of already.
- **A stream is not left open for nothing, and a line is not held back.** A provider bills a stream while it is open, so pausing or finishing closes the streams. AssemblyAI would keep one that nobody ends for up to three hours: it is asked to end a stream it has been sent nothing for 30 seconds, which is what happens to the streams of a Mac that goes to sleep in a meeting. Deepgram is asked to give each line the moment it is final, so a number or a date at the end of a line can come as it was heard instead of formatted.
- **A meeting you keep can be searched.** Its lines also go into the event log, under a source of their own named `meetings`, and are cut into chunks like any other source's text. A line the log could not take when it was stored, as on a disk that is full, is taken a minute later, and tried again until it is in.
- **A meeting you do not keep is used live and then erased.** Started with `keep: false`, its lines are held while it runs, so that a client can read them, and they never enter the event log or the search. When the session finishes, when the client that started it goes away, when the core stops, or when it next starts after a crash, the meeting and its lines are deleted. A core that starts after an update deletes them before it copies the database for its backup, so no backup holds them.
- **Deleting a meeting is real.** Discarding a session or deleting a meeting removes its rows and takes its lines out of the event log, the chunks and the search index before the call is answered: nothing of it is left for the background work to finish, which a core that stops would leave undone. The log keeps a row saying a line existed and nothing of what it said. A backup can outlast this: before an update changes the database, the core copies it into the data folder under `backups/`, and keeps the three newest copies. A copy that was made while a kept meeting was in the database still holds its lines after the meeting is deleted, until newer copies have replaced it. Delete the files in `backups/` to erase them there too.
- **A meeting that was cut off can be carried on.** If the core stops or the client goes away in the middle of a meeting you keep, the meeting is left interrupted with every line it had. The next session can continue it, and its new lines follow the old ones.

## The research question

When a team's facts change (a task gets a new owner, a decision is reversed), does a timeline that tracks when each fact was true make answers more correct and less stale than hybrid retrieval (RAG) over the same data? This is tested on synthetic project histories with known answers. Each answer is scored on correctness, citations, recognising questions that can't be answered, and latency.

The work is a final project for COMS E6998-007 at Columbia University, Fall 2026.

## Development

You need Node 24 and [pnpm](https://pnpm.io) 11.

```bash
pnpm install
pnpm check
```

`pnpm check` runs the lint, the format check, the typecheck, the check that the sample workspace is what its generator writes, and every test. `pnpm dev` runs the desktop app from the source tree, and `pnpm build` builds it into `apps/desktop/out`. `pnpm e2e` builds it and starts it under Playwright on a temporary data folder. Its capture tests use Chromium's stand-in microphone and never your Mac's, and a stand-in for the speech-to-text provider that runs on your Mac and is given a made-up key; the one that counts the capture's frames is skipped while the screen is locked or the lid is closed, since macOS starts no audio input then. Its meeting tests check the toolbar, the Transcript tab and the Meetings section of Settings against what the core holds. One meeting is run by a client of the test's own that says the words itself, so it needs no audio. Another is started with Listen, kept and not kept; what its provider says is checked only with the screen unlocked.

`pnpm build:local` builds the app, signs it and installs it as `/Applications/Kuroko.app`. It needs an Apple Development certificate in your keychain, which Xcode makes under Settings > Accounts > Manage Certificates, and it refuses to run while Kuroko is running.

### The command line

`pnpm kuroko <command>` talks to the core that is running on a data folder, or starts one for the length of the command. `--home <dir>` names the data folder; without it the commands use a development folder, never the installed app's. Ctrl-C ends a command once the core it had started has stopped, with exit status 130, so an interrupted replay leaves no meeting behind that was not to be kept.

```bash
pnpm kuroko seed fixtures/workspaces/small          # load the made-up sample workspace as a source
pnpm kuroko search "who owns the billing migration"  # search it; --limit <n>, --source <name> and --json refine the answer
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

`seed` uses a development method, which a core serves only when it was started for development: the commands' own core is, and so is `kuroko serve --dev`. It exits with 1 when the folder holds lines that are not events, and says so when it left events dated after now for a later seed.

`replay` plays a recording: a file of JSON lines, each `{ atMs, kind, channel, text, startMs, endMs }`, where `kind` is `partial`, `final` or `turnEnd`, and the times are whole milliseconds from the start of the recording, a day at the most. It needs no key, because the words are already in the file. Each event is sent when the recording says it was, so a recording of a minute takes a minute, and the command prints every line as the core stores it. With `--fast` every event is sent at once. That leaves the echo filter no time to release the microphone's lines, so they are all stored after the other side's, when the session finishes; they are numbered in the order they were spoken all the same, and `meetings show` prints them in it. Without `--keep` the meeting is erased when the replay ends. A meeting that is kept is cut into chunks in the background, so a search may take a moment to find it; `status` shows the jobs still waiting. If the core a replay plays into stops on the way, the replay stops with it: it exits with 1 and says how far it came and what became of the meeting. It is not played again in another core, since its first lines would then be stored twice.

`settings` shows what the core keeps in its database: the background notes an answer may draw on, the speech-to-text provider, and the addresses to use in place of the providers' own. `settings set` changes one, and its value is JSON: `settings set stt.provider deepgram`, or `settings set stt.provider null` to leave the choice to the keys again. The command line has no way to type a key. Without the app, a core takes its keys from the environment of whatever starts it, a command's own core included: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ASSEMBLYAI_API_KEY` and `DEEPGRAM_API_KEY`. White space around a variable's value is dropped. A variable that then holds nothing, or not what a key can be, counts as not set. A key is 1 to 500 characters of those a request header carries: no line break, and no character such as the `…` or the invisible space that a text editor can leave in a pasted key. The core refuses such a key from the app as well.

`pnpm eval fixtures` writes the sample workspace again from its generator in `packages/evals`; with `--check` it changes nothing and fails if the files differ.

[CLAUDE.md](CLAUDE.md) holds the rules the code follows, and the steps for adding a protocol method or a speech-to-text provider.

## Licence

[Apache-2.0](LICENSE)
