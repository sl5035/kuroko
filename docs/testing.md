# The tests of the whole app

`pnpm e2e` builds the desktop app and starts it under Playwright: 58 tests in the 15 spec files of `apps/desktop/e2e`. `pnpm check` does not run them. This page says what they prove, what stands in for the real thing, and when a run proves less than it seems to. The rules for every test are in [CLAUDE.md](../CLAUDE.md), under Testing.

## In short

- **Run** `pnpm e2e` at the root. The tests run one after the other, each with 60 seconds and the suggestions test with 180, and the app's windows appear on screen.
- **Nothing real is used:** a temporary data folder for each test, Chromium's stand-in for the Keychain's key, scripted providers on `localhost` with made-up keys, a stand-in for Linear on `localhost` that answers from a made-up workspace, and Chromium's stand-in microphone playing a tone. Neither the screen nor what the Mac plays is captured, and the app's core runs no `tmutil`.
- **A full run skips nothing.** It takes a Mac of your own with the screen unlocked and in use and the lid open. Elsewhere up to five tests skip themselves and six more pass having checked less. The macOS run on CI always skips one, so it is never a full run.
- **No test covers** a real provider, source or key, the real Keychain, system audio, the packaged app or a real call.

## In detail

Paths are from `apps/desktop`.

### What holds for all of them

- `home` and `launchApp` (`e2e/support/index.ts`) give a test a data folder and an app of its own. The folder is removed and the app is quit when the test is over.
- The app is the build `pnpm e2e` has just made in `out/`. It is not packaged, so its core serves the development methods, which is how a test loads the sample workspace.
- Every launch is given Chromium's `--use-mock-keychain`: the vault seals with a stand-in for the Keychain's key, and no test reads or writes a real keychain.
- The app's core keeps its backups as it does for a user, with a Time Machine that runs nothing. `launchApp` sets `KUROKO_TMUTIL=off`, which the shell reads only in a run from the source tree and hands the core as `--no-tmutil`, so no test of any kind runs `tmutil`. No backup falls due within a test: the backups first look a minute after the start, and a fresh one is due five minutes after an erasure at the soonest.
- Most tests also connect to the app's core as a client of their own (`connectWhenServed`), to set it up and to check a window against what the core holds.
- The scripted speech-to-text provider (`e2e/support/sttServer.ts`) plays Deepgram's part and says what a test has it say. It keeps each list of key terms a stream asks it to listen for, and answers each as Deepgram does. The scripted model provider (`e2e/support/modelServer.ts`) plays OpenAI's: it answers who owns the billing migration, who has the card form retry of the made-up Linear workspace and who owns the invoice PDF export, each with a line that cites an excerpt, says that why dual-write runs for two weeks needs a deeper search (`NEEDS_DEEP`), answers any other question with `NOT_RECORDED`, and refuses a request without the test's made-up key. Under that key it also lists three made-up models (`GET /v1/models`), and counts each listing (`listings()`), which `requests()` leaves out. A request that offers tools is a turn of a deeper search, read apart: the question from the answer engine's message, never from the note behind a round, and what each call showed from that call's output. While such a turn may take a call and brings none back, the provider asks for one search for the question's words; any other turn it answers from every excerpt it was shown, as it answers a question, so the deeper search about dual-write ends with a line that cites the chat. `requests()` lists such a request as a turn, and `holdReplies` keeps a turn back as it keeps a question's reply. Its tests send it bodies shaped as the core's adapter for OpenAI sends them. It tells the check of a line, and the classifier's judging of a line heard in a meeting, from a question by the reply that is asked for. It calls a line heard that asks one of its four questions an ask, and any other no, at once. Of a line put to it to check, it says that its own line is supported, pointing at the segments, when the excerpts the line cites hold what the line says, and that a line is not stated in every other case. `requests()` lists such a request as a check, with the text of everything it brought (`sent`), where a test looks for what no check may carry. A test can have it find against every line put to it from then on (`findAgainstLines`): it then says that the first segment of an excerpt the line cites says otherwise. The stand-in for Linear (`e2e/support/linearServer.ts`) answers the core's requests from that made-up workspace as a first read finds it, with the answers the core's own tests use (`@kuroko/core/linear-stand-in`). It accepts any key, and notes the one each request carried.
- 30 tests end by reading the app's two logs for what was said, asked or answered in them, typed into Notes, or read from a source (`loggedOf`): a line that is there whole, or any of its words of five letters or more, fails the test. Six tests that save a key or a source's credential through the vault also search every file of the data folder for it (`filesHolding` in `e2e/support/scan.ts`).
- The helpers have unit tests of their own (`tests/e2e-support.test.ts`), which `pnpm check` runs.

### When a test skips itself or checks less

| Where | Detected by | Effect |
|---|---|---|
| Screen locked, or screen saver up | `focusHeldBack()` in `e2e/support/screen.ts` (`ioreg`: `IOConsoleLocked`, `CGSSessionScreenIsLocked`) | No window takes the focus. Skipped: the two tests in `focus.spec.ts` and the one in `suggestions.spec.ts`, and that the settings window takes the focus in `settings.spec.ts` |
| Screen locked, or lid closed | `audioInputHeldBack()` in `e2e/support/microphone.ts` (`ioreg`: `IOConsoleLocked`, `AppleClamshellState`) | macOS starts no audio input, and Chromium's audio service waits for it before it opens even the stand-in microphone. Skipped: the capture's frames in `capture.spec.ts`. Six more tests check less |
| Hosted runner | `CI` is set (`ON_HOSTED_RUNNER` in `capture.spec.ts`) | The stand-in microphone plays behind real time, with breaks in the sound. Skipped: the capture's frames |

The summary's last lines count the skipped tests. A test that checks less still passes, and the summary does not tell. Those six start a meeting of the app's own, which then runs with nothing heard in it (one each in `capture.spec.ts`, `meeting.spec.ts`, `meetingAnswer.spec.ts` and `settings.spec.ts`, two in `productPath.spec.ts`), and do not check:

- that the capture runs, only that it did not end;
- that the stand-in microphone's frames reach the scripted provider under the key from the vault, also in the core that carries a meeting on;
- that a line the provider says shows as the user's own and goes to the model as the conversation so far;
- that no search finds a word of a line said in a meeting that is not kept.

### The audio set-up

A test that starts a meeting of the app's own launches the app with `startedOnStandInMicrophone`, and never opens this Mac's microphone.

- **The microphone** is Chromium's stand-in (`--use-fake-device-for-media-stream`), fed from a file (`--use-file-for-fake-audio-capture`). The app is set to listen to the microphone alone.
- **The tone file** is written by the test (`toneWav` in `e2e/support/microphone.ts`): one second of 440 Hz at 44.1 kHz, the stand-in's own rate, in whole buffers of 10 ms, so that it comes round with no gap.
- **Chromium's audio service runs outside its sandbox**, where alone it may read the file: refused it, the stand-in plays silence. Every other process runs as in any launch. Electron loads a module before the app (`UNSANDBOXED_AUDIO_SERVICE`) that adds `AudioServiceSandbox` to the features Playwright's loader disabled.

### What runs on CI

- `.github/workflows/ci.yml` runs `pnpm check` (lint, format, typecheck, the check of the sample workspace's files and unit tests) on Linux, on every pull request and on every push to `dev`, where work is merged, and to `main`, where `dev` goes for a release. It runs none of these tests.
- `.github/workflows/mac.yml` runs `pnpm e2e` on GitHub's `macos-latest` runner, on a pull request that changes `apps/desktop/**`, `packages/**`, `pnpm-lock.yaml` or that workflow file, and on the same pushes. `CI` is set there, so the test of the capture's frames never runs on it.

### What no test of the whole app covers

- A real provider or a real key: the scripted providers play OpenAI's and Deepgram's parts and no other.
- What a real model that checks a line says of it, and how long that takes: the scripted provider's verdicts are written into it and come at once. `pnpm eval record-checks` scores a real one on labelled lines with a key and prints how long its calls took, and has not been run.
- The real Keychain, a real microphone, a real picture of the screen, and the packaged, signed app.
- What the Mac plays: capturing it takes a permission of macOS that no test may ask for, so what the other side says is always said by a client of the test's own.
- What macOS itself does with General's controls: start at login (the app under test is not packaged, so it never asks macOS), whether a real Mac gives the microphones' names without one being opened and whether listing them brings macOS's prompt on a Mac never asked, and a global shortcut held by another app (the stand-in registers nothing with macOS).
- The real Linear and GitHub. A stand-in plays Linear's part with a made-up workspace, and no test of the whole app connects GitHub: the core's own tests read GitHub's connector through a whole core, on responses written from GitHub's reference. Every tracker's record an answer of these tests reads is of a made-up workspace: the sample workspace, which a development method loads, or the stand-in's.
- A sweep in Settings, Sources: the notice of one that was held back, its control Ask about the missing items, and the sentence of one that was given up. No test of the whole app sweeps, and the made-up workspace is too small to hold a sweep back, which takes more than 20 of a stream's items and more than a fifth of them missing. `tests/sources.test.ts` holds their words, when the control is offered and what it asks, and `tests/held-sweeps.test.ts` the confirmation on a core through the shell's relay.
- The cap in Usage once anything counted toward it, a pause, or a call of that work whose cost is not known: unit tests hold each sentence of it, and the whole-app test reads only those of a core that spent nothing. No test of the whole app reaches the cap: the core's own tests hold, each through a whole core, that it holds the embedding, the judging of the other side's lines, prepared answers and deeper searches.
- The backups beyond their start: no test runs long enough for one to fall due, and none restores one. The core's own tests hold both.
- Connecting Google: Google's form, its row, and the sign-in, which opens the system browser and waits for Google. The shell's unit tests hold the sign-in on a scripted token endpoint and a real listener on `127.0.0.1`, and no spec has a Google account. GitHub's macOS runners have FileVault off, so a spec that connected Slack or Google there would have the form say so, and connect all the same.
- The cue, the match and the brief: connecting Google needs a sign-in, so no test of the whole app has a calendar. The core's unit tests hold the rules and their numbers, the core's timing on a fake clock and a whole core on calendar rows its test writes; the app's unit tests hold the toolbar's helpers and the Calendar section's words, and a test of the app's own source holds that only Listen, the listen shortcut and the development switch start a meeting. How the dot, the slot and the menu look, and whether they fit the toolbar, is left to a check by hand.
- Whether key terms make a provider write names right: the scripted provider keeps the list it is sent, and says only what a test has it say. The check by hand in [checks/key-terms.md](checks/key-terms.md) is what can tell, and it has not been run.

Kuroko has been run by hand as the installed, signed app with real keys (2026-12-05 and 2026-12-06): OpenAI answers and embeddings, Deepgram speech-to-text, the real Keychain, system audio capture, the question about the screen and deleting meetings all worked. That is no test: the Anthropic adapter and the AssemblyAI client have not been run against their providers, no real provider has been sent the check of a line, key terms, the other side's lines to judge or a deeper search, and echo with loudspeakers, a real call and the backups and a restore on the installed app's data folder have not been tried.

### The smaller spec files

| File | Tests | What they prove |
|---|---|---|
| `e2e/launch.spec.ts` | 1 | The app starts on its data folder, says that it is not packaged, shows the toolbar and quits. `logs/shell.log` is mode `0600` and `shell/chromium` mode `0700`. |
| `e2e/core.spec.ts` | 2 | The app starts its core as a child process (socket and database `0600`, `run/` `0700`), lets a window reach `health` and refuses it `shutdown`, starts a killed core again on the same socket, and stops it before it quits, with exit status 0. The core finds no key in its own environment though the app was started with a made-up one, also without `HOME` and `TMPDIR`. |
| `e2e/build.spec.ts` | 2 | Starts no app, and reads `out/`: the built core holds no file of `packages/core/src/testing/` and loads Node's own modules alone, and the capture page names one script, a file of the app, whose one worklet loads no other file. |
| `e2e/vault.spec.ts` | 3 | A made-up key that a window hands the shell, or that is typed into Keys, is held by the core and sealed in `vault.json` with the stand-in key. The core started in a killed core's place is handed it again, removing it takes it from both, and no file of the data folder holds it once the app has quit. |
| `e2e/answers.spec.ts` | 1 | A question typed into the panel ends as not recorded on a core with no source, and as failed on one with the sample workspace and no key. A panel that is made again reads both answers back from the core. |

### e2e/settings.spec.ts

Fifteen tests of what the sections show against what the core holds, asked by a client of the test's own, or against what the shell does. Six take a provider: three the scripted model provider, three the scripted speech-to-text provider.

- The gear opens the one settings window, and Diagnostics follows the core through a kill and a restart in the same page.
- The window takes the focus when the user opens it: a test of its own, skipped behind a locked screen or a screen saver.
- A key, a model for a role and the notes are what the core holds once they are saved, and what the shell or the protocol will not take is not saved. Before the made-up Anthropic key is saved, Anthropic's address is set to the scripted model provider's, so that a section that asked for Anthropic's models by itself would reach no provider; the test ends with nothing sent there, listed or refused. With nothing connected, Sources says so, and that a source is added below. It lists the sample workspace once it is loaded, and keeps it through a killed core.
- General's screen capture switch, on from the start, has the toolbar, the panel and the settings window each left out of screen captures (`isContentProtected`, found by their pages' addresses), off has none of them left out, and on again all three. A window on the capture page, which General's list of the microphones makes, is never shown and is not among them. Start at login says that only the installed app can, with its switch disabled: the app under test is not packaged.
- On the stand-in microphone, General lists Chromium's stand-in microphones by name, and the one chosen is the id the shell saves. A meeting's capture then runs on it: its frames are checked only where audio flows. The listing opens no microphone, so a list that came without the names offers Default alone and fails the test; this is where a run shows whether the names come without an open.
- The speech-to-text provider chosen in General is what the core then holds, and Automatic gives it back as `null`.
- Record on a shortcut's row in General holds every global shortcut back while the row records, the keys pressed are saved, the hold ends, and the keys then hide the toolbar. The app runs with `SHORTCUTS_IN_TEST` (below, under `screenQuestion.spec.ts`), which also notes the hold and refuses a registration during it, as Electron does.
- Models, with OpenAI pointed at the scripted model provider, asks for nothing when a row is given OpenAI, and asks once when the row's Show OpenAI's models is pressed; the row's field then offers the three models listed.
- Usage says that no model was called and no speech-to-text stream opened, that Kuroko may spend $5.00 in any 24 hours on work it does by itself, and that what it did by itself is under the cap, with the work the cap holds, and, while it stays open, comes to show a cap of $10.00 once a client of the test's own sets it, since it asks the core again by itself. After one question it shows a row for the model that answered, one for the model that checked the answer's line, once, and one for the model that embeds, each number under its own column. After a meeting that a client of the test's own ran, sending 90 seconds of audio itself, it shows a row for Deepgram under the speech columns, each number under its own column. That row's cost is the core's to say and is held to no price: once the last day the core's price for Deepgram is known to hold has passed, it reads Unknown, and the test passes all the same. Today and the last seven days hold the same rows in a test, so no test tells them apart. Nor does any show a period with no row beside one that has some: that Usage then shows the table, with a line under the period that has nothing, is held by no test.
- Key terms starts off, and a meeting's stream is then asked to listen for nothing. The switch cannot be turned on while a list holds a term too short to save, and can be turned off while one does. A name typed into Never send and not saved goes to the core with the switch that turns key terms on, and the next meeting's stream is asked, once, for the user's own terms without the one that holds that name. Switched off again, the next stream is asked for nothing. Each meeting is run by a client of the test's own, which sends one frame of audio itself.
- Notes are saved when the window is closed, and when Kuroko quits. Notes and a key typed while no core runs are still there once one does, and Save then sends the notes.

### e2e/sources.spec.ts

Three tests of Settings, Sources against what the core holds. In the first two, a client of the test's own has the core send Linear's requests to the stand-in (`sources.endpoints`). None needs the focus or audio.

- A Linear account added under Add a source with a made-up key is checked by the form's own request, and its row says whom the key acts as. Of the teams the check offered, the private one is marked so. One is chosen and read from the beginning, and the row then shows each stream read through and what the core holds. The key is sealed in `vault.json` with the stand-in for the Keychain's key, and every request the stand-in answered carried it. On the scripted model provider, a question about one of the account's issues is answered as `Cited`, with that issue among its sources. Paused, the row says so, offers Resume and not Read again, and the core refuses to read the account now. Remove… asks first, and the core still lists the account while the question stands.
- Once the account is removed, nothing of it is left, as the core, the vault and the logs tell: no account, no hit, no vector, no job pending or running, the answer still under its question but without its line or its issue, and no entry of the account's in `vault.json`. The core counts the vectors from its note of which chunk has one; the core's own tests look in the tables of vectors themselves. Once the app has quit, no file of the data folder holds the key, and neither log holds a name from the workspace. The database's own bytes are not searched: SQLite can keep a copy of a deleted row in a page it rebuilt until the file is written anew, which the backups do within the hour after the removal while the core runs, and no sooner than five minutes after it: never within the test.
- With two accounts, and the second's form for a new credential open with something typed in it, removing the first leaves that form and what was typed: a row is its account's. The kept meetings, which the core lists as a source of its own, have a row with nothing to press.
- On its next start the app removes an account that was never set up and drops a vault entry whose account is gone, and the shell's log names the account by its id alone. Sources then lists no account. Both are staged on the data folder before the launch, since a running shell removes such an account only in a connection's first look and drops such an entry at every look. The command line makes the account with no credential (`pnpm kuroko sources connect linear`, on a core of its own), and the test writes the entry into `vault.json`, sealed with the stand-in for the Keychain's key.
- Reached by no test: a credential the source refuses, a new credential sent in an account's place, the presses of Check the credential, Resume, Read again, Choose what to read… and Keep it, and a stream whose read failed.

### e2e/capture.spec.ts

Three tests, on the stand-in microphone and the scripted speech-to-text provider, whose made-up key a client of the test's own hands the core (`hearingCore`).

- A meeting's capture has a window of its own that is never shown, is made again when its process is killed, and goes when the meeting stops. Without a key, Listen is refused and the toolbar says why.
- The shell gives the microphone to the capture window and to no window on screen: by its check, and by its answer to a request, read from the shell's log, which is there behind a locked screen too.
- The frames (skipped behind a locked screen, under a closed lid and on CI) come about fifty times a second, each beginning where the one before it ended, and reach the provider as one stream under the made-up key, whose last second is the tone, within 3% of its pitch (`heardAs`). Every window's process runs in a sandbox, and the audio service's in none.

### e2e/meeting.spec.ts

Four tests of what the toolbar, the Transcript tab and the Meetings section show against what the core holds.

- A meeting that a client of the test's own runs, saying the words itself as a replay does, so that no audio is needed: its lines show as they come, and the Meetings section lists it, with its echo marked, and deletes it.
- A meeting that went with a killed core is over on screen once a core runs again.
- A meeting started with Listen on the stand-in microphone is followed by the toolbar, kept or not, and one that is kept is in the Meetings section after Stop. What its provider says is checked only where audio flows.
- A meeting whose speech-to-text key the core is told to forget is shown paused, with the reason, and is not resumed without a key.

### e2e/citedAnswer.spec.ts

Ten tests on the scripted model provider. The three that open a source replace `shell.openExternal`, so no browser starts.

- A key typed into Keys has the core embed the sample workspace and answer who owns the billing migration as `Cited`, with the tracker issue behind its chip, whose address Open hands the system. The answer's one line is put to the provider once to be checked, and the panel then shows it as Confirmed, with why as that word's title. A question that no source mentions ends as not recorded, with no text request and no check sent.
- A plain question about one issue by its key, "Who owns ENG-101?", is answered from the issue's record: the line the core writes, with the day the issue changed hands and who had it before, cites the issue, and its chip says From the record, in the green of Confirmed, with the record's sentence as its title. No word of a model's check is in the answer, and the scripted provider gets no request for it: no question, no check and nothing to embed.
- The owner question in the workspace's own words, which names no key, is searched and put to the provider with the issue's record among the excerpts. The provider's line cites the record, whose number the test reads from the request by the excerpt's label, since the stand-in's vectors can rank the excerpts otherwise than the core's tests do. The line's one check is sent the record, and the line is Confirmed.
- A core killed under an answer is said in the panel, and the core started in its place answers with the key the vault hands it again: its answer brings the second check, since the one that went with the killed core had shown no line. Once the key is removed the answer fails and leads to Keys, and no file of the data folder holds the key.
- A line that the provider's check finds against stays, marked Not confirmed, with why as that word's title and in the sentence under the lines, and nothing in its answer reads Confirmed. Once a client of the test's own has switched `answer.withdraw` on and the question is asked again, its line is taken back: Withdrawn and the reason stand in its place, with nothing of what it said and no source listed, and the answer ends as not recorded. The answer from before the switch stays as it was.
- An answer loses its lines when a meeting, an issue or a document its model was sent is deleted, and leaves the panel when the meeting it was asked in is erased. No window is made when the issue is deleted or the meeting erased.
- A question the provider says needs a deeper search is followed up: the deeper search asks for a search, and the turn after it writes a line that cites a chat message, which the search found again. The search stays listed under the question once the answer has ended, and goes with the answer's lines once the chat deletes the message.
- An answer is judged and stopped with its buttons, and a panel that is made again shows the verdict the core kept and opens a cited source.
- Reached by no test: what the panel says when the core refuses a verdict or a Stop, that it reads an answer back when Stop finds that the answer had already ended, a line while its check is under way, that the panel takes up what a check came to before its answer has ended, the sources listed between a line's withdrawal and its answer's end, and how any of the marks looks: a test reads the class that colours Confirmed and From the record green and Not confirmed amber, and no more of a look than that. A test looks at a line's check once the answer has ended, and the panel then reads the stored answer, which holds what each check came to as well: the unit tests hold the reducer that takes a check up, and none runs the hook that hands it one (`useAnswers`).

### e2e/meetingAnswer.spec.ts

Six tests, five of them on the scripted model provider. A client of the test's own runs the meeting in five. In the other it is started with Listen on the stand-in microphone, where only the user is heard.

- Nothing is answered before Answer is pressed. Pressed, the core takes the last thing the other side said, shown as Heard, and never the user's own line. In the meeting started with Listen it is refused in words, also once the provider has said a line of the user's, which is checked only where audio flows.
- The model is sent the meeting's lines as the conversation so far and no excerpt of the meeting, also with a question typed while the meeting is live.
- Ask again puts a question that was heard back into its meeting, also while it is paused and from a panel that was made since, and a short question is searched with the line said before it.
- An answer goes from the panel with its meeting, and one asked before the meeting stays.

### e2e/productPath.spec.ts

Four tests that go the whole way a user goes, on both scripted providers. A made-up key for each is typed into Keys, so the core has its keys from the vault alone. Three start a meeting with Listen on the stand-in microphone, and two of them check less where no audio flows.

- In a kept meeting, Answer shows what the other side asked as Heard, then its cited answer, and a question typed after it reaches the model with what was said, the other side's lines as theirs. The check of the cited answer's line is sent the question that was heard, and nothing else that was said in the meeting.
- When the core is killed in a meeting, the next one holds both keys again and the answers that were given, a meeting that another client ran is shown as cut off, and the app's own waits and is carried on.
- A meeting started with Don't keep leaves nothing in the core once it is stopped: no meeting, no answer, and no word that a search finds.
- When the core is killed in a meeting that is not kept, the next one has erased the meeting and the answers asked in it, and the panel says where they went.

### e2e/screenQuestion.spec.ts

One test, on a core with no key, whose shortcut is bound in the settings file before the app starts. A module loaded before the app (`SHORTCUTS_IN_TEST` in `e2e/support/shortcuts.ts`) keeps the app's global shortcuts off this Mac and notes them for the test to press. `desktopCapturer.getSources` is replaced with a capture that fails or gives one pixel, so no picture of the screen is taken and macOS is asked for no permission.

- When the capture fails, the panel says why nothing was asked, and a typed question stays in the box until the core has taken it.
- What the shortcut asked shows in a panel that the press itself made, and Ask again takes another picture.

### e2e/focus.spec.ts

Two tests, on the scripted model provider, each skipped behind a locked screen or a screen saver, where no window reads as having the focus.

- In each, the settings window is opened first and has to read as having the focus: only then can a window that took it be told. Closed, it leaves the focus with no window of Kuroko's.
- Then a meeting's lines arrive, the panel is made in the middle of the meeting, and answers arrive (heard, cited, not recorded, failed), of which one goes with its discarded meeting and one loses its lines. After each, the shell has the toolbar and the panel and no other window, and neither has the focus (`windowsAndFocus`).
- A deeper search's card arrives in the panel: while the provider keeps the deeper search's first turn back the card says Searching further…, while it keeps the next one back the card lists the search, and the answer ends cited with the search still listed. At each of the three the shell has the toolbar and the panel and no other window, and neither has the focus.

### e2e/suggestions.spec.ts

One test, on the scripted model provider, skipped behind a locked screen or a screen saver, as the focus spec is. It takes about a minute: it waits half a minute between two suggestions.

- Settings, Meetings shows the switch for suggestions off, and once it is clicked the core holds them on. The settings window has the focus, and is left open with it to the end, as the window the user works in.
- In a meeting that a client of the test's own runs, the panel is made for the transcript and hidden again. The other side asks who owns the billing migration. Within ten seconds the hidden panel holds the line heard and Answer ready, and nothing of the answer. The panel is still hidden, the toolbar, the settings window and the panel are the only windows, and the settings window still has the focus: a suggestion that showed the panel, or took the focus, fails here. The line was judged once and its answer asked for once, and the shell lists no answer of the app's.
- Shown from the toolbar, the panel shows the suggestion. Open shows that answer, Cited, marked Heard, with its line Confirmed. The suggestion goes, the shell lists the answer as the app's, and no model is asked again.
- Thirty seconds after the first, the other side asks who owns the invoice PDF export, and a second suggestion shows. Dismissed, it goes, the shell lists no second answer, and the toolbar says nothing of a pause. What the core counts as asked for has not moved since before the first question, and what Kuroko spent by itself has grown: the work behind a suggestion counts toward the cap and never as asked. The settings window kept the focus throughout, and no log holds the two questions or the names in their answers.
- It is the one test that shows a suggestion arriving with no window shown and the focus left where it was.
