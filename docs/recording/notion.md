# Recording Notion

A recording is what a throwaway workspace of Notion answered when Kuroko's Notion connector read it, as the connector's tests read a source. Once the connector's suite test names the file, as it names the one written from Notion's reference, the tests play it back to the connector, so the connector is held to what Notion really says and not only to Notion's reference. This page is the scenario the recording is made by: what to stage in the workspace, the commands that read it, and what they must print. You stage the workspace and run the commands; whoever builds Kuroko with you runs the tests on what they wrote, and commits it.

The commands send Notion nothing but reads, and write nothing but `fixtures/recordings/notion/recorded.json` and, beside it, the shape of Notion's answers in `recorded.shape.json`. Run them from the root of a checkout of Kuroko once `pnpm install` has run, on a Mac whose clock is set automatically. Nobody has made this recording yet: the counts below are what the connector is written to show.

## The workspace, and what of it stays in the file

- **A new workspace on Notion's free plan,** made with an email address you use for nothing else. Name it `Larkfield Trial`, or another made-up name. Your name in it is `Robin Example`.
- **A personal access token,** made as [Connecting Notion](../setup/notion.md) says, with the Notion API capability alone and an expiry of 7 days. On the free plan only the workspace's owner may make one, which you are.

**What stays in the file.** The email address is written as `robin@example.test` wherever Notion says it. Your name, the workspace's name and every title are written as they are, and a page's link holds its title, which is why all of them are made up from the start. The ids Notion gives the workspace, its pages, its databases and you stay too. The workspace holds the scenario and nothing else, and once the recording is committed it has served: deleting it ends what those ids lead to.

## What may be typed into it

- Every name and every text is made up: the tables below give them.
- No image, no file and no upload anywhere: Notion gives each a signed address, and a recording that holds one is not written.
- No title or text holds the word `token` or `bearer` before another word. The recording takes `token expired` for a credential, as Kuroko's log does, and is then not written.
- An address typed into the workspace is a made-up one that ends in `@example.test`.

## The steps, and the waits between them

**First, the first group of changes,** in this order:

| | What | Its text |
|---|---|---|
| A | a page at the top of the workspace: the one Kuroko reads | `Engineering handbook`, with the line `How the team ships.` |
| B | a page at the top of the workspace, which is not read | `Launch planning` |
| C | in B, an inline database, with one row | `Launch board`, its row `Pick the launch date` |
| D | in A, a page | `Release process`, with the line `Wren-lattice builds leave on Tuesdays.` |
| E | in A, a toggle `On call`, and in it a page | `On-call rota`, with the line `Post in the wren-lattice channel when the pager is quiet.` |
| F | in A, an inline database, with a Status, a Person and a Date property and three rows | `Roadmap`, its rows `Ship the importer` (In progress, you), `Retire the old tracker` and `Evaluate a second service` |
| G | in A, a linked view of `Launch board` | |
| H | in A, a page | `Incident notes`, with the line `What broke, and what changed after.` |
| I | in A, a page | `Retired runbook` |
| J | in A, a page | `Vendor contacts` |
| K | in A, a page | `Draft announcement` |

**Then the pause.** Change nothing for five minutes. Two to three minutes in, run this and keep the line it prints: it is `<during>` in the commands below.

```
date -u +%Y-%m-%dT%H:%M:%S.000Z
```

**Then the second group:**

- A fourth row of `Roadmap`, `Bring sorrel-anchor into the release train`.
- `Incident notes` edited twice, a minute apart: the line `First draft.` added, and a minute later `Second draft.`
- `Retired runbook` given the line `Kept until the last service moves off it.`

**Two minutes after the second group's last change,** run the probes, then the first pass, and hold the first pass's output against this page.

**Then the removals, and nothing else:** `Retired runbook` moved to the trash, `Vendor contacts` moved into `Launch planning`, out of the page that is read, and `Draft announcement` moved to the trash and deleted from it for good. A personal access token reads every page its owner can, so a page deleted for good stands for one closed to the token: Notion answers for the two alike.

**Two minutes after the last removal,** run the second pass, and hold its output against this page.

**Why the waits.** The connector reads a page only once its last edit is 90 seconds old by Notion's clock, and Notion may keep a page's times to the minute: two minutes before each pass keep every edit clear of that. From the start of the first pass to the end of the second, nothing but the removals may change in the workspace. The second pass plays back what the first heard, and asks Notion only who the token acts as and which pages it offers, as a check of the token does, then what it lists and each page by its id, so any other change shows there alone, disagrees with what was heard, and a check fails.

## The commands

The token is never typed into a command. Before the first one, run this, paste the token and press Return: the token is neither shown nor kept in the shell's history.

```
read -rs KUROKO_RECORD_NOTION_TOKEN && export KUROKO_RECORD_NOTION_TOKEN
```

In the commands, `<page id>`, `<data source id>`, `<during>` and `<email>` stand for your own. `<page id>` is the 32 digits at the end of `Engineering handbook`'s link, which **Share**, then **Copy link** gives. The email address is typed into a command, so it is in the shell's history, and in the first line `pnpm` prints, which begins `$` and repeats the whole command. What you hand on is the lines from `probe of`, `first pass at` or `second pass:` down, and a line that begins `kuroko recorder:`; never the line that begins `$`.

**The probe,** first with no page:

```
pnpm eval probe notion --reads /v1/search
```

**The database's query.** Notion takes a query of a database's rows as a `POST` to an address that holds its data source's id, and a recorder sends no `POST` it is not told of. Run the first pass once without it:

```
pnpm eval record notion --container <page id> --reads /v1/search --options '{"pageSize":2}' --during <during> --planted wren-lattice
```

It stops, writes nothing, and names the address: `kuroko recorder: a POST to api.notion.com/v1/data_sources/<data source id>/query was not sent: a recorder only reads`. Every command below names that address with a `--reads` of its own.

**The probe** with the page and the query:

```
pnpm eval probe notion --container <page id> --reads /v1/search --reads /v1/data_sources/<data source id>/query --during <during>
```

**The first pass:**

```
pnpm eval record notion --container <page id> --reads /v1/search --reads /v1/data_sources/<data source id>/query \
  --options '{"pageSize":2}' --during <during> --planted wren-lattice --planted sorrel-anchor --replace '<email>=robin@example.test'
```

**The second pass** is the first pass's command recalled from the shell's history, with `--after-removals` at its end:

```
pnpm eval record notion --container <page id> --reads /v1/search --reads /v1/data_sources/<data source id>/query \
  --options '{"pageSize":2}' --during <during> --planted wren-lattice --planted sorrel-anchor --replace '<email>=robin@example.test' \
  --after-removals
```

What each flag is for:

- `--container` names the page that is read.
- `--reads` names the two kinds of `POST` that Notion takes as reads: its search, and the query of the database that lies in the page. Nothing is posted anywhere else, and no other kind of request is sent but a `GET`. The linked view's database lies in `Launch planning`, so its rows are never asked for.
- `--options '{"pageSize":2}'` has a page of search's or a query's results hold two, in place of the hundred the connector asks for. The pages and rows are then read in more than one batch and listed in more than one page, which the tests need. The probes are typed without it: they ask for pages of the size every user gets.
- `--during` is the moment between the two groups of changes.
- `--planted` names the made-up texts the scenario put into the workspace. The tests check that no log record or error of Kuroko's ever holds them.
- `--replace` gives a text of the workspace, and the made-up text written in its place.
- `--after-removals` makes the second pass.

**The pace.** The connector asks for a pause after each batch of a read but its last, half a second for each request the batch made, so that it keeps two requests a second. A pass waits out a pause of a minute or less on its own and reads on, so it takes a minute or two; a longer pause stops it.

## What the output must show

**The first probe** says `check: passed; identity named; 0 permissions missing; 2 containers offered`, then a line `container <id> private` for each of A and B.

**The second probe.** For whoever builds Kuroko with you, its lines show:

- that Notion answers for a page, its content and its people by their ids: lines that begin `GET api.notion.com/v1/pages/`, `GET api.notion.com/v1/users/` with the status `200`, and one `POST api.notion.com/v1/data_sources/<data source id>/query 200` for each page of the roadmap's rows;
- under `read 1 of <page id>`, a line `document upsert: 11, …`: the eleven pages and rows of A, with how many changed after `<during>`;
- from the line that begins `shape`, how the shape of Notion's answers differs from that of the file written from Notion's reference: the paths gone, of another type and new.

**The first pass** must say, after its first line, `first pass at …`:

- eleven documents by their titles: A, D, E, H, I, J and K, and the four rows of `Roadmap`, each with `1 version`;
- one `person`, `Robin Example`, which may have several versions and be marked `edited`: a person is stored again with each page that names them;
- nothing marked `deleted` or `out of sight`;
- `"robin@example.test" stands for a text of the account in <n> responses`, with `<n>` at least 1;
- `the shared suite: 14 of 14 checks pass on the source as it answers`, or `13 of 13` where no person has more than one version;
- `asked the source <n> times, and wrote …/fixtures/recordings/notion/recorded.json`, then `make the scenario's removals now, then run the same command with --after-removals`.

**The second pass** must say `second pass: asked by id, 8 are still there, 1 deleted, 2 out of sight`: `Retired runbook` is `deleted`, and `Vendor contacts` and `Draft announcement` are `out of sight`. It names nothing as `another version than the feed showed`: whether the removals move the time of `Engineering handbook`'s own last edit has not been seen, so if it names that page alone, hand the lines on. It says how many of its answers held `robin@example.test`, and `the shared suite: 16 of 16 checks pass on the source as it answers`, or `15 of 15`: two checks more than the first pass. Its last line is `asked the source <n> times, and wrote …/fixtures/recordings/notion/recorded.json`. Whether putting `Retired runbook` in the trash moved the time of its last edit is in none of these lines: the file holds Notion's answer for it as the first pass read it and as the second asked for it in the trash, and whoever builds Kuroko with you compares the two.

## When a command stops or fails, and afterwards

A command that stops says why in one line that begins `kuroko recorder:`, and writes nothing: the first pass's file stays as it was. Before the removals, the first pass can be made again whenever the cause is cleared, two minutes after the last change to the workspace. Once they are made only the second pass can, so a cause that needs the first pass again needs the scenario staged anew: hand the lines on, and whoever builds Kuroko with you says how.

- `set KUROKO_RECORD_NOTION_TOKEN to the throwaway account's secret`: the variable is not set in this shell. Set it as above.
- `the options cannot be read`, or a line that names a flag: the command was mistyped. Nothing was asked.
- `the moment inside the scenario, …, has not come yet`: `<during>` was mistyped.
- `the source says of the credential: auth_failed` or `forbidden`, or `api.notion.com answered … with <status>: a recording holds no refusal`: the token is wrong, has expired, or lacks the Notion API capability. Asking again with a refused token is what gets an account limited: correct the token first.
- `the credential does not offer 1 of the containers named`: `<page id>` is not A's 32 digits, or holds its dashes.
- `a POST to api.notion.com/v1/data_sources/<id>/query was not sent: a recorder only reads`: a query's address is not among the `--reads`. If the id is not the one the first pass named, the connector followed the linked view: hand the lines on.
- `… of the planted texts are in nothing the source said`: `wren-lattice` or `sorrel-anchor` is not in the workspace as the tables give it.
- `1 of the texts to replace are in nothing the source said`: the email address was mistyped: correct it, in both passes' commands.
- `the recording was not written: it holds …`: something in the workspace has the shape of what no recording may hold, such as an image's signed address. Remove it from the workspace, and make the pass again.
- `the connector asks not to be read again before <time>: record then`: a pause of more than a minute. Hand the line on.
- `the first pass was made with other options`, or `the account, or a text to replace, is not the first pass's`: the second command is not the first with the switch added, or the token in the shell is another workspace's. Recall the first command from the shell's history and add the switch.
- `no first pass of notion is recorded there`: the first pass was not made in this checkout.
- `a read asked … for what the first pass did not record`: Kuroko's code changed between the two passes, and the first pass is needed again.
- `asked by id, the source left <n> objects unread`: a page was asked for less than 90 seconds after its last edit. Make the second pass again two minutes later. If it says so again, hand the lines on.
- `it failed (<code>)`: something failed that Kuroko does not word. Hand the line on.

A pass whose checks do not all pass ends with exit status 1 and no line of `kuroko recorder:`. It writes its file, so that it can be looked at, and says each failed check in two lines, `failed: <check>` and what it came to. Change nothing in the workspace, and hand the lines on. Any other difference from what this page says the output must show, while every check passes: make no removal yet. Hand the lines on, and go on when whoever builds Kuroko with you says so.

**Afterwards.** Once the second pass has ended well and its lines are handed on, the probe can answer whether taking a page out of the trash moves the time of its last edit. Run the `date` command. Two minutes later, take `Retired runbook` out of the trash, and two minutes after that run the second probe with the line `date` printed as `<during>`. Under `read 1 of <page id>`, `document upsert: …, 1 after <during>` says that it moved, and `0 after` that it did not. Hand the lines on, whatever they end with.

Then run `unset KUROKO_RECORD_NOTION_TOKEN`, and revoke the token in Notion's Developer portal. The two files lie in the working tree: whoever builds Kuroko with you runs the tests on them and commits them, and you commit nothing. Once they are committed, the workspace has served, and can be deleted.
