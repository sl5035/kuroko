# The check of key terms

A check done by hand, with your own speech-to-text key, on a build of `dev`. It answers one question: does the provider write your team's names right more often when Kuroko sends them as key terms? Key terms are off until you switch them on. Run this check first, and leave them on only if more names are heard right with them.

The check takes about twenty minutes: one recording of two minutes, played twice.

## Ten names

Choose ten names your team says in meetings and a recogniser is likely to get wrong. Write each as a transcript should show it, in 2 to 50 characters.

- **1 to 6:** people.
- **7 and 8:** a project or a product.
- **9 and 10:** a repository or a service.

Write them into a copy of the script below, on paper or in a file outside the repository. **A copy that holds real names is never committed,** and neither is the recording.

## The script

Read it aloud once, at the pace of a meeting, and record it to an audio file with any recorder. Each name is said three times, so the recording holds 30 names.

> Good morning, everyone. Before we start: **[name 1]** is out until Thursday, so **[name 2]** is running this meeting.
>
> First, the status of **[name 7]**. **[name 3]**, where do we stand?
>
> We finished the migration plan for **[name 7]** yesterday, and **[name 4]** reviewed it last night.
>
> The open question is whether **[name 9]** can take the extra load, or whether we move the job into **[name 10]** first.
>
> I asked **[name 5]** about that. The answer was that **[name 10]** needs two more weeks, so we stay on **[name 9]** for now.
>
> Fine. Then **[name 2]**, can you write that down as a decision and tell **[name 6]**?
>
> Next, **[name 8]**. The customer demo is on the fourteenth, and **[name 6]** still needs test data from **[name 3]**.
>
> I can send it today. **[name 4]**, do you want to pair on the import this afternoon?
>
> Yes, after three. One more thing on **[name 8]**: the on-call rota changes next week, and **[name 5]** takes the first shift.
>
> Last point. **[name 1]** asked us to pick an owner for the incident review. Any volunteers?
>
> Before we close, a quick round. **[name 3]**, anything blocking you?
>
> Only the access to **[name 9]**. **[name 1]** said it would be sorted out by Friday.
>
> **[name 4]**?
>
> Nothing from me. I am waiting for **[name 2]** to approve the change to **[name 10]**.
>
> **[name 5]** and **[name 6]**, you two are on **[name 7]** and **[name 8]** next week. Is that still right?
>
> Yes, that is still right. Thanks, all. That is everything for today.

## Two runs

Wear headphones, so that the recording reaches Kuroko as the other side's audio alone and not through the microphone as well.

1. **Without key terms.** In Settings, under Key terms, leave Send key terms off. Start a meeting that is kept, play the recording to its end, and finish the meeting.
2. **With key terms.** Type the ten names into Your own terms, one to a line, and save. Switch Send key terms on. In Settings, under Calendar, leave Brief off, so that no invited name joins the list. Start a second meeting, play the same recording, and finish.

Before counting, read the core's log (`logs/core.log` in the data folder) for the second run. It holds a line `keyterms_given` for each stream, with the number of terms it was given, which is ten or more: your sources add names of their own. The run counts only if the provider took the list.

- **At Deepgram** a line `keyterms_taken` follows each `keyterms_given`. The run does not count if a line `keyterms_refused` stands there instead (its `code` says why), if a line `provider_error` with `configuring: true` does, or if no `keyterms_taken` follows at all: the provider then listened for none of the list, or for a part of it.
- **At AssemblyAI** no line says that the list was taken. A line `keyterms_dropped` says that the provider twice ended a stream of the channel it names over what it was sent, and that this channel went on without key terms: the run does not count. If the second meeting pauses by itself (a line `paused` with `stt_failed`), run it again with Send key terms off before you conclude anything.

## Counting

Open each meeting in Settings, under Meetings, with your copy of the script beside it.

- A name is heard right when the line shows it letter for letter as you typed it. Capitals do not count.
- A name written as other words, in two parts or with another spelling is wrong.
- Each run has 30 names to find. Write down both counts, such as "19 of 30 without, 27 of 30 with".

If the second count is the higher, leave Send key terms on. If it is not, switch it off: the names would go to the provider, and at Deepgram be paid for, with nothing gained.

## What else to write down

- **The provider and the date,** beside the two counts, under "What has been run by hand" in `docs/desktop.md`.
- **At Deepgram, what its console shows of the second run.** Kuroko asks Deepgram to leave key terms out of its records of your account's use. Deepgram documents that for terms sent in a stream's address, and Kuroko sends them in a message. Open the request in the console's usage log and note whether the names are shown, shown as `[REDACTED]`, or absent. Until that is noted, no page of Kuroko's says that Deepgram keeps no record of them.

Afterwards, delete the two meetings under Meetings, and the recording when you no longer need it.
