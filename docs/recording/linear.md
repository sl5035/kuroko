# Recording Linear

A recording is what a throwaway workspace of Linear answered when Kuroko's Linear connector read it, as the connector's tests read a source. Once the connector's suite test names the file, as it names the one written from Linear's documentation, the tests play it back to the connector, so the connector is held to what Linear really says and not only to Linear's documentation. This page is the scenario the recording is made by: what to stage in the workspace, the commands that read it, and what they must print. You stage the workspace and run the commands; whoever builds Kuroko with you runs the tests on what they wrote, and commits it.

The commands send Linear nothing but reads, and write nothing but `fixtures/recordings/linear/recorded.json` and, beside it, the shape of Linear's answers in `recorded.shape.json`. Run them from the root of a checkout of Kuroko once `pnpm install` has run, on a Mac whose clock is set automatically: Kuroko reads Linear by this Mac's clock.

## The workspace, and what of it stays in the file

- **A new workspace on Linear's free plan,** made with an email address you use for nothing else. Name it `Larkfield Trial`, with the address `larkfield-trial`, or another made-up word where Linear says that one is taken. Your full name in it is `Robin Example`, and your username `robin`.
- **Two teams.** The team Linear makes with the workspace, which may hold sample issues of Linear's own, is renamed `Operations` with the key `OPS`, and is never read. A second team, `Engineering` with the key `ENG`, is where everything below happens.
- **A personal API key,** made as [Connecting Linear](../setup/linear.md) says, with Read alone, and for all teams: the probe has to see both.

**What stays in the file.** The email address is written as `robin@example.test` wherever Linear says it. Your full name, your username and the workspace's address are written as they are, in the address of every issue, comment, project and person, which is why all three are made-up words from the start. The ids Linear gives its teams, its items and you stay too. The workspace holds the scenario and nothing else, and once the recording is committed it has served: deleting it ends what those ids lead to.

## What may be typed into it

- Every name and every text is made up: the tables below give them.
- The email address, which is replaced, is plain ASCII.
- No title or text holds the word `token` or `bearer` before another word. The recording takes `token expired` for a credential, as Kuroko's log does, and is then not written.
- An address typed into the workspace is a made-up one that ends in `@example.test`. No file is attached, and no link with a key in it is pasted.
- No team's key is `SK`, so that nothing Linear says of it has the shape of a model provider's key.

## The steps, and the waits between them

**First, the first group of changes,** all in `ENG`:

| | What | Its text |
|---|---|---|
| A | an issue | `Rotate the signing keys`, with the description `Tracked as wren-lattice.` |
| B | an issue | `Draft the rollback note` |
| C | an issue | `Archive the old dashboards` |
| D | an issue | `Remove the staging banner` |
| E | an issue | `Check the export job` |
| F | an issue | `Rename the billing queue` |
| G | an issue | `Write the handover page` |
| | a comment on A | `Agreed in the review: sorrel-anchor.` |
| | a comment on D | `Parked until the banner is gone.` |
| | a comment on F | `Needs a second pair of eyes.` |
| | a project of `ENG`, with no issue in it | `Cutover` |

**Then the pause.** Change nothing for five minutes. Two to three minutes in, run this and keep the line it prints: it is `<during>` in the commands below.

```
date -u +%Y-%m-%dT%H:%M:%S.000Z
```

**Then the second group:**

- A moved to the status In Progress.
- B assigned to you, with a due date.
- The comment on A edited to read `Agreed in the review: sorrel-anchor. Confirmed on Thursday.`
- A comment on C, `Checked with the team.`, and no other change to C.
- D deleted, which puts it in Linear's trash.

**Two minutes after the second group's last change,** run the two probes, then the first pass, and hold the first pass's output against this page.

**Then the removals, and nothing else:** E deleted, and F moved to `Operations`. The comment on F goes out of sight with it.

**A minute after the last removal,** run the second pass, and hold its output against this page.

Not staged here: a bot's comment, which needs an integration in the workspace, and a key that lacks a permission. The connector's tests take a bot's comment from answers written from Linear's documentation, and a key that lacks a permission from answers made up from the word Linear's SDK has for it.

**Why the waits.** The connector leaves the newest five seconds of what Linear lists unread, and reads the last minute again, so two minutes on each side of `<during>`, and before each pass, keep every change clear of an edge. From the start of the first pass to the end of the second, nothing but the removals may change in the workspace. The second pass plays back what the first heard, and asks Linear only who the key acts as and which teams it reads, as a check of the key does, then what it lists and each item by its id, so any other change shows there alone, disagrees with what was heard, and a check fails.

## The commands

The key is never typed into a command. Before the first one, run this, paste the key and press Return: the key is neither shown nor kept in the shell's history.

```
read -rs KUROKO_RECORD_LINEAR_API_KEY && export KUROKO_RECORD_LINEAR_API_KEY
```

In the commands, `<team id>`, `<since>`, `<during>` and `<email>` stand for your own. `<team id>` is the id of `ENG`, which the first probe prints. `<since>` is a moment before you made the workspace, written as `<during>` is: midnight UTC of the day before, such as `2026-12-07T00:00:00.000Z`. The email address is typed into a command, so it is in the shell's history, and in the first line `pnpm` prints, which begins `$` and repeats the whole command. What you hand on is the lines from `probe of`, `first pass at` or `second pass:` down, and a line that begins `kuroko recorder:`; never the line that begins `$`.

**The probe,** first with no team, to learn the ids of both:

```
pnpm eval probe linear --reads /graphql
```

Then with the id of one of them:

```
pnpm eval probe linear --container <team id> --reads /graphql --header x-complexity \
  --header x-ratelimit-requests-limit --header x-ratelimit-complexity-limit --since <since> --during <during>
```

**The first pass:**

```
pnpm eval record linear --container <team id> --reads /graphql --header x-complexity \
  --header x-ratelimit-requests-limit --header x-ratelimit-complexity-limit --since <since> \
  --options '{"pageSize":3}' --during <during> --planted wren-lattice --planted sorrel-anchor \
  --replace '<email>=robin@example.test'
```

**The second pass** is the first pass's command recalled from the shell's history, with `--after-removals` at its end:

```
pnpm eval record linear --container <team id> --reads /graphql --header x-complexity \
  --header x-ratelimit-requests-limit --header x-ratelimit-complexity-limit --since <since> \
  --options '{"pageSize":3}' --during <during> --planted wren-lattice --planted sorrel-anchor \
  --replace '<email>=robin@example.test' --after-removals
```

What each flag is for:

- `--container` names the team that is read.
- `--reads /graphql` is where the connector posts its queries. Nothing is posted anywhere else, and no request that holds the word `mutation`, as every change asked of Linear does, is ever sent.
- `--header` keeps three headers of Linear's answers beside those of the key's budgets, which are kept anyway: what a query cost, and how large each budget is.
- `--since` is the moment no older issue, comment or project is read from. The people are read whole, and the listing names every object a team holds.
- `--options '{"pageSize":3}'` has a page hold three items, in place of the fifty, or two hundred and fifty for a page of ids, that the connector asks for. The issues are then read in more than one batch and listed in more than one page, which the tests need. The probes are typed without it: they ask for pages of the size every user gets.
- `--during` is the moment between the two groups of changes.
- `--planted` names the made-up texts the scenario put into the workspace. The tests check that no log record or error of Kuroko's ever holds them.
- `--replace` gives a text of the workspace, and the made-up text written in its place.
- `--after-removals` makes the second pass.

## What the output must show

**The first probe** says `check: passed; identity named; 0 permissions missing; 2 containers offered`, then a line `container <id> …` for each team.

**The second probe.** `ENG` is the team under whose `read 1 of issues:<id>` a line says `issue upsert: …, 2 after <during>` or `3 after <during>`: nothing in `Operations` changed after `<during>`. If the line says otherwise, run the probe again with the other id. For whoever builds Kuroko with you, its lines show:

- what Linear counted for each query, as `x-complexity=<n>` on the lines that begin `POST api.linear.app/graphql Issues 200`;
- the size of the key's two budgets, as `x-ratelimit-requests-limit=<n>` and `x-ratelimit-complexity-limit=<n>` on every request's line;
- whether Linear lists an issue that is in its trash: a line `issue tombstone: 1` under `read 1 of issues:<id>`, or none; where there is one, `1 after <during>` on it says that trashing D moved its time, and `0 after` that it did not;
- whether a comment moves its issue's time: `issue upsert: 6, 2 after <during>` if it does not, `3 after` if it does, since C was changed by its comment alone;
- from the line that begins `shape`, how the shape of Linear's answers differs from that of the file written from Linear's documentation: the paths gone, of another type and new.

**The first pass** must say, after its first line, `first pass at …`:

- six issues, A, B, C, E, F and G, by their titles, and, where Linear lists an issue in its trash, a seventh marked `deleted` and with no title, which is D;
- three comments, on A as it was edited, on C and on F, by their first words;
- one `document`, the project `Cutover`, and one `person`, `Robin Example`;
- each of them with `1 version`, and nothing marked `edited`: Linear shows an item only as it is now;
- `"robin@example.test" stands for a text of the account in <n> responses`, with `<n>` at least 1;
- `the shared suite: 13 of 13 checks pass on the source as it answers`, or `14 of 14` where D is listed;
- `asked the source <n> times, and wrote …/fixtures/recordings/linear/recorded.json`, then `make the scenario's removals now, then run the same command with --after-removals`.

**The second pass** must say `second pass: asked by id, 7 are still there, 1 deleted, 2 out of sight`: A, B, C and G, the comments on A and on C, and the project are still there; E is `deleted`; F and its comment are `out of sight`. Where Linear answers nothing for an issue in its trash, it says `0 deleted, 3 out of sight` instead, with E among those out of sight. It names nothing as `another version than the feed showed`, says how many of its answers held `robin@example.test`, which may be none, and says `the shared suite: 15 of 15 checks pass on the source as it answers`, or `16 of 16` where D was listed: two checks more than the first pass. Its last line is `asked the source <n> times, and wrote …/fixtures/recordings/linear/recorded.json`.

## When a command stops or fails, and afterwards

A command that stops says why in one line that begins `kuroko recorder:`, and writes nothing: the first pass's file stays as it was. Before the removals, the first pass can be made again whenever the cause is cleared, two minutes after the last change to the workspace. Once they are made only the second pass can, so a cause that needs the first pass again needs the scenario staged anew: hand the lines on, and whoever builds Kuroko with you says how.

- `set KUROKO_RECORD_LINEAR_API_KEY to the throwaway account's secret`: the variable is not set in this shell. Set it as above.
- `the options cannot be read`, or a line that names a flag: the command was mistyped. Nothing was asked.
- `the moment inside the scenario, …, has not come yet`: `<during>` was mistyped.
- `the source says of the credential: auth_failed` or `forbidden`, or `api.linear.app answered POST /graphql with <status>: a recording holds no refusal`: the key is wrong or lacks a permission. Asking again with a refused key is what gets an account limited: correct the key first.
- `the credential does not offer 1 of the containers named`: `<team id>` is not an id the first probe printed.
- `… of the planted texts are in nothing the source said`: `wren-lattice` or `sorrel-anchor` is not in the workspace as the tables give it.
- `1 of the texts to replace are in nothing the source said`: the line above it names the made-up text whose own was never met. The email address was mistyped: correct it, in both passes' commands.
- `the recording was not written: it holds …`: something in the workspace has the shape of what no recording may hold, and the finding says what kind. Remove it from the workspace, or add a `--replace` for it, and make the first pass again. A second pass takes no `--replace` that the first did not have: there, hand the lines on.
- `the connector asks not to be read again before <time>`: half of the key's budget is spent. Make the pass again after that time.
- `the first pass was made with other options`, or `the account, or a text to replace, is not the first pass's`: the second command is not the first with the switch added, or the key in the shell is another workspace's. Recall the first command from the shell's history and add the switch.
- `no first pass of linear is recorded there`: the first pass was not made in this checkout.
- `a read asked … for what the first pass did not record`: Kuroko's code changed between the two passes, and the first pass is needed again.
- `asked by id, the source left <n> objects unread`: make the second pass again a minute later. If it says so again, hand the lines on.
- `it failed (<code>)`: something failed that Kuroko does not word. Hand the line on.

A pass whose checks do not all pass ends with exit status 1 and no line of `kuroko recorder:`. It writes its file, so that it can be looked at, and says each failed check in two lines, `failed: <check>` and what it came to.

- With it, in the second pass, a line `another version than the feed showed`: that item changed after the first pass. If something but the removals was changed in the workspace, the first pass is needed again; if nothing was, hand the lines on.
- A check of the listing that fails in the second pass, `… names <n> objects that are not live in the log …`: something was added to the workspace between the passes, and the first pass is needed again.
- Any other check that fails: change nothing in the workspace, and hand the lines on.

Any other difference from what this page says the output must show, while every check passes: make no removal yet. Hand the lines on, and go on when whoever builds Kuroko with you says so.

**Afterwards.** Once the second pass has ended well and its lines are handed on, the probe can answer one more question: whether restoring an issue from Linear's trash moves its time. Restoring changes the workspace, so it does not come before. Run the `date` command. Two minutes later, restore D from Linear's trash, and two minutes after that run the second probe with the line `date` printed as `<during>`. Under `read 1 of issues:<id>`, `issue upsert: …, 1 after <during>` says that restoring moved D's time, and `0 after` that it did not. Hand the lines on, whatever they end with.

Then run `unset KUROKO_RECORD_LINEAR_API_KEY`, and revoke the key in Linear. The two files lie in the working tree: whoever builds Kuroko with you runs the tests on them and commits them, and you commit nothing. Once they are committed, the workspace has served, and can be deleted.
