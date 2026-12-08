# The desktop app

How the app in `apps/desktop` works today, and the rules that hold inside it. [CLAUDE.md](../CLAUDE.md) has the rules that hold everywhere, and [architecture.md](architecture.md) says how the parts fit together and why.

The app is the shell and the interface. Answers, meetings and the product's settings are the core's: the shell calls no model, and keeps no answer, no line of a meeting and none of those settings.

Paths below are relative to `apps/desktop`.

| Folder | Holds |
|---|---|
| `src/main/` | The shell: the entry, `windows/`, `bridge/`, `answers/`, `capture/`, `meeting/`, `services/`, `sources/`, `supervisor/`, `vault/`, the tray and the shortcuts |
| `src/preload/` | The preload that exposes the bridge to a window |
| `src/renderer/` | The interface the windows draw, with its `index.html`, and `capture.html`, the page of the audio capture |
| `src/capture/` | The audio capture's page: the device policy, the audio graph, the worklet, the resampler and the framer |
| `src/shared/` | What both sides import: types, the bridge contract, interface text |
| `resources/` | Icons and the entitlements file |
| `tests/` | The unit tests, which Vitest runs |
| `e2e/` | The tests of the whole app, which Playwright runs under `pnpm e2e`; [testing.md](testing.md) says what they cover |
| `out/`, `release/` | What `pnpm build` writes, and the app that `pnpm build:local` signs; neither is in the repository |

## Starting and supervising the core

The code is in `src/main/supervisor`.

- The build bundles the core into one file, `out/main/core.js`. Once the app is ready, the shell starts it as an Electron utility process named `Kuroko Core` on the app's data folder.
- The core is ready when the shell has connected to the folder's socket and the core's answer to `hello` names the process the shell started. A core that is not ready within 120 seconds is killed, and that time includes copying and migrating its database.
- When the core's process ends unasked, the shell starts it again after 1 second, then 2, 5 and 10 (`restartPolicy.ts`). The fifth exit within two minutes leaves the core stopped, and so do five starts in a row that are not ready in time. The tray and the settings window then say so and offer the logs, and only starting the app again tries once more.
- Quitting signals the core's process to end, and kills it if it is still there 5 seconds later. The shell never asks over the connection, so it cannot stop a core that is not its own.
- **The shell uses no core but the one it started.** It never connects to a socket that was there before its core's process started, and it closes a connection whose `hello` names another process. So while another core owns the data folder, as `pnpm kuroko serve` on that folder does, the app's core cannot start and the shell gives up, without using or stopping the other one.
- `coreArguments` (`coreProcess.ts`) builds the process's arguments: the data folder and the path of the sqlite-vec library, which sits in the packaged app's Resources because a library cannot be loaded from inside `app.asar`. A run from the source tree adds `--dev`, which has the core serve its development methods. A packaged app's core is never given it.
- The core's environment is `HOME` and `TMPDIR` and nothing else, so no key and no setting of Node's reaches the core that way. Both are always set: given an empty environment, Electron hands on the shell's whole one.
- The one line the core writes to stderr when it fails goes into `logs/shell.log`, and nothing else written there reaches a file.
- **The shell tells the core each time the Mac wakes** (`src/main/wake.ts`). At Electron's `resume` it calls `system.resumed`, a method kept from windows, on the connection it then has, and the core reads its sources at once. It tells nothing while the core is away and repeats nothing: a core reads its sources when it starts, and a call that failed is logged and left.

## The bridge

- **One typed contract.** `src/shared/ipc.ts` lists every channel, and a test fails when the interface does not use one. The preload forwards only those. Every handler rejects a sender that is not one of the app's own top-level frames (`src/main/bridge/guard.ts`).
- **Windows hold no state.** Services in `src/main/services` take their collaborators in a `deps` object, so tests pass stand-ins.
- **A window reaches the core through the shell, and only for what the protocol marks for windows** (`src/main/bridge/core.ts`). `window.api.core.call(method, params)` asks on `core:call`. The shell refuses a method that is not in the protocol's `WINDOW_METHODS`, checks the parameters against that method's schema, and only then calls the core over the supervisor's connection.
- A call resolves to `{ ok: true, result }` or `{ ok: false, error: { code, messageKey } }` and never rejects. The code is `unavailable` while the core is not ready, and when it has not answered within 15 seconds. A developer's message never reaches a window.
- A call that is given up stays with the core. If the core then answers an `answer.ask` after all, the relay stops that answer (`answer.cancel`), so nothing is worked out or sent to a model unseen.
- Each time the core becomes ready, the shell subscribes to the protocol's `WINDOW_EVENTS` and passes each event to every window on `core:event`. `core:state` tells a window the core's state and the reason for it. The interface's hooks (`useCoreStatus`, `useCoreCall`, `useCoreSettings`) are in `src/renderer/lib/core.ts`.
- **A method or an event a window needs is marked in the protocol, and nowhere in the app:** give it `window: true` in the protocol's table, which the bridge, its types and its tests read. Mark a method only when a window is to call it itself. What the shell has a part in, as in running a meeting, connecting a source, replacing its credential or removing it, a window asks of the shell.
- Of the shell's own settings a window can change only what to listen to and the microphone (`rendererSettingsPatch`), and the microphone only back to the default: no window on screen may use a device, so none can list the microphones by name.
- **The shell and the interface share code only through `src/shared`,** which imports from neither. The interface (`src/renderer`, `src/capture`) and `src/shared` import no `electron` and no Node built-in, and take only types from the protocol, with `import type`: any other import puts the protocol's schemas and their library into every window's script. The lint enforces this (`eslint.config.js`), and refuses the worklet (`src/capture/worklet.ts`) every global the audio thread lacks.

## Windows and focus

The code is in `src/main/windows`.

- **Only the window manager makes windows** (`WindowManager.ts`), and a test fails when one is made anywhere else. Each is sandboxed, cannot leave the app's page and cannot open another window.
- **The toolbar (kind `main`) and the panel under it (`chat`) are non-activating panels:** showing one never takes focus (`showInactive`). Only what the user asks for takes it: the settings window (`settings`), and the panel when the chat shortcut opens it to type.
- **The windows are hidden from screenshots and screen sharing while the shell's `stealth` setting is true, which is its default** (`src/shared/types.ts`; `applyStealth` in `WindowManager.ts`). Nothing in the app's menus or windows changes that setting today. Hiding is best-effort, so no text for the user may promise it.
- **The settings window is an ordinary window, and only the user opens it:** from the tray's menu, from the toolbar's gear, or from the button the toolbar or a failed answer offers for want of a key. It takes focus, and there is only ever one.
- `windows:show-settings` takes `keys`, the one section the bridge accepts. A new window reads it from `windows:state` once its page is made, and an open one is told on `windows:settings-section`.
- The settings window is hidden and brought back with the others without taking focus. Unlike them it is throttled while out of sight, which is how its page knows that it is.
- **A page loads only the app's own files.** The content security policy in `src/renderer/index.html` allows the app's own script, stylesheet and fonts and no connections. The development server's page gets a looser one (`developmentPolicy.ts`), so anything new the interface loads must be allowed in `index.html`, or it works in development and fails in the packaged app. `capture.html` has its own policy, for its script and worklet alone.

## Permissions

- **A window is given no permission it does not need** (`src/main/permissions.ts`). Every request and check is refused but two. The capture window, on the capture page, gets the microphone (never the camera) and system audio. The panel, on the app's own page, may write to the clipboard.
- A request to capture the display is answered with what the Mac plays for the capture window's own top frame, and with nothing for any other.
- Each request is logged as the permission and the window's kind, granted or refused. A check is not logged.
- A new use of a permission-gated web API needs a line there and a test.

## The key vault

The code is in `src/main/vault`.

- **Keys live in the vault, and so do the secrets of sources' accounts:** `vault.json` in the data folder, mode `0600`, written beside itself and renamed into place. Each is sealed with `safeStorage`, whose own key macOS keeps in the Keychain (`secretBox.ts`): a key under one of the protocol's `SECRET_NAMES`, a secret of a source's account under `source.<account>.<slot>`. An entry under any other name is kept as it was written and never opened, until the shell removes the account its name begins with: `removeAccount` drops every entry under `source.<account>.` in one write, a later build's slots among them. Sealing and opening go through `safeStorage`'s asynchronous calls, which do not hold the shell while the Keychain answers.
- **`Vault` fails closed.** A key that cannot be sealed is not saved and nothing is written: the failure is a `VaultError`, whose message is for the user. Nothing written beside the file stays there, since it holds every entry: it is removed when the rename fails, a file found there is removed before a write and as the shell starts, and where one cannot be, nothing is written. A file that cannot be read holds no key, and a key that cannot be opened is not set. Each is logged as the error's code or the key's name and nothing more. A key the Keychain asks to have sealed again, because its own key has changed since, is sealed again as it is opened, and the file is rewritten unless it no longer holds the seal that was opened: a key replaced or removed meanwhile stays as it is. If that fails the key still opens, and the log names the key and the error's code or name.
- **A file is a vault whatever names its entries have:** a JSON object whose every value is a text that is not empty. A name this build cannot read, such as one a later build wrote, does not make the file unreadable. `held()` says every name the file holds an entry under, opened or not, and answers nothing for a file that cannot be read. Such a file is replaced by the next key that is saved or removed, and never for a source's secret: its seal and its removal fail with a `VaultError`, and the removal of an account's entries answers null, each leaving the file as it is, since what it holds may be whole.
- **A name's changes are made in the order they were asked for.** A save waits for the Keychain and a removal does not. So a key that is still being sealed when its name is removed, or saved again, is not written over that later change: its save answers that it went well, and nobody is told of the key.
- The shell's settings file holds no key. Whatever a settings file holds that this build does not keep is written out of it on load (`services/settings.ts`).
- **The shell hands the keys to the core** (`handOver.ts`) with `secrets.set` on the supervisor's connection: every key each time the core is ready, and each change as the vault makes it. A change is sent, with the key the vault was just given, before the vault's `set` resolves or its `remove` returns, so a window that asks the core next sees it. A core that outlived its connection holds a removed key until it is told, so each hand-over begins, before any key is opened, by telling the core to forget every key that was removed since the app started and not saved again.
- Nothing else in the shell opens a key. Opening one takes a turn of the Keychain, so a core can be ready before its keys were sent. `handedOver(connection)` resolves once that connection was sent every key, and the meeting's controller waits for it before it asks the connection for a session, so a restarted core has its keys before a meeting is carried on in it. Nothing but the controller waits: a window that asks in that moment is told what the core holds then.
- **The secrets of sources' accounts go the same way, after the keys,** with `sources.setSecret`: every one the file holds each time the core is ready, and each as the vault seals it. Nobody waits for them: `handedOver` resolves once the keys were sent, so a meeting waits for the keys alone, and a window that lists an account in that moment reads that its secret is not held yet. One that is removed is told to no core: a core forgets a secret with its account. A secret the core refuses is logged by its name and the core's code, and is not sent again before the core is next ready.
- **A window hands the shell a key and never gets one back.** `vault:set { name, value }` and `vault:remove { name }` (`src/main/bridge/vault.ts`) hold what a window sends to the protocol's schemas and answer `{ ok: true }` or `{ ok: false, message }`, in words for the user. No channel answers with a key or says which exist: a window asks the core, with `secrets.status`. Both channels refuse the name of a source's secret, which only the shell's own code writes.

## Audio capture

**Audio has two channels, and the channel is the speaker.** The microphone is the user; system audio is everyone else.

- **The shell runs the capture in a window of its own, and only a meeting starts one** (`src/main/capture`). No window on screen captures anything, lists a device or asks for one, so no window the user looks at can stop the audio.
- `CaptureManager` sends its frames to the meeting controller's `hear`, and the controller alone starts and stops a capture. `capture:state` tells a window where the capture stands and its counts.
- A start makes the capture window (`createCapture`) and hands its page a port, on `CAPTURE_PORT_CHANNEL`, which is no page's to use (`src/shared/capture.ts` has `CAPTURE_PORT_MESSAGE`, the commands and the statuses). The window is never shown, no event of the bridge is sent to it and the bridge answers it on no channel. A stop destroys it, which lets go of every device.
- Each frame the page posts is checked like any input and placed on the manager's clock, which never goes back, across a window made again or from one capture to the next.
- The window is made again when its process goes, when its page does not load, and when it has posted nothing for five seconds while its capture runs. The fifth time, each less than a minute after the one before, the capture ends instead.
- **The page** (`src/capture`, `src/renderer/capture.html`) opens the microphone raw, with echo cancellation, noise suppression and automatic gain off, and system audio through the display-media request. The capture starts on the first source that opens, so one that macOS never gives holds back nothing.
- With no microphone picked, the page opens the Mac's default input, or the built-in microphone when that default is a Bluetooth headset's (`microphoneFor` in `devices.ts`), whose own would drop what the user hears to phone quality.
- Each source goes through the worklet (`worklet.ts`), which only hands each block to the page with its place on the audio clock, the resampler (`resampler.ts`: any rate to 16-bit samples at 16 kHz) and the framer (`framer.ts`: frames of 320 samples). Both channels count from that one clock, so they stay in step, and a gap shows as missing indexes.
- The audio context plays to no device, so a change of the default output cannot stall the capture (`audio.ts`).
- A frame is the protocol's `AudioFrame`, posted as a copy: Electron's main process reads a message that comes with a transferred buffer as null.
- A status carries a code and never a device's label. After a failure, system audio is tried again only by a capture that is started again. A microphone whose track ended is tried again when the devices change, and once by the dead-microphone watchdog (`silence.ts`).

## Meetings

- **The shell runs a meeting through the core, and keeps no line of it** (`MeetingController` in `src/main/meeting`). `start({ keep })` calls `session.start` with `source: "audio"` on the supervisor's connection, once that connection was handed the keys, and starts the capture once the core has accepted. Each frame goes out with `client.sendAudio` on that connection. `pause`, `resume`, `finish` and `discard` ask the core likewise, and the core's rules decide.
- **The capture follows the core's `session.state`.** It runs while the session is live and stops when the session is paused, finishing or over, whoever brought that about. A change of what to listen to, or of the microphone, starts a running capture again.
- A capture that ends by itself pauses the meeting (`capture_ended`), and a pause the core refuses is asked for again every five seconds (`pause_refused`).
- A call the core has not answered within 15 seconds is given up as `unavailable`. A session the core begins late, for a start that was given up, is erased (`session.discard`). A pause, a finish or a discard that is not answered ends the meeting in the shell.
- **A meeting waits for a core that went away** (`core_lost`). The capture runs on and the controller keeps each channel's last five seconds of frames, in memory only. Once the core is ready again and its connection was handed the keys, it starts a session that continues the same meeting (`continues`) and sends the kept frames first. A meeting that was not kept went with its core, so a new unkept one is started. A meeting finished while it waited for the keys is begun in no core.
- While a meeting waits, a finish ends it in the shell and the other controls are refused. A core that is given up on, or that will not carry the meeting on, also ends it there, and the windows are told why and whether it was to be kept (`meeting_ended`).
- **Windows control a meeting on five channels:** `meeting:start { keep }`, `meeting:pause`, `meeting:resume`, `meeting:finish` and `meeting:discard`, each answered with `{ ok: true }` or with a failure as `core:call` gives it. The protocol keeps `session.start`, `session.pause` and the other controls of a session from windows: a session started through the bridge would have no capture.
- A window hears of the meeting from the core: `session.state`, `session.transcript` and `session.notice` on `core:event`, and `meetings.get` for the lines of a meeting under way. The bridge keeps back one event, that a stopping core ended its session, when that is the shell's own meeting (`MeetingController.interruptedBy`): a window would take it for the end of a meeting that waits for the next core.
- What only the shell knows goes out on `meeting:notice`, as codes (`src/shared/meeting.ts`). None of these shows or activates a window.
- **In a window** (`src/renderer/lib`) the meeting is three reducers: `meetingState.ts`, `transcript.ts`, which leaves an echo out, and `meetingNotices.ts`, which picks the one line a window shows (words in `meetingText.ts`). A window asks `session.get` when it is made and each time the core is ready: a core that dies says nothing more of its session.
- **Quitting finishes a meeting first** (`src/main/quit.ts`). On `before-quit`, before Electron closes any window, the shell has the controller finish and waits at most five seconds. It closes the settings window (`closeSettings`) and waits at most two seconds for the core to answer what windows have asked (the relay's `settled`), so unsaved notes still reach the core. Then it stops the capture, then the core. A capture window that Electron closed first would be taken for one that died.

## Sources

The code is in `src/main/sources`. `src/main/bridge/sources.ts` holds what a window sends to the protocol's schemas.

- **The shell owns the pair of an account and its credential** (`sourceAccounts` in `accounts.ts`), as it owns a meeting and its capture: the core's account and the vault's entries for it are made, replaced and removed together. A window asks for that on three channels, and no answer holds a credential. What an account reads, and whether it is read, a window asks the core itself.
- **`sources:connect { source, label, secrets }`** has the core make the account (`sources.connect`), named after its source when no label is sent. The shell then seals each secret under `source.<account>.<slot>`, and the hand-over sends each to the core before its seal resolves. The answer is `{ ok: true, accountId }` once the last one is sealed, and the window then asks `sources.check`. A secret that cannot be sealed leaves no account: what was sealed for it is dropped, the account is removed again, and the window is told why in the vault's words (`{ ok: false, message }`). A removal the core then refuses is logged, and the account goes in the next connection's first look.
- **`sources:replace-credential { accountId, secrets }` gives the core the credential before the vault.** The shell reads `sources.list`. While no check has named who the account acts as, it hands each secret over with `sources.setSecret`. Once one has, or when that call answers `conflict`, it offers the credential (`sources.replaceCredential`) and waits, with no time limit of its own, until a listing says `accepted` or `refused` under the offer's own id. Only what the core took is sealed. One replacement runs at a time for an account: a second request is answered `conflict`, and the core is asked nothing.
- **Its answer says how the core and the vault each ended.** `{ ok: true, saved: true, inUse }` once the credential is sealed: `inUse` is false when the supervisor's connection is by then another than the one the core took the credential on, since a core that started meanwhile was handed the old one. `{ ok: true, saved: false, message }` when the core uses it and the vault could not seal it: it works until the core next starts, which only this answer and the shell's log say, and no listing. `{ ok: false, refused }` with the code of the core's check, which kept the old one. `{ ok: false, message }` when the seal failed and the connection is another by then. An offer is lost, and answered `unavailable` with nothing sealed, when its account went, when the listing holds no offer or another one in its place, and when the supervisor gives the core up.
- **`sources:remove { accountId }`** has the core remove the account (`sources.remove`), and only once the core has, drops every entry of the vault's under `source.<account>.` in one write, a later build's slots among them: no build needs what is left of an account the core removed. It answers `{ ok: true }` then, whatever became of them. Where the vault cannot read or write its file, the log names the account, and the entries under this build's slots go by their names at the first look that can drop them; one under a later build's slot then stays until a build that reads its slot looks.
- **What a window sends is held to the protocol's own schemas, strictly.** Anything else is refused before the shell's accounts are asked: a connection and a replacement in words for the user that repeat nothing of what was sent, a removal as `invalid_params`. The secrets must then be exactly one for each slot of the source, or for a replacement of each slot the listing names: any other set is `invalid_params`. A replacement for an account the core does not list, or does not run, is `not_found`.
- **Every call to the core has 15 seconds,** and is answered `unavailable` when it is given up, as each channel is while no core is ready. An account the core makes after all, for a connection that was given up, is removed. An offer the core takes after all is not followed: nothing is sealed, and a second try seals what the core then takes.
- **The shell keeps the vault and the core's accounts in step, in one direction each** (`reconcile.ts`). It looks on each new connection of the supervisor's, at each `sources.changed` and when a seal has ended: it reads `sources.list` once and the names the vault's file holds. Every entry of a source's account that the core lists no more is dropped. In a connection's first look that read the listing, and in no later one, it also removes each account that is there for want of a credential: one the core runs that was never set up, whose source needs a secret, of which the core holds none and the vault no entry under any slot, and that the shell is not connecting at that moment. So an account the command line made on the app's core is gone after that core's next start, unless it was set up by then or given a credential in Settings.
- **A vault file that cannot be read, and an entry the Keychain will not open, remove nothing.** Of such a file nothing is known: no entry is dropped and no account removed, and the shell's own seals and drops fail and leave it as it is. An entry that will not open is still an entry: its account stays, and its row says that Kuroko holds no credential for it. The limit is a key: one saved over a file that cannot be read replaces it, with every entry it held. An account that was set up then waits for its credential to be replaced, and one that was never set up is removed the next time a core is ready.
- **Looks are made one after another,** and any number asked for during one is a single look after it. A listing that could not be read is asked for again after 5 seconds only while a connection's first look is owed or an offer waits: otherwise the next change the core tells of has it read.
- **The log** (scope `sources`) carries account ids, sources' names, methods, codes and waits, and never a label, a person's name, a container or a secret. Of a seal or a drop that failed it carries the file system's code, the error's bare name for the Keychain, and `VaultError` for a file that cannot be read, of which the vault's own `file not read` says more. The shell's log cuts short only what is shaped like a model's key or follows `Bearer` or `Token`, so nothing may put a source's credential into a line.

## Answers and the question about the screen

**Answers are the core's.** A window asks with `answer.ask` on `core:call` and follows the answer as `answer.state`, `answer.citations`, `answer.line` and `answer.done` on `core:event`. What only the shell can do for an answer is in `src/main/answers`.

- `RunAnswers` is the answers of this run: the last hundred the app asked for, in memory alone. The relay tells it the id of each answer the app asks for, and the sources each `answer.citations` names, before any window hears of them.
- `answers:ids` lists those ids, oldest first, so a window that is made again reads each answer back (`answer.get`). An answer the core answers `not_found` for went with its meeting: the shell forgets it, lists it for no window and opens no source of it.
- `answers:open-source { answerId, n }` opens a cited source in the system browser (`sources.ts`). **A window names the answer and the source's number, never an address,** and keeps no address of a source. The shell opens only the address the core sent as that citation's, for an answer the app asked for, and only when it is `http` or `https`. The log gets why not and nothing of the address.
- `answers:ask-screen` takes a question, captures the screen (`services/capture.ts`) and asks the core with the picture as the question's image (`screen.ts`), through the relay's `ask`, which checks and times it as a window's call. When the screen cannot be captured it answers in words, and nothing is asked. The log says why: `sources_failed` when the capture itself failed, `no_source` when the Mac named no screen, or `empty_image`, which is what macOS gives where it has not allowed the capture.
- The screenshot shortcut, which nothing binds yet, asks `What is on my screen?` the same way. The result waits in the shell for the panel (`ScreenReplies`, `answers:screen`, `answers:screen-replies`).
- **An answer that arrives shows and activates no window.**

In the panel (`src/renderer/lib`, `src/renderer/windows/PanelAnswer.tsx` and `PanelWindow.tsx`):

- `answerState.ts` is the answers a window holds, as a reducer, and `answers.ts` has the hook `useAnswers`. An answer is held from the first thing known of it: an event can arrive before the reply to the call that asked.
- What the core has stored replaces what was heard. A window reads an answer back when it ends, when the window is made, when `answers.changed` names it, and each time a core is ready. An answer the core no longer has leaves the panel, and its question is not kept.
- `answerText.ts` has the words. Each set is a `switch` with no default, so a value the protocol gains fails the typecheck until it has its words and its mark.
- **Nothing in an answer becomes markup, a link or a picture.** `tests/plain-text.test.ts` fails when the interface's code draws one anywhere. Where an answer stands is a mark and words, never a number.
- The panel's other calls are `answer.cancel` (Stop), `answer.feedback` (the two verdicts) and `search.open`, which says what a source of an answer read back is when the user opens it.

In a live meeting:

- `liveMeetingId` in `meetingState.ts` is the meeting in session while the core says it is live. The box then sends its id beside the question (`boxQuestion` in `lib/panel.ts`), so the answer goes with the meeting. A question about the screen is asked outside the meeting either way.
- **What was heard is answered only when the user asks.** The Answer button, drawn only while a meeting is live, calls `answer.ask` with the meeting's id and no question (`answerHeard`). Nothing else in the app does, and no shortcut.
- Ask again asks by the answer's id (`again` on `answer.ask`). A window sends no words and names no meeting: where and how a question was asked is the core's to know. Only a question about the screen is put again in words, with another picture.
- When the core refuses with the message key `NO_QUESTION_HEARD`, the panel says that nothing was heard, and no model is asked (`refusalReducer` in `lib/refusal.ts`).
- `failureInWords` in `lib/unread.ts` has the words under each message key, and `tests/unread.test.ts` fails for a key the protocol exports that has no words.

## Settings and the settings window

- **The shell keeps five settings of its own** in `shell/settings.json` (`services/settings.ts`): what to listen to, which microphone, and three that have no control yet and keep their defaults. Those are hiding from screen capture (on), starting at login (off) and the global shortcuts (none bound). The core's settings are rows of its database.
- **A section of the settings window is one line** in `SECTIONS` (`src/renderer/windows/SettingsWindow.tsx`), with its component beside that file (`SettingsKeys.tsx` and the like) and its words and helpers in `src/renderer/lib`.
- The sections say the same of what they could not read (`lib/unread.ts`, drawn by `SettingsUnread.tsx`), in the words for the core's message key or the error's code, never a developer's message.
- **A window takes no list and no limit from the protocol's code.** The keys, roles, providers, efforts, limits, and the sources with their secrets are written out in those helpers, where the compiler or a test holds each to the protocol.
- Keys asks `secrets.status` after each change. What is typed goes to the shell on `vault:set` and is dropped from the window once saved, and the window logs nothing of a request that failed. The rows stay while the core is away: the shell takes a key whatever the core is doing.
- Models (`models.roles` and `models.embedding`) and Notes (`answer.notes`) read and write through `useCoreSettings`: `settings.get`, asked again at each `settings.changed`, and `settings.update`. No method tells a window which models a provider has, so Models lists none.
- Notes holds its draft above the sections (`NotesDraft`). It saves when the field or the section is left, and on `beforeunload`, which Electron runs for a window that is closed and not for one that is destroyed.
- No event says that a source was read or a model called, so Sources (`sources.list`), Usage (`usage.summary`) and Diagnostics (`health`) ask again every five seconds while the window is in sight. Sources also asks again at each `sources.changed`: the core tells of an account that was connected, checked, set up, paused or removed, and of a read only when its source refused the credential. Meetings (`meetings.list`, `meetings.get`, `meetings.delete`) asks again at each `meetings.changed`.
- **Sources draws a row for each account** (`SettingsSources.tsx` and the `SettingsSource*.tsx` beside it; the words and the rules are in `lib/sources.ts`). For one the core runs: a word for where it stands, who its credential acts as, what the last check said of the credential, what became of one offered in its place, its streams, and its controls. Which controls a row has, and which are switched off, is one function of the listing (`accountControls`): an account the core does not run, as the kept meetings' and a loaded workspace's, has none. A row and each form it opens are keyed by the account's id and send that id.
- What is typed into a secret's field goes to the shell on `sources:connect` or `sources:replace-credential`, and is dropped from the window once the shell took it. The form that adds a source is drawn only for a source the section offers (`offeredSources`), which is none for development. The form that replaces a credential waits by itself: the shell answers only once the core has settled the credential, so the row's other controls stay usable, the check among them, which settles an offer whose own check failed for good. The row keeps the shell's answer until its next request.

## The data folder and the environment

- **Everything the app stores is in one data folder** (`src/main/paths.ts`): `~/Library/Application Support/Kuroko` for the installed app, `Kuroko-dev` beside it for a run from the source tree, or wherever `KUROKO_HOME` points. Folders are created `0700` and files `0600`.
- The shell's log is `logs/shell.log`, the vault is `vault.json`, and its settings, the toolbar's position and Chromium's own files are under `shell/`. The core keeps its own files in the same folder: `logs/core.log`, `db/`, `backups/` and `run/`.
- **An installed app takes one thing from outside: `KUROKO_HOME`.** The log level (`KUROKO_LOG_LEVEL`), listening at start (`KUROKO_AUTOSTART=listen`, which begins a kept meeting) and the development server's address (`ELECTRON_RENDERER_URL`) are read only in a run from the source tree (`src/main/environment.ts`).
- No fuse covers what the Node and Chromium inside Electron read for themselves. So an installed app that finds any command-line argument, or any `NODE_*` variable but the one its own `Info.plist` sets, starts again without them before it opens its data folder. A proxy, more trusted certificates and Chromium's remote debugger all come in that way. Only the entry touches `process.env`.

## Logging

- The shell's log is written by `src/main/services/logger.ts`. Anything shaped like a key or a token is cut short before a line is written (`redact`).
- **Content stays out of the log.** Of an error the shell logs its code or its name and never its message, which could quote anything (`errorLabel`). Of a call it refused, the bridge logs the code, and the method only when it is a name from the protocol's table.
- A window's console warnings and errors, and what it sends on `app:log`, go to the same file.
- **Where a secret is typed, a window logs words alone.** A window's line is written with whatever it brings, and `redact` cuts short only what is shaped like a model's key or follows `Bearer` or `Token`. So a file of the interface in which a secret is typed or sent logs a level, a scope and a message that are each written out, and `tests/no-secret-logged.test.ts` fails when it logs anything else, on `app:log` or on its console.

## Packaging and signing

- **It is packaged for this Mac only** (`electron-builder.yml`): one signed app for Apple Silicon, with no installer and nothing published. `pnpm build:local` is the one way to package it, and packaging fails rather than leave the app unsigned.
- Fuses set in the binary stop it running as plain Node, taking Node options or Node's inspector from outside, or reading its source from anywhere but `app.asar`.
- Electron checks the archive against the hash kept in `Info.plist` only where the main process reads it. A helper process checks nothing, and the core runs in one, so the shell reads the core's file itself before each start of the core. A file changed between that read and the helper's own is not caught.
- No fuse stops Node loading compiled code from a folder that `NODE_COMPILE_CACHE` names, so the app's `Info.plist` has macOS set `NODE_DISABLE_COMPILE_CACHE`. macOS sets it for a start from Finder, `open` or login. The binary run directly is not covered.
- The entitlements (`resources/entitlements.mac.plist`) are JIT and audio input and nothing else, so macOS refuses any native library signed neither by Apple nor with the app's own certificate.

## What has been run by hand

The installed, signed app was run by hand with real keys on 2026-12-05 and 2026-12-06.

- The real Keychain sealed the vault and handed the keys back after restarts.
- The microphone and system audio both opened: system audio through the CoreAudio tap with AirPods as the output, and the built-in microphone in place of the AirPods' own.
- The question about the screen worked once the Screen Recording permission was granted and the app was started again.
- Not yet tried: echo with loudspeakers, and a real call.
- Not yet run by hand: the app on Electron 44.12.1, and the vault's sealing through the asynchronous calls on the real Keychain, where a key saved before must still open. The runs above were on 44.8.0, with the synchronous calls.
- Not yet run by hand, nor looked at in a window: the row of an account the core runs in Settings, Sources, with its controls and its forms, and a source's credential sealed with the real Keychain.
