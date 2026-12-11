# Recording GitHub

A recording is what a throwaway account of GitHub answered when Kuroko's GitHub connector read it, as the connector's tests read a source. Once the connector's suite test names the file, as it names the one written from GitHub's reference, the tests play it back to the connector, so the connector is held to what GitHub really says and not only to GitHub's reference. This page is the scenario the recording is made by: what to stage in the account, the commands that read it, and what they must print. You stage the account and run the commands; whoever builds Kuroko with you runs the tests on what they wrote, and commits it.

The commands send GitHub nothing but reads, and write nothing but `fixtures/recordings/github/recorded.json` and, beside it, the shape of GitHub's answers in `recorded.shape.json`. Run them from the root of a checkout of Kuroko once `pnpm install` has run, on a Mac whose clock is set automatically.

## The account, and what of it stays in the file

- **A throwaway account.** Its login is plain letters, digits and hyphens and says nothing of you: two or three made-up words and a number, so that it stands nowhere else in what GitHub says, since every place it stands is written over. Its profile stays empty, with no name, company, location, bio or link, and its picture is the one GitHub gives. Its email addresses are made private in its settings before anything is committed.
- **GitHub's terms** let one person keep no more than one free account, and beside it one free machine account, which only runs automated tasks. This account is staged by hand: if you already keep a free account of your own, read those terms before you make it, and tell whoever builds Kuroko with you if they leave you no way to.
- **Two private repositories of its own:** `ledger-service`, made with a README so that it has a branch, and `billing-web`, which only receives a transferred issue.
- **A fine-grained token** for `ledger-service` alone, read-only, made as [Connecting GitHub](../setup/github.md) says, with a week to live.

**What stays in the file.** The login is written as `tallybrook-dev` wherever GitHub says it, inside an address too, and three of GitHub's own addresses are written as made-up ones, for the reasons the commands give. The number GitHub gives the account is not replaced. It is in every answer that names the account, also inside the address of its picture, and anybody can ask GitHub which login a number belongs to. So the account is one whose existence may be known: its login says nothing of you, its profile is empty and its picture GitHub's own. It holds the scenario and nothing else, and once the recording is committed it has served: deleting it ends what the number leads to. An address in the file keeps GitHub's own host with the made-up login, such as `https://github.com/tallybrook-dev/ledger-service`. That login is a name anybody may take, and no address of a recording is ever opened or shown.

## What may be typed into it

- Every name and every text is made up: the tables below give them.
- The login, which is replaced, is plain ASCII, and no made-up text of the commands holds it: the command refuses a login that `tallybrook-dev` holds, such as `dev`.
- No title or text holds the word `token` or `bearer` before another word. The recording takes `token expired` for a credential, as Kuroko's log does, and is then not written.
- An address typed into the account is a made-up one that ends in `@example.test`. No file is attached, and no link with a key in it is pasted.

## The steps, and the waits between them

**First, the first group of changes,** in `ledger-service` and in this order, so that GitHub numbers them so:

| # | What | Its text |
|---|---|---|
| 1 | an issue, assigned to you and labelled `bug` | `Rotate the signing keys`, with the body `Tracked as okapi-harbor.` |
| 2 | a pull request opened as a draft, from one line added to the README in GitHub's own editor: `Cutover notes live here.` | `Add the cutover notes`, with the body `Follows quince-lantern.` |
| 3 | an issue | `Draft the rollback note` |
| 4 | an issue | `Archive the dashboards` |
| 5 | an issue | `Remove the staging banner` |
| 6 | an issue | `Check the export job` |
| 7 | an issue | `Write the handover page` |
| 8 | a pull request, from a new file `ROLLBACK.md` of one line made in GitHub's editor: `Rollback steps live here.` | `Add the rollback steps` |
| | a comment on 1 | `Agreed in the review: saffron-anvil.` |
| | a comment on 3 | `Needs a second pair of eyes.` |
| | a comment on 6 | `To be removed.` |

**Then the pause.** Change nothing for five minutes. Two to three minutes in, run this and keep the line it prints: it is `<during>` in the commands below.

```
date -u +%Y-%m-%dT%H:%M:%S.000Z
```

**Then the second group,** in this order:

- Issue 4 renamed `Archive the old dashboards`.
- Pull request 2 made ready for review, reviewed and merged: a comment on its changed line, `Keep this line short.`, sent in a review with the body `Reads well.`; a comment in its conversation, `Merging after the review.`; then the merge.
- Issue 3 closed as not planned, and issue 7 closed as completed.
- Pull request 8 given a review with the body `Needs one more line.`, and changed in no other way.
- Last of all, a second review of pull request 8 begun and never sent: one comment on its changed line, `Held back: tamarind-quay.`, left pending.

Each review is a comment, and none an approval: an account cannot approve its own pull request.

**Two minutes after the second group's last change,** run the two probes, then the first pass, and hold the first pass's output against this page.

**Then the removals, and nothing else:** issue 5 deleted, and issue 6 transferred to `billing-web`. The comment on issue 6 goes out of sight with it.

**A minute after the last removal,** run the second pass, and hold its output against this page.

Not staged here, since one account in one repository cannot make them: an approval, a request for changes and a dismissed review, an assignment made by another person, and a bot's comment or pull request. The connector's tests take them from answers written from GitHub's reference.

**Why the waits.** The connector leaves the newest five seconds of what GitHub lists unread, and GitHub's times have whole seconds, so two minutes on each side of `<during>`, and before each pass, keep every change clear of an edge. It also leaves an item it asks for by its id unread while the item's last change is less than five seconds old. From the start of the first pass to the end of the second, nothing but the removals may change in the account. The second pass plays back what the first heard, and asks GitHub only who the token acts as and what it may read, as a check of the token does, then what it lists and each item by its id, so any other change shows there alone, disagrees with what was heard, and a check fails.

## The commands

The token is never typed into a command. Before the first one, run this, paste the token and press Return: the token is neither shown nor kept in the shell's history.

```
read -rs KUROKO_RECORD_GITHUB_TOKEN && export KUROKO_RECORD_GITHUB_TOKEN
```

In the commands, `<repository id>`, `<during>` and `<login>` stand for your own. `<repository id>` is the id of `ledger-service`, which the first probe prints. The login is typed into a command, so it is in the shell's history, and in the first line `pnpm` prints, which begins `$` and repeats the whole command. What you hand on is the lines from `probe of`, `first pass at` or `second pass:` down, and a line that begins `kuroko recorder:`; never the line that begins `$`.

**The probe,** first with no repository, to learn the id of `ledger-service`:

```
pnpm eval probe github
```

Then with it:

```
pnpm eval probe github --container <repository id> --header x-ratelimit-limit --header x-ratelimit-used \
  --header x-accepted-github-permissions --header github-authentication-token-expiration --during <during>
```

**The first pass:**

```
pnpm eval record github --container <repository id> --header x-ratelimit-limit \
  --header x-accepted-github-permissions --header github-authentication-token-expiration \
  --options '{"pageSize":3}' --during <during> \
  --planted okapi-harbor --planted quince-lantern --planted saffron-anvil \
  --replace '<login>=tallybrook-dev' \
  --replace 'git@github.com=git@github.example.test' \
  --replace 'users.noreply.github.com=users.noreply.github.example.test' \
  --replace 'noreply@github.com=noreply@github.example.test'
```

**The second pass** is the first pass's command recalled from the shell's history, with `--after-removals` at its end:

```
pnpm eval record github --container <repository id> --header x-ratelimit-limit \
  --header x-accepted-github-permissions --header github-authentication-token-expiration \
  --options '{"pageSize":3}' --during <during> \
  --planted okapi-harbor --planted quince-lantern --planted saffron-anvil \
  --replace '<login>=tallybrook-dev' \
  --replace 'git@github.com=git@github.example.test' \
  --replace 'users.noreply.github.com=users.noreply.github.example.test' \
  --replace 'noreply@github.com=noreply@github.example.test' --after-removals
```

What each flag is for:

- `--container` names the repository that is read.
- `--header` keeps three headers of GitHub's answers beside those of the hour's budget, which are kept anyway: the budget's size, the permissions a refusal names, and when the token expires. The second probe also prints how much of the budget is used.
- `--options '{"pageSize":3}'` has a page hold three items in place of the hundred the connector asks for. The issues are then read in more than one batch and listed in more than one page, which the tests need. The probes are typed without it: they ask for pages of the size every user gets.
- `--during` is the moment between the two groups of changes.
- `--planted` names the made-up texts the scenario put into the account. The tests check that no log record or error of Kuroko's ever holds them.
- `--replace` gives a text of the account, and the made-up text written in its place. The login is in every address GitHub writes for people. A repository's address for `git` is `git@github.com:<login>/<name>.git`, which reads as an email address. A pull request's history holds its commits with their authors' addresses: the account's private one, under `users.noreply.github.com`, and GitHub's own `noreply@github.com` for a commit made in its editor. Within a pass the order of the flags does not matter: a longer text is written before a shorter one. The second pass needs them in the first pass's order.
- `--after-removals` makes the second pass.

The account's own email address has no `--replace`: it is kept private, so GitHub says it nowhere, and a `--replace` whose text is never met stops the pass. Should GitHub say it after all, the recording is refused when it is written, as one that `holds 1 email addresses that are not made up`, and the flag is added then. Should one of GitHub's own three addresses never be met, the pass stops and names its made-up text: leave that flag out of both passes' commands.

## What the output must show

**The first probe** says `check: passed; identity named; 0 permissions missing; 1 containers offered`, then a line `container <id> private`. If it says more, the token is offered repositories it cannot read: note the number, since it is one of the things the first recording is to show, and take for `<repository id>` the id under which the second probe counts issues.

**The second probe.** For whoever builds Kuroko with you, its lines show:

- that GitHub answers for a repository named by its id: lines that begin `GET api.github.com/repositories/<id>/issues 200`;
- whether a list that did not change, asked for again, counts against the hour's budget: in the second and third reads, a line with the status `304` whose `x-ratelimit-used` is that of the request's line above it;
- whether a review alone moves its pull request's time: `pull_request upsert: 2, 2 after <during>` if it does, `1 after` if it does not, since pull request 8 had a review and nothing else;
- from the line that begins `shape`, how the shape of GitHub's answers differs from that of the file written from GitHub's reference: the paths gone, of another type and new.

**The first pass** must say, after its first line, `first pass at …`:

- six issues, 1 and 3 to 7, and the two pull requests, by their titles, issue 4 under its new one;
- four comments, on 1, on 3, on 6 and in pull request 2's conversation, and one review comment, by their first words;
- each of those thirteen with `1 version`;
- the account as a `person` named `tallybrook-dev`, which may have several versions and be marked `edited`: a person is stored again with each item that shows them;
- nothing marked `deleted` or `out of sight`, since GitHub's lists tell of no removal;
- a line for each of the four made-up texts, such as `"tallybrook-dev" stands for a text of the account in <n> responses`, each with `<n>` at least 1;
- `the shared suite: 14 of 14 checks pass on the source as it answers`, or `13 of 13` where no person has more than one version, and so nothing is marked `edited`;
- `asked the source <n> times, and wrote …/fixtures/recordings/github/recorded.json`, then `make the scenario's removals now, then run the same command with --after-removals`.

Then this must print `0`: nothing GitHub said holds the review that was never sent. Any other number is one of the things the first recording is to show: hand it on, and change nothing.

```
grep -c tamarind-quay fixtures/recordings/github/recorded.json
```

**The second pass** must say `second pass: asked by id, 10 are still there, 1 deleted, 2 out of sight`: issues 1, 3, 4 and 7, the two pull requests, the comments on 1 and on 3, the comment in pull request 2's conversation and the review comment are still there; issue 5 is `deleted`; issue 6 and its comment are `out of sight`. It names nothing as `another version than the feed showed`, says `"tallybrook-dev" stands for a text of the account in <n> responses` with `<n>` at least 1, and says `the shared suite: 16 of 16 checks pass on the source as it answers`, or `15 of 15`: two checks more than the first pass. Its last line is `asked the source <n> times, and wrote …/fixtures/recordings/github/recorded.json`.

## When a command stops or fails, and afterwards

A command that stops says why in one line that begins `kuroko recorder:`, and writes nothing: the first pass's file stays as it was. Before the removals, the first pass can be made again whenever the cause is cleared, two minutes after the last change to the account. Once they are made only the second pass can, so a cause that needs the first pass again needs the scenario staged anew: hand the lines on, and whoever builds Kuroko with you says how.

- `set KUROKO_RECORD_GITHUB_TOKEN to the throwaway account's secret`: the variable is not set in this shell. Set it as above.
- `the options cannot be read`, or a line that names a flag: the command was mistyped. Nothing was asked.
- `the moment inside the scenario, …, has not come yet`: `<during>` was mistyped.
- `the source says of the credential: auth_failed` or `forbidden`, or `api.github.com answered GET … with <status>: a recording holds no refusal`: the token is wrong or lacks a permission. Asking again with a refused token is what gets an account limited: correct the token first.
- `the credential does not offer 1 of the containers named`: `<repository id>` is not an id the first probe printed.
- `… of the planted texts are in nothing the source said`: `okapi-harbor`, `quince-lantern` or `saffron-anvil` is not in the account as the tables give it.
- `1 of the texts to replace are in nothing the source said`: the line above it names the made-up text whose own was never met. For `tallybrook-dev` the login was mistyped: correct it, in both passes' commands. For one of GitHub's own three addresses, leave that flag out of both.
- `a made-up text holds a text of the account that is to be replaced: choose another`: a made-up text holds the login, and the account needs another login.
- `the recording was not written: it holds …`: something in the account has the shape of what no recording may hold, and the finding says what kind. Remove it from the account, or add a `--replace` for it, and make the first pass again. A second pass takes no `--replace` that the first did not have: there, hand the lines on.
- `the connector asks not to be read again before <time>`: half of the hour's budget is spent, which GitHub counts over all the account's tokens. Make the pass again after that time.
- `the first pass was made with other options`, or `the account, or a text to replace, is not the first pass's`: the second command is not the first with the switch added, or the token in the shell is another account's. Recall the first command from the shell's history and add the switch.
- `no first pass of github is recorded there`: the first pass was not made in this checkout.
- `a read asked … for what the first pass did not record`: Kuroko's code changed between the two passes, and the first pass is needed again.
- `asked by id, the source left <n> objects unread`: an item was asked for less than five seconds after its last change, or GitHub did not answer for it. Make the second pass again a minute later. If it says so again, hand the lines on.
- `it failed (<code>)`: something failed that Kuroko does not word. Hand the line on.

A pass whose checks do not all pass ends with exit status 1 and no line of `kuroko recorder:`. It writes its file, so that it can be looked at, and says each failed check in two lines, `failed: <check>` and what it came to.

- With it, in the second pass, a line `another version than the feed showed`: that item changed after the first pass. If something but the removals was changed in the account, the first pass is needed again; if nothing was, hand the lines on.
- A check of the listing that fails in the second pass, `… names <n> objects that are not live in the log …`: something was added to the account between the passes, and the first pass is needed again.
- Any other check that fails: change nothing in the account, and hand the lines on.

Any other difference from what this page says the output must show, while every check passes: make no removal yet. Hand the lines on, and go on when whoever builds Kuroko with you says so.

**Afterwards.** Once the second pass has ended well and its lines are handed on, the probe can answer four more questions. Each changes the account, so none comes before. Hand on the lines of each, whatever they end with.

1. **A token with Issues alone.** Make a second token for `ledger-service` as the first was made, but with Issues and without Pull requests, and set the variable to it. Run the second probe. Its check's line begins `check: forbidden`, since the check tries the comments on diffs, which need Pull requests, and `no stream is read: the check did not pass` follows: the probe cannot show whether GitHub lists pull requests to such a token.
2. **A review's body edited.** With the first token in the variable again, run the `date` command. Two minutes later, edit the body of the review on pull request 8 to `Needs one more line, and a test.`, and two minutes after that run the second probe with the line `date` printed as `<during>`. `pull_request upsert: 2, 1 after <during>` says that the edit moved the pull request's time, and `0 after` that it did not.
3. **An issue moved with two comments.** In `ledger-service`, make an issue `Retire the old queue` with two comments, `First of two.` and `Second of two.` Two minutes later run the `date` command, then transfer the issue to `billing-web`. Two minutes after that, give the token `billing-web` too, run the first probe to learn its id, and the second with that id and the line `date` printed as `<during>`. Under `read 1 of <id>/issues` and `read 1 of <id>/comments`, the lines count what `billing-web` holds and what of it changed after `<during>`; issue 6 and its comment arrived there earlier.
4. **A token that waits for approval.** The account makes a free organization that requires approval of fine-grained tokens, with one private repository made with a README. GitHub approves an owner's own token at once, so the token is made by an account that is a member of the organization and not its owner: your own will do, since a probe writes nothing and prints no name. Make it read-only, as the first, with the organization as its resource owner. While the organization's settings list it as pending, set the variable to it and run the first probe: its check's line and its requests' statuses are what such a token sees. Then take that member out of the organization.

Then run `unset KUROKO_RECORD_GITHUB_TOKEN`, and revoke every token made for this page. The two files lie in the working tree: whoever builds Kuroko with you runs the tests on them and commits them, and you commit nothing. Once they are committed, the account has served, and can be deleted, with the organization if one was made.

---

GitHub's rules on accounts and on tokens are as its pages had them on 2026-12-08: <https://docs.github.com/en/site-policy/github-terms/github-terms-of-service> (how many free accounts a person may keep) and <https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens> (what a token that waits for approval reads, and that an owner's own request is approved at once).
