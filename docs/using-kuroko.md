# Using Kuroko

What Kuroko does for its user today, what it sends to whom, and what to do when something goes wrong. The [README](../README.md) says in short what works and how to run it, [architecture.md](architecture.md) how the parts fit together, and [command-line.md](command-line.md) what each `pnpm kuroko` command does.

## Getting started

- **Kuroko is an app and its core.** The app shows a toolbar, a panel with an Answers tab and a Transcript tab, and Settings. It starts the core, a separate process that holds everything Kuroko knows. There is no network port.
- **The data folder** is `~/Library/Application Support/Kuroko` for the installed app, and `Kuroko-dev` beside it for a run from the source tree. If `KUROKO_HOME` is set, the app uses the folder it names instead. A `pnpm kuroko` command uses the development folder unless `--home` or `KUROKO_HOME` names another.
- **Save your keys first.** Open Settings from Kuroko's menu in the menu bar or with the gear on the toolbar: it opens on Keys. Kuroko needs one key to answer, OpenAI's or Anthropic's, and one to listen, AssemblyAI's or Deepgram's. Search by meaning needs OpenAI's.
- **Keys are kept in `vault.json` in the data folder, and so is a source's credential that you give Kuroko in Settings,** each sealed with a key that macOS keeps in your Keychain, so the file is of no use on another Mac or to another user. A saved key or credential is never shown again, and none is put in an argument, an environment variable, a log or a settings file.
- **macOS asks for two permissions.** Listening needs Microphone. Hearing what your Mac plays needs macOS 13 or newer and Screen & System Audio Recording, under System Settings → Privacy & Security. A question about your screen needs that one too: the first fails until it is granted and Kuroko has been quit and opened again, and the panel says how to allow it.
- **Kuroko's windows stay out of screenshots and screen sharing by default,** and nothing in the app changes that today. Hiding is best-effort, never a promise that nobody sees them.
- **Tried for real.** Kuroko was run by hand as the installed app with real keys on 2026-12-05 and 2026-12-06. OpenAI answers and embeddings, Deepgram speech-to-text, the Keychain, capturing system audio, the question about the screen and deleting meetings all worked. Anthropic and AssemblyAI have not been run against the real services. Not tried yet: echo with loudspeakers, a real call, and the check of each line by a second model.

## What leaves your Mac

No model runs on your Mac. The core calls only the providers you hold a key for: with no key it calls nobody, and it never falls back by itself to another provider.

- **The speech-to-text provider** gets the audio of your microphone and of what your Mac plays, each as its own stream, while a meeting listens. Kuroko itself stores and logs none of it.
- **The answer model** gets your question, up to eight excerpts from your sources, and your notes from Settings. In a live meeting it also gets what was said in the last two minutes, thirty lines at the most. A question about your screen carries a picture of it.
- **The model that checks a line,** the small model of the provider that serves Classifying, gets each line that names a source, once the line is shown, with your question and the answer's excerpts. With `answer.withdraw` on, a line that rests on search by meaning alone goes to it first, and is shown only if that model confirms it. In a live meeting the question can be the other side's last line, and nothing else that was said goes with it. Your notes and a picture of your screen never do.
- **The embedding model,** which needs an OpenAI key, gets each question, and the title and text of every chunk cut from your sources, the meetings you keep among them.
- **Linear,** once a Linear account is connected in Settings, Sources, gets your API key and read-only queries that name the teams you chose, the times read from and to, and the ids of items read again. They go to `api.linear.app` and nowhere else, and what is read becomes chunks like any other source's ([setup/linear.md](setup/linear.md)).
- **GitHub,** once a GitHub account is connected in Settings, Sources, gets your token and read-only requests that name the repositories you chose by their ids, the times read from, and the ids of the items whose history is read or that are read again. Each request says that it comes from Kuroko and names the version of GitHub's API. A check of your token also asks who the token acts as and which repositories it reads, and tries whether it may read issues and pull requests on one repository: the first you chose, or the first GitHub lists while you have chosen none. Every request goes to `api.github.com` and nowhere else, and what is read becomes chunks like any other source's ([setup/github.md](setup/github.md)).
- **Settings says under each key** what to switch on at that provider so that what Kuroko sends is neither kept nor used for training, or that nothing has to be.
- **Requests can go to another address,** such as a proxy: set `models.endpoints` or `stt.endpoints` with `pnpm kuroko settings set`, since no window can change them. An address has to be `https` or `wss`, or plain `http` or `ws` to your own Mac.

## Meetings

- **Listen on the toolbar starts a meeting.** While it runs, the toolbar shows its clock, Pause or Resume, Stop and Discard. Discard asks first and erases the meeting. Quitting Kuroko finishes the meeting first.
- **The Transcript tab shows the lines as they come:** You for your microphone, Them for what your Mac plays. Words still being said are dimmed until the finished line takes their place. A line is stored before it is shown as finished.
- **Its source menu chooses what is heard:** the microphone and system audio, as at first, system audio only, or the microphone only, which leaves the transcript without the other side. A choice made during a meeting starts the capture again.
- **Kuroko listens on the default microphone,** and there is nowhere to pick another yet. If the default input is a Bluetooth headset, it uses the built-in microphone instead, as it did with AirPods in the run with real keys.
- **An echo is left out.** A line your microphone only picked up from the speakers is stored marked as an echo, and kept off the Transcript tab and out of search. A line of one or two words is never taken for one. A line of yours waits a second for this check, and a crash in that second loses it.
- **Don't keep,** beside Listen, has the next meeting used live and then erased: nothing of it can be searched later. The toolbar marks it Not kept. A meeting you keep is searched like any other source, except by a question asked in that same meeting.
- **Pausing or stopping closes the streams,** which a provider bills while they are open. AssemblyAI is asked to end one that gets nothing for 30 seconds, as when your Mac sleeps.
- **With both speech-to-text keys saved, Kuroko uses AssemblyAI.** To choose, run `pnpm kuroko settings set stt.provider deepgram`. With no key for the provider you named, no meeting starts.
- **Removing or replacing the key a meeting listens with pauses it,** and the toolbar says so. Nothing more is sent with that key, and Resume goes on with the key saved then.

### If the core stops in a meeting

- **The meeting outlives it.** The app goes on capturing and keeps the last five seconds of each channel. A core that runs again carries the same meeting on and is sent those seconds first. A meeting that was not to be kept went with the core, so another begins in its place.
- **If the app has given up on the core, the meeting ends,** and the toolbar says that its lines so far are saved. What was stored of a meeting that was not to be kept is erased only when the core next starts: quit Kuroko and start it again.
- **A core that runs but does not answer** a Pause, a Stop or a Discard within 15 seconds ends the meeting in the app, which lets go of the microphone. A Listen not answered in that time is given up.

## Answers

- **Type a question into the panel's box and press Enter.** The core searches your sources and asks the model you have a key for. The panel says Searching, then Writing, and shows each line as it arrives, then Checking while the lines are checked. Stop ends the answer there.
- **An answer is plain text:** nothing in it is ever drawn as a link, a picture or markup. It never takes the keyboard from the app you are in.
- **Each line names its sources.** After a line come the numbers of its sources, listed below by number and title. Click a number for where the source is from and its day. Open opens it in your browser: only the address the core sent with that answer, and only a web address.
- **The two thumbs under a finished answer** tell the core whether it was right or wrong.

### How an answer ends

With a mark and words, never a score:

- **Cited,** or **Partial** when only part of the reply passed its checks, or when it rests on your screen alone.
- **Sources disagree:** nothing says which of them holds.
- **Not recorded,** with the reason: nothing was found, the sources changed while Kuroko was answering, the model's answer did not hold up against its sources, the question needs a deeper search than Kuroko has yet, or the model said that it is not recorded.
- **Failed,** with what happened and what to do, as when a key is missing or the provider limits requests. Ask again puts the question once more.
- **Interrupted:** the core stopped in the middle of the answer. Ask again.
- **Stopped:** the answer was stopped before it ended.

A question the core has not taken within 15 seconds is given up, and the panel says that the core is not running.

### What is checked, and what is not

- **A question is not always put to the model.** It is sent only when your sources hold one of its words, not counting words such as "what" and "the", or an issue key it names: otherwise the answer says that nothing was found. With `answer.withdraw` on (below), what search by meaning alone found is enough to send it. Nor is it sent while something the search found was edited at its source and is not indexed again yet.
- **Each line is checked before it is shown.** It has to cite an excerpt the model was sent, and every number, issue key and capitalised name in it has to be in an excerpt it cites. A line that fails is dropped, and a line that holds a link is never shown. Once an excerpt has changed at its source, no further line is shown.
- **The checks compare words, not what they mean.** A line that passes can still say what its excerpt does not: by leaving out a "not", by turning round who handed something to whom, or by putting a number to another thing. So the panel says that the lines are unconfirmed: read each with its source. A second, small model is asked about each line that names a source, once the line is shown, and Kuroko holds what it answers to the line's sources. What comes of it is an opinion: a line is confirmed or not confirmed. The panel says Checking until that model has answered, for at most two and a half seconds after the last line. Its sentence on unconfirmed lines then goes only when every line was confirmed: the panel does not show yet which line was, or why one was not.
- **A line the second model finds against stays on the screen,** not confirmed. Taking such a line back is built and switched off, because that model can object to a line that is right and nobody has measured how often: `pnpm eval record-checks` scores it on labelled lines with your key. No window can switch it on: `pnpm kuroko settings set answer.withdraw true` does. A line that is taken back is not stored. A first line that goes takes the lines under it along, and one side of a conflict the other, and the answer then says that nothing is recorded. The same switch has a line that rests on search by meaning alone wait for the second model: it is shown only once that model has confirmed it, up to two and a half seconds later, with the lines after it waiting behind it, and is never shown otherwise. The panel does not show yet that a line was taken back: the line stays until the answer has ended, and is empty after that.
- **An answer can rest on an older claim.** When the search brings the older claim alone, such as who led a project before it changed hands, nothing knows that a later message replaced it: the answer gives it and ends as Cited.
- **A reply can be cut off.** The core asks for 1,024 tokens of output at the most, the model's thinking included. A reply cut off for its length ends as the lines shown make it, or as Failed when none was shown. One whose provider failed ends as Failed and keeps its lines.

### Search by meaning

Under an answer the panel says when its search went by keyword only, and why: search by meaning is not set up, was too slow this time, or failed this time.

Search by meaning takes part in an answer only when the question's vector comes back within 900 ms; otherwise the answer rests on search by key and by word. Measured with a real key, that request took 195 to 330 ms when another had been made within about 15 seconds, and 570 ms to over 900 ms after a pause or as the first after a start, so the first question after a while may fall back to keyword search.

### In a live meeting

A meeting is live while Kuroko listens, not while it is paused.

- **A question you type goes with the meeting.** What was said in the last two minutes is context only, each line marked You or Them, without the echoes: no line of an answer may rest on it.
- **The Answer button answers the last thing the other side said** in those two minutes. It is on the box and on the Transcript tab while a meeting is live, and at no other time. The panel shows that line over the answer, marked Heard. A question you typed is marked You.
- **Nothing heard is answered unless you press Answer.** No keyboard shortcut does it, and no mode answers by itself. Nothing judges whether the line is a question: it is taken as one.
- **Your own words are never taken as the question.** When the other side said nothing in the last two minutes, the panel says so, no model is asked, and you can type the question instead.
- **An answer asked in a meeting is erased with the meeting,** and one still being worked out then is cancelled at once. It leaves the panel, and a line in its place says so.

### About your screen

- **The screen button beside the box** takes a picture of your screen and asks what you typed about it, or what is on it when the box is empty. It is asked outside the meeting, and goes to the model even when your sources hold nothing for it.
- **A line that rests on the picture alone is marked Screen only.** The core cannot read a picture, so the names and numbers in such a line are not checked, and the second model is not asked about it: such a line is never confirmed. An answer in which no line cites a source ends as Partial, never as Cited.

## Settings

A section says when it cannot show what the core holds, and fills in by itself once the core runs again. Sources and Usage ask it again every five seconds while the window is in sight, and Sources also whenever an account changes.

- **Keys.** Paste a key and save it, and its row says Saved once the core holds it. Remove takes it out of the vault and has the core forget it. A key the app cannot use is not saved, and the row says why.
- **Models.** Default leaves the model to Kuroko. To choose, pick a provider and type the model's name as the provider writes it, with an effort or, for the embedding model, the vectors' length: there is no list to pick from. A model that cannot be asked for No thinking is asked for low effort instead. Fast answers and Classifying are called today, the second to check the lines of an answer that name a source: a model chosen for Deep answers or Extracting changes nothing yet.
- **Notes.** Background an answer may draw on: your role, your team, the names you use, in at most 4,000 characters. They are saved with Save and when you leave the field, the section or the window, or quit.
- **Sources.** Each connected source, a meeting you keep among them: its state, its events and the chunks cut from them, the items that could not be read, and when each stream was last read through or that its last run, or its last look for deleted items, failed.
- **An account that Kuroko reads by itself has more in its row,** which the meetings you keep and a loaded workspace do not have. It says Finish setting up until what it reads is chosen, who its credential acts as, and what the last check of the credential found, such as that the source refused it, which permission it lacks, or the day it stops working. Beside a stream it says how far behind the stream is, from one hour on, until when its reading is limited, and how many items are set aside to be read again.
- **Its buttons.** Check the credential asks the source about it again. Choose what to read lists what the last check offered, with how far back to read: the form is there by itself once the credential has passed its check, until the account is set up, and leaving one out stops its reading and erases nothing. Pause and Resume let it rest and wake it, and Read again reads it now.
- **What is deleted at a source.** What the source says was deleted is erased here. A comment deleted at GitHub or Linear, the comments on a deleted item, and whatever the source no longer shows are hidden from search and answers, and their text stays on this Mac until you remove the account; what is hidden comes back when the source lists it again. Where a source does not say so as Kuroko reads it, Kuroko looks for what was deleted or no longer shows about once a day in each stream it reads, and later while the source cannot be asked or a look fails: a stream whose last look failed says so in its row. Nothing is looked for in a team or a repository you no longer read, in a repository that was deleted or that the token no longer reaches, or in a team or a repository the source refuses to the credential until a read of it works again: what they held stays until you remove the account, or until that read works. An issue moved between two teams you read can have its comments missing from search for up to a day.
- **When many items are missing at once,** more than 20 and more than a fifth of a stream, Kuroko changes nothing and asks. The row says, for each such stream, how many of the items Kuroko holds the source no longer lists: they may have been deleted at the source, or the credential may see less than it did. Ask about the missing items has Kuroko ask the source about each one: what the source says was deleted is erased here, and what it does not show is hidden from search and answers until the source lists it again. Leaving it alone changes nothing, and the next day's look decides anew.
- **Replace the credential** takes a new one in place of the saved one. Once a check has named who the account acts as, Kuroko has the source check the new one first, which can take a few minutes while it is reading, and keeps the old one unless the new one acts as the same person. Before that the new one takes the old one's place at once, and is checked next. The row then says what became of it. "In use until Kuroko next starts" is said once: the new credential works now and could not be saved, and Kuroko, quit and opened again, uses the one saved before, so replace it again once what kept it from being saved is put right. If the row says that the new credential has not been checked yet, press Check the credential: Kuroko then asks the source about it again.
- **Remove asks first.** What Kuroko read through the account leaves search at once and is removed from the database in the background, and an answer that quoted it loses those words as that happens, moments later. The account's credential is dropped from this Mac. Where Kuroko cannot read or write `vault.json` at that moment, the credential stays in that file until Kuroko can. A backup of the database made before an update can still hold what was read, until newer backups replace it: delete the files in `backups/` to remove it there too. Nothing changes at the source.
- **Add a source** offers Linear and GitHub: choose one, paste its key or token, and press Add. Kuroko asks the source about it, and the account's row then offers what to read, as above. What to make at each source is in [setup/linear.md](setup/linear.md) and [setup/github.md](setup/github.md). The sample workspace is loaded from the command line: `pnpm kuroko seed <folder>` loads a workspace folder, such as `fixtures/workspaces/small`, into the development data folder. For the installed app, quit it first and name its data folder with `--home`.
- **Meetings.** The meetings that are over, by day. Open one to read every line kept of it, echoes marked. Delete asks first.
- **Usage.** Calls, tokens and cost by role, for today and the last seven days. A cost is Kuroko's own sum at the providers' list prices, of the calls whose cost is known, and not your bill. It reads Unknown where no call's cost is known, and `< $0.0001` for one too small to show. A line's check that came late, or was cut off with its answer, is a call whose cost is not known, so the sum for Classifying can read lower than the provider bills. Nothing of what was asked or answered is stored with a call.
- **Usage also shows what speech-to-text came to,** by provider: streams, audio sent, time open and cost, for today and the last seven days. Deepgram is priced by the audio a stream was sent and AssemblyAI by the time it was open, at the pay-as-you-go list price read on 2026-12-06, which is not your bill and has not been held against one. A cost counts only the streams Kuroko could price, and reads Unknown where it could price none. Deepgram's price is a promotion that its pricing page ends on 2027-02-13: a stream opened after that day, by UTC, is not priced and stays so, and a later version of Kuroko with a newer price prices only the streams opened under it. Time your Mac slept with a meeting in session counts as time open, which overstates AssemblyAI's cost. Nothing of what was said is stored with a stream.
- **Diagnostics.** Whether the core is running, why it is being started again, and what to do once it is left stopped. Search by meaning says Available whenever the database's vector extension is loaded, also while no OpenAI key is set.

## Models

| Your key | Answers | For a minute after that model fails | Vectors |
|---|---|---|---|
| OpenAI | `gpt-6.2-sol`, low effort | `gpt-6-luna` | `text-embedding-3-small`, 512 numbers |
| Anthropic alone | `claude-sonnet-5-5`, low effort | `claude-haiku-5-5` | None: Anthropic has no embedding model |

- **With both keys set,** OpenAI serves every role you have not given to Anthropic.
- **A role you give to a provider** fails without that provider's key, saying which key. The one exception is Classifying: with no key for it no line is checked, each stays not confirmed, and nothing says so.
- **After three tries in a row that failed or took too long,** answers go to the same provider's small model for the next minute, and are checked as any other. An answer you gave to that small model yourself has no second one: its calls fail at once for that minute, and nothing is sent. The check of a line has no second model either: after three late checks in a row no line is checked for a minute.
- **Vectors follow the chunks.** With an embedding model and its key, every chunk is embedded in the background, and until it has its vector it is found by keyword. A change of the embedding model or of the vectors' length embeds every chunk anew.

## Deleting, and what is really erased

- **A meeting you do not keep** is deleted with its lines when it stops, when the app goes away, when the core stops, or when the core next starts after a crash. After an update the core deletes it before it copies the database, so no backup holds it.
- **Discard on the toolbar and Delete in Settings erase a meeting at once,** from the database and from search. The answers asked in it go too. An answer asked elsewhere whose model was sent the meeting's text is shown without its lines, and the panel says why, as it does when a source deletes what an answer was written from.
- **What a source deletes leaves search as soon as the core has read of it.** An item that was deleted at its source, or that the source no longer shows, is found by no search from the moment the core stores that. A comment made on it and a thread it opened are not found either until each is indexed again without it, which the core queues at once. The comments on a deleted issue, pull request or document are hidden with it, at the same moment. An answer written from a deleted item is shown without its lines from that moment. So is one written from a comment made on the item, which the model was sent under the item's key and title, and one written from a thread a deleted message opened, which was sent under that message's opening words. A request that was on its way to a model at that moment is not called back.
- **What stays** is a row saying that a line existed, with nothing of what it said, nor a hash of it. A meeting that was listened to also leaves a row for each of its speech-to-text streams: when it was opened, its channel, its provider and model, how long it was open, how much audio it was sent, whether it was given key terms and what that cost. Such a row no longer names the meeting and holds nothing that was said.
- **On disk,** what is deleted is overwritten in the database where it was stored. The file can still hold an older copy of a passage of it, made when the database last rearranged a part of the file, and the search index can keep a word of it, or the beginning of one: no search finds either, each stays until that part of the file is written over, and a backup made meanwhile can carry them. The log file beside it, `db/kuroko.db-wal`, holds the old pages until the core empties it: two seconds after the erasure, ten at the most after the first of several, or as the core stops. When the core is in the middle of a piece of background work at that moment, such as a read of a source, it empties the file as soon as that piece has ended and, in a live meeting, the short rest that follows it. It cannot while another program reads the database, and tries again later. This holds for anything the core erases, such as a message deleted at its source.
- **A backup can still hold a deleted meeting.** Before an update changes the database, the core copies it into `backups/` in the data folder, and keeps the three newest copies. A copy made while a kept meeting was in the database holds its lines until newer copies replace it: delete the files in `backups/` to erase them there too. The question before a delete says so. A copy also holds what the update it was made before went on to erase from the database, such as what an earlier version had still kept of an item its source had deleted, and deleting the files in `backups/` erases that too.

## When something goes wrong

- **The core stopped.** The app starts it again: after 1 second, then 2, then 5, then 10. If it stops five times within two minutes, the app leaves it stopped, and Kuroko's menu in the menu bar says so and offers to open the logs. Quit Kuroko and start it again.
- **The core is slow to start.** One that is not ready within 120 seconds, time enough to migrate a large database after an update, is stopped and started again, and counts as one that stopped.
- **`pnpm kuroko serve` on the app's data folder** keeps the app's core from starting there: a data folder has one core.
- **A key is missing.** Listen starts no meeting, and an answer ends as Failed. Each says so, with a button that opens Settings.
- **A key cannot be saved or opened.** When the Keychain cannot seal a key, it is not saved, and Settings says so. A key that can no longer be opened, as after `vault.json` was moved to another Mac, counts as not set: save it again.
- **A source's credential cannot be saved or opened.** A source whose credential cannot be sealed is not connected, and Settings says why. An account whose saved credential no longer opens stays, reads nothing and says so in its row, until its credential is replaced.
- **Kuroko cannot read `vault.json`.** It then saves no source's credential and leaves the file as it is, since the file may still hold what you saved: make it readable, or move it away to start again with nothing saved. Saving a key replaces the file all the same, which drops every key and credential saved in it. From Kuroko's next start at the latest, each account says that Kuroko holds no credential for it, until its credential is replaced, and one that was never set up is removed.
- **A source does not open.** The microphone and what your Mac plays are opened side by side, and a meeting listens on whichever has opened. When one has not opened after five seconds, or stops and cannot be opened again, the toolbar and the Transcript tab say so: pausing and resuming tries again.
- **A source is silent.** When the microphone or your Mac's audio sends no sound at all, the toolbar and the Transcript tab say so. Check that the microphone is not muted, and where the call's sound goes.
- **Speech-to-text fails.** A stream that fails, or takes audio and says nothing for five seconds, is opened again and sent the channel's last five seconds again. A channel that fails five times in a minute pauses the meeting, as does a provider that refuses the key. Resume tries again.
- **The audio capture stops by itself.** Kuroko starts it again, and pauses the meeting if it keeps stopping. Resume tries again.
- **The logs** are in the data folder: `logs/shell.log` is the app's and `logs/core.log` the core's. Kuroko's menu and Diagnostics both open the folder.
