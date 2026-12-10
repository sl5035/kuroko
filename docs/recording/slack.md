# Recording Slack

A recording is what a throwaway Slack workspace answered when Kuroko's Slack connector read it, as the connector's tests read a source. Once the connector's suite test names the file, as it names the one written from Slack's reference, the tests play it back to the connector, so the connector is held to what Slack really says and not only to Slack's reference. This page is the scenario the recording is made by: what to stage in the workspace, the commands that read it, and what they must print. You stage the workspace and run the commands; whoever builds Kuroko with you runs the tests on what they wrote, and commits it.

The commands send Slack nothing but reads, and write nothing but `fixtures/recordings/slack/recorded.json` and, beside it, the shape of Slack's answers in `recorded.shape.json`. Run them from the root of a checkout of Kuroko once `pnpm install` has run, on a Mac whose clock is set automatically.

## The workspace, and what of it stays in the file

- **A throwaway workspace** on Slack's free plan, signed up for with an email address made for it alone, whose part before the `@` is made-up words: Slack can take a member's handle, and the address of the picture it draws for a profile that has none, from the email address they signed up with, and both stand in what it says of them.
- **Its name** is one made-up word and a number in small letters, such as `figtree41`, so that it stands nowhere else in what Slack says, since every place it stands is written over. Its address, `<address>.slack.com`, where you sign in to it, is best the same text as the name.
- **Your profile** has a full name of two made-up words and the display name `juniper-kestrel`, and nothing else: no photo, title, phone, pronouns or status. Set it first: from the first step of the scenario on, nothing in it may change.
- **The app** is made from the manifest without direct messages and installed, as [Connecting Slack](../setup/slack.md) says. Its user token is the secret the commands read.

**What stays in the file.** The workspace's name is written as `tallybrook-dev` wherever Slack says it, inside its address and a channel's name too. The ids Slack gives the workspace, you and the channels stay: nobody can look them up without a token of the workspace. Your full name, your handle, the time zone your profile is in and your picture's address stay as Slack gives them. The workspace holds the scenario and nothing else, and once the recording is committed it has served: it can then be deleted.

## What may be typed into it

- Every name and every text is made up: the tables below give them, and your display name is one of them.
- No text holds the word `token` or `bearer` before another word. The recording takes `token expired` for a credential, as Kuroko's log does, and is then not written.
- No address is typed into a message, no link is pasted, since Slack would add a preview of its page, and no file is attached.
- The two channels get no description and no topic: Slack would post a notice of each into the channel, which counts in a page that Kuroko reads.

## The steps, and the waits between them

**First, the first group of changes,** in this order:

| # | Where | What |
|---|---|---|
| 1 | the workspace | a public channel `pier-notes` and a private channel `basalt-wicker`, both made by you, with nobody added |
| 2 | `#pier-notes` | the message `The pier schedule moves to Thursday.` |
| 3 | `#pier-notes` | the message `Who takes the night shift?`, and in its thread the reply `I can take Tuesday.` |
| 4 | `#basalt-wicker` | the message `This line is removed.`, then deleted |
| 5 | `#basalt-wicker` | the message `fennel-osprey is the code name for the move.` |
| 6 | `#basalt-wicker` | the message `Budget agreed at four.`, edited to `Budget agreed at five.` as soon as it is posted: within the second it was posted in, if your hand allows |

**Then the pause.** Change nothing for five minutes. Two to three minutes in, run this and keep the line it prints: it is `<during>` in the commands below.

```
date -u +%Y-%m-%dT%H:%M:%S.000Z
```

**Then the second group,** in this order:

| # | Where | What |
|---|---|---|
| 7 | `#pier-notes` | message 2 edited to `The pier schedule moves to Friday.` |
| 8 | `#pier-notes` | in the thread of message 3, the reply `Wednesday works too.` |
| 9 | `#pier-notes` | the message `Night shifts are settled.` |
| 10 | `#pier-notes` | the message `@juniper-kestrel the notes are in #basalt-wicker; read heron-quarry first.`, the name and the channel each picked from the list Slack offers as you type them |
| 11 | `#basalt-wicker` | the message `Draft plan, to be withdrawn.`, and in its thread the replies `First comment on the draft.` and `Second comment on the draft.` |
| 12 | `#basalt-wicker` | message 11 deleted, its replies left as they are |

**Two minutes after the second group's last change,** run the two probes, then the pass, and hold the pass's output against this page. Slack is recorded in one pass: its connector neither lists what a channel holds nor asks for a message by its id, so nothing is removed after the pass and no second pass follows.

Not staged here: another person's message, a bot's message, a direct message, a channel shared with another company, a token that lacks a scope, and a limit. The connector's tests take them from answers written from Slack's reference.

**Why the waits, and this order.** The connector leaves the newest five seconds of what Slack shows unread, and Slack gives an edit's time in whole seconds, so two minutes on each side of `<during>`, and before the probes, keep every change clear of an edge. As it checks the pass, the suite reads the workspace again, as it stood at `<during>` and after: from the start of the pass to its end nothing may change in the workspace, and what changed between `<during>` and the pass must come out the same in both reads. So nothing that stood at `<during>` is deleted after it: Kuroko finds such a deletion only in a read that remembers the message, which the pass, reading once, does not make. The deleted message is posted after `<during>`, since Slack dates a deletion it shows by the moment it is asked, which a read as of `<during>` would place after that moment. And nothing in your profile changes from the first step on: Kuroko reads the people once a day, so one of the two reads would see the change and the other not.

## The commands

The token is never typed into a command. Before the first one, run this, paste the token and press Return: the token is neither shown nor kept in the shell's history.

```
read -rs KUROKO_RECORD_SLACK_USER_TOKEN && export KUROKO_RECORD_SLACK_USER_TOKEN
```

In the commands, `<pier-notes id>`, `<basalt-wicker id>`, `<during>` and `<name>` stand for your own. The ids are the channels', which the first probe prints. `<name>` is the workspace's name: it is typed into a command, so it is in the shell's history, and in the first line `pnpm` prints, which begins `$` and repeats the whole command. What you hand on is the lines from `probe of` or `first pass at` down, and a line that begins `kuroko recorder:`; never the line that begins `$`.

**The probe,** first with no channel, to learn the channels' ids:

```
pnpm eval probe slack --reads /api/auth.test --header x-oauth-scopes
```

Then with them:

```
pnpm eval probe slack --container <pier-notes id> --container <basalt-wicker id> --reads /api/auth.test \
  --header x-oauth-scopes --during <during>
```

**The pass:**

```
pnpm eval record slack --container <pier-notes id> --container <basalt-wicker id> --reads /api/auth.test \
  --header x-oauth-scopes --options '{"pageSize":2}' --during <during> \
  --planted juniper-kestrel --planted basalt-wicker --planted fennel-osprey --planted heron-quarry \
  --replace '<name>=tallybrook-dev'
```

Where the workspace's address is not its name, add `--replace '<address>=tallybrook-dev'` at the end of the pass's command, with the part of the address before `.slack.com`.

What each flag is for:

- `--container` names a channel that is read, by its id.
- `--reads /api/auth.test` is where the connector posts its one request that is not a `GET`, which asks who the token acts as and changes nothing.
- `--header x-oauth-scopes` keeps the header in which Slack names the token's scopes. Without it the check sees none, and says that every one is missing.
- `--options '{"pageSize":2}'` has a page hold two messages in place of the two hundred the connector asks for, so that a channel is read in more than one batch, which the tests need. The probes are typed without it.
- `--during` is the moment between the two groups of changes.
- `--planted` names the made-up texts the scenario put into the workspace: your display name, the private channel's name, and a word at the start of one message and in the middle of another. The tests check that no log record or error of Kuroko's ever holds them.
- `--replace` gives a text of the workspace, and the made-up text written in its place.

## What the output must show

**The first probe** says `check: passed; identity named; 0 permissions missing; <n> containers offered`, then a line `container <id> public` or `container <id> private` for each channel you are in: those Slack made with the workspace, `#pier-notes`, and `#basalt-wicker`, the one that is private. Open `#pier-notes` in Slack in your browser: the address ends in its id.

**The second probe.** For whoever builds Kuroko with you, its lines show:

- the scopes Slack names for the token, in the line `POST slack.com/api/auth.test 200 x-oauth-scopes=…`;
- the first read of each stream, from no cursor: `#pier-notes` with `6 events` and `message upsert: 6, 4 after <during>`; `#basalt-wicker` with `5 events`, `message tombstone: 1, 1 after <during>` and `message upsert: 4, 2 after <during>`; `people` with `person upsert: 2, 0 after <during>`; and `0 events` in each read after the first;
- from the line that begins `shape`, how the shape of Slack's answers differs from that of the file written from Slack's reference: the paths gone, of another type and new.

**The pass** must say, after its first line, `first pass at …: the feed holds 13 versions of 13 objects`:

- you, as a `person` named `juniper-kestrel`, and Slackbot;
- in `#pier-notes`, whose id begins each of its messages' ids, messages 2, 3, 9 and 10 and the replies of 3 and 8, by their first words, message 2 as `The pier schedule moves to Friday.`;
- in `#basalt-wicker`, messages 5 and 6, the second as `Budget agreed at five.`, the two replies of 11, and message 11 itself marked `deleted`, with no words;
- each of those thirteen with `1 version`: one read of Slack shows one version of a message;
- nothing of message 4, and no notice that you joined a channel;
- a line `"tallybrook-dev" stands for a text of the account in <n> responses` for each `--replace`, each with `<n>` at least 1;
- `the shared suite: 14 of 14 checks pass on the source as it answers`;
- `asked the source <n> times, and wrote …/fixtures/recordings/slack/recorded.json`, with no line after it.

Then this must print `0`: nothing in the file holds the workspace's name. Any other number is to be handed on: commit nothing.

```
grep -ci '<name>' fixtures/recordings/slack/recorded.json
```

What the core's page lists for the first run with a token, the file shows: the second of message 6's edit beside the time it was posted, the deleted message 11 in its channel and in its thread, the reply counts on messages 3 and 11, which end of a channel a page of two begins at, and whether the second page of message 3's thread begins with message 3 again.

## When a command stops or fails, and afterwards

A command that stops says why in one line that begins `kuroko recorder:`, and writes nothing: a file of an earlier pass stays as it was. The pass can be made again whenever the cause is cleared, as long as nothing in the workspace has changed since the second group. A cause that needs the workspace changed needs the scenario staged anew: hand the lines on, and whoever builds Kuroko with you says how.

- `set KUROKO_RECORD_SLACK_USER_TOKEN to the throwaway account's secret`: the variable is not set in this shell. Set it as above.
- `the options cannot be read`, or a line that names a flag: the command was mistyped. Nothing was asked.
- `the moment inside the scenario, …, has not come yet`: `<during>` was mistyped.
- `a POST to slack.com/api/auth.test was not sent: a recorder only reads`: `--reads /api/auth.test` was left out.
- `the source says of the credential: forbidden`: the token lacks a scope of the manifest, or `--header x-oauth-scopes` was left out. `auth_failed`: the token is not the app's user token, or Slack revoked it.
- `slack.com answered GET … with <status>: a recording holds no refusal`: Slack refused or limited a request, as a `429` says. Wait a minute, and make the pass again.
- `the credential does not offer 1 of the containers named`: an id is not one the first probe printed.
- `… of the planted texts are in nothing the source said`: your display name, the private channel's name, or message 5 or 10 is not as the tables give it.
- `1 of the texts to replace are in nothing the source said`: the line above it names the made-up text whose own was never met: `<name>` was mistyped. With both `--replace`, it says `2 of` where both were mistyped. Both write `tallybrook-dev`, so where only one of the two was mistyped the pass goes on: run the `grep` above with `<address>` too.
- `a made-up text holds a text of the account that is to be replaced: choose another`: `tallybrook-dev` holds the workspace's name, which needs another name.
- `the connector asks not to be read again before …: record then`: a channel holds more than the tables put into it, and its read asks Slack more than its pace lets go at once.
- `the connector of slack neither lists what it holds nor answers by id: its first pass is its recording`: `--after-removals` was typed, which Slack has no use for.
- `the recording was not written: it holds …`: something in the workspace has the shape of what no recording may hold, and the finding says what kind. Remove it from the workspace, or add a `--replace` for it, and make the pass again.
