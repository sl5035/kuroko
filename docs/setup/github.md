# Connecting GitHub

Kuroko reads the issues and pull requests of one GitHub owner's repositories with a fine-grained personal access token that you make at GitHub and hand to Kuroko. If you switch it on, it also keeps a copy of their code and answers from it. It reads, and never writes.

**What was run.** The connector is written from GitHub's REST reference and is tested against responses written from it. It has **not yet been run against a real repository.**

**The app's setup guide has these steps, each with a button that opens the page it names:** choose **Set up Kuroko…** in Kuroko's menu in the menu bar, then **Sources**, then **GitHub**.

## Make a token at GitHub

A token reads the repositories of **one owner**, a user or an organization. For a second owner, make a second token and connect a second account. The labels are GitHub's own, as its help page had them on the day at the foot of this page.

1. Click your profile picture, then **Settings**. In the left sidebar click **Developer settings**, then under **Personal access tokens** click **Fine-grained tokens**, and **Generate new token**.
2. Under **Token name**, enter a name, such as Kuroko.
3. Under **Expiration**, choose a day up to 366 days ahead. The token stops working on that day, and a new one is made the same way.
4. Under **Resource owner**, select the user or the organization whose repositories Kuroko is to read.
5. Under **Repository access**, choose **Only select repositories** and select them, or give the token all of the owner's repositories.
6. Under **Permissions**, grant three repository permissions, each read-only: **Issues**, **Pull requests**, and **Metadata**, which GitHub includes by itself. For answers from the code, also grant **Contents**, read-only. Grant nothing else: Kuroko sends GitHub nothing but reads.
7. Click **Generate token**, and copy the token.

This link opens the same form with the first three permissions filled in. Put the owner's name in place of `<owner>`, choose the repositories, and add Contents by hand if you want it:

```
https://github.com/settings/personal-access-tokens/new?name=Kuroko&description=Read-only+access+for+Kuroko&target_name=<owner>&expires_in=366&issues=read&pull_requests=read&metadata=read
```

What can stand in the way:

- **An organization may have to approve the token.** Until an administrator has, the token is pending and reads only public repositories. An owner's own request is approved at once.
- **An organization that has blocked fine-grained tokens** does not appear under Resource owner, and an outside collaborator cannot read an organization's repositories with one.
- **An organization can cap how long a token lives,** so the form may offer less than 366 days.
- **GitHub removes a token that has not been used in a year.**
- **Of a token that reaches more than 1,000 repositories** Kuroko offers the first 1,000 by name and no other. Make the token for **Only select repositories**.

## Give the token to Kuroko

1. In Kuroko, open Settings and choose **Sources**.
2. Under **Add a source**, choose **GitHub**, give the account a name if you like, paste the token and press **Add**.
3. Kuroko asks GitHub about the token. Once the account's row says who the token acts as, it lists the repositories the token reaches: tick those Kuroko is to read, choose under **How far back** whether to read the last twelve months or everything, and press **Start reading**.

Kuroko keeps the token on this Mac, sealed in its vault ([using-kuroko.md](../using-kuroko.md#getting-started)). **Remove…** in the account's row removes the account and everything read through it from the database.

For development, the command line connects an account too: `sources connect github` hands the token from the variable `KUROKO_SOURCE_GITHUB_TOKEN` to the core that serves the data folder, which holds it until it stops and saves it nowhere ([command-line.md](../command-line.md)).

## Answer from the code

Off until you switch it on: Settings, **Sources**, **Answer from the code**. It needs the **Contents** permission above, and an OpenAI model for Deep answers. A token you already gave Kuroko can be given the permission at GitHub, and stays the same token. Then press **Read again** in the account's row.

- **What is copied.** The newest commit of the main branch of each repository you chose, to this Mac: no other branch, and no history. Kuroko looks for a newer commit every five minutes, and reads only the files that changed. The account's row says which commit each copy holds.
- **What is left out.** Files over 200,000 bytes, pictures, archives, programs and lock files, and files that usually hold keys, such as `.env` and `*.pem`. A key written inside an ordinary file is copied with it. A repository with more than 60,000 files or 300 MB of text is not copied, and its row says so.
- **How it is used.** The code is not cut into chunks or embedded. When a question you asked is about how your team's software works, the model for Deep answers searches the copy, reads the files it needs, and answers with the file and the lines each statement rests on ([using-kuroko.md](../using-kuroko.md#answers)).
- **When it goes.** Switching it off erases every copy. Leaving a repository out, or removing the account, erases its copy. No backup holds the code.

## What Kuroko reads

- **Of each repository you chose:** its issues and pull requests, with their titles, descriptions, states, assignees, labels, milestones and types; their history (who was assigned, what was labelled, renamed, closed and why, reopened, merged, who was asked for a review, and who approved one, asked for changes or had one dismissed); the comments on them; and the comments on the lines of a pull request's diff.
- **What a reviewer wrote in a review** is stored with its pull request, after the description and under the reviewer's name.
- **People as GitHub shows them there:** a login, and no name or email address.
- **Its code,** only while Answer from the code is on, as above.
- **Not read:** commits, releases and Discussions.
- **How often:** each repository's three lists every 2 minutes or less often. Once a day Kuroko also lists what each repository holds, to learn what is gone.
- **At what pace:** GitHub allows you so many requests in an hour, which on the day below was 5,000 for all your tokens and apps together. Once a reply says that less than half of the hour's requests is left, Kuroko's read stops before the next issue or pull request of a list, the next page or the next item it reads again, and goes on when GitHub's hour is over: a minute later at the earliest, an hour at the latest. So while your other tools have used half of your hour, Kuroko reads next to nothing. A check of your token, the first request of each read and the rest of an item it has begun to read are made whatever is left.
- **From which host:** `api.github.com`, and no other.
- **What it never does:** write to GitHub, follow a redirect, or fetch what an item links to or attaches.

## What leaves your Mac because of it

- **To GitHub:** your token, and read-only requests that name the repositories you chose by their ids, the times read from, and the ids of the items whose history is read or that are read again. Each request says that it comes from Kuroko (its `user-agent` is `kuroko`) and names the version of GitHub's API. A check of your token also asks who the token acts as and which repositories it reads, and tries whether it may read issues and pull requests on one repository: the first you chose, or the first GitHub lists while you have chosen none.
- **To GitHub, only while Answer from the code is on:** requests for each repository's newest commit, its list of files and the files' contents, named by their ids.
- **To OpenAI, only while it is on and only for a question about the code:** the question, in a meeting its last two minutes, your notes from Settings, the names of the repositories and of their folders, how their README files open, and the lines of code the model searches for and reads. Each line of the answer then goes to the model for Fast answers with the code it cites, to be checked. With Fast answers on an Anthropic model, that check goes to Anthropic.
- **To your model providers:** an item read from GitHub is cut into chunks like any other source's. Its title and text go to the embedding provider. Each chunk of a comment also goes alone, its title and text and nothing else, to the model that serves Reading for search, which lists what the chunk settles, and those sentences go to the embedding provider. When a question finds its excerpts, they go to the answer model, and with each line that model writes that names a source, to the model that checks the line. A deeper search can look up an item's record, who was assigned it and its states with their days, by its number ([using-kuroko.md](../using-kuroko.md#what-leaves-your-mac)).
- **To your speech-to-text provider,** only while key terms are switched on in Settings: as names to listen for in a meeting, the names of the repositories Kuroko holds items of, without their owner, and of the people GitHub named in the last 30 days (also in items deleted or hidden since), by the name another of your sources gives them, without a name that a term you said never to send stops. A login, which is all GitHub gives of a person, is never sent. Names that were sent stay with the provider on its own terms, also after you remove the account ([using-kuroko.md](../using-kuroko.md#what-leaves-your-mac)).
- **What the copy holds** is other people's names and words. GitHub's policies let personal information taken from it be used only for what its owner allowed: the copy stays on this Mac, and goes from the database when you remove the account.

## What is not read, or read late

- A bot's comments are not read, nor what a bot wrote in a review. Kuroko takes for a bot what GitHub marks as one.
- A pull request a bot opened is stored without its history, and so without a person's review of it.
- An edit or a dismissal of a review shows here when its pull request next changes. Whether a review alone changes its pull request at GitHub has not been seen.
- A review with no time of its submission, as one never submitted would have, is not read: Kuroko passes it over. Whether GitHub lists one has not been seen. A review asked of a team is not recorded.
- An issue transferred into a repository you chose is read when GitHub shows it as changed there, and is not looked for.
- A repository that moves to another owner is no longer reached by its old owner's token. Its reads stop with an error, and it is read from its start under an account of the new owner. What the old owner's account read of it stays in search and answers until you remove that account. A rename alone changes nothing: Kuroko names a repository by GitHub's id.

## What a deletion at GitHub does here

Kuroko erases what GitHub says is deleted, and GitHub says so of an issue alone. A single item that goes in any other way is hidden: taken out of search, so that no new answer uses it, with its text still in Kuroko's database. An answer already written from it keeps its words. A whole repository that goes is neither erased nor hidden.

- **An issue deleted at GitHub is erased here within a day:** every version of its text, with what search holds of it and the lines of any answer written from it. A row stays that says it existed, with nothing of what it said. Until that day's listing it can still be found and cited.
- **The comments on a deleted issue leave search with it, and are not erased.** Their text stays in the database until you remove the account.
- **A comment deleted at GitHub is hidden here within a day, and is not erased.** GitHub answers for a deleted comment as for one the token cannot see, so Kuroko cannot tell the two apart. Its text stays in the database until you remove the account.
- **What a transferred issue leaves behind is hidden, not erased:** the issue, and each comment on it.
- **What the daily listing finds can take longer.** The listing goes on later while GitHub cannot be asked, and is made again a day later when it fails. Where it finds more than 20 items and more than a fifth of one of a repository's three lists missing at once, Kuroko changes nothing and the account's row asks you ([using-kuroko.md](../using-kuroko.md#settings)).
- **A repository that is deleted at GitHub, or that your token no longer reaches, is neither erased nor hidden.** GitHub answers for the two alike, and Kuroko removes nothing on an answer that can mean either. Its reads stop with an error, and with them the daily listing that would notice a deletion inside it. What was read of it stays in search and answers until you remove the account.
- **What GitHub changes without moving the time of an item's last change stays here as it was read.** Kuroko takes an item for changed only when that time moves, so until it does, reading the item again replaces nothing. If GitHub leaves it standing when a review is edited or dismissed, or when someone leaves GitHub or changes their login, which has not been seen either way, the review as it was read and the earlier login stay in search and answers until the item next changes, or you remove the account. Kuroko's own record of a person, a login, goes only with the account.
- **Removing the account erases everything read through it from the database,** the people included, though Kuroko's backups made before still hold it until a fresh one replaces them, within the hour ([using-kuroko.md](../using-kuroko.md#settings)): **Remove…** in its row, or `sources remove` ([command-line.md](../command-line.md)).

---

Written from GitHub's own pages as read on 2026-12-06 and 2026-12-07: <https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens> (where a token is made, its owner, its repositories and its permissions, the link that fills the form, approval by an organization, and the removal of an unused token), <https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api> (what you are allowed in an hour), <https://docs.github.com/en/rest/issues/issues> (what GitHub answers for an issue that was deleted or transferred) and <https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies> (personal information taken from GitHub).
