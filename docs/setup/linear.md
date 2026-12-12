# Connecting Linear

Kuroko reads a Linear workspace with a personal API key that you make in Linear and hand to Kuroko. It reads, and never writes.

**What was run.** The connector is written from Linear's schema and documentation and is tested against responses written from them. It has **not yet been run against a real workspace.**

**The app's setup guide has these steps, each with a button that opens the page it names:** choose **Set up Kuroko…** in Kuroko's menu in the menu bar, then **Sources**, then **Linear**.

## Make a key in Linear

The labels are Linear's own, as its help page had them on the day at the foot of this page.

1. In Linear, open **Settings > Account > Security & Access**: `https://linear.app/settings/account/security`.
2. Create a personal API key there. If you cannot, an admin of the workspace may have switched members' keys off: admins decide that under **Settings > Administration > API > Member API keys**, and can always create keys themselves.
3. Do not give the key full access. Restrict it to certain permissions and, of Read, Write, Admin, Create and update issues and Create comments, choose **Read** alone. Kuroko sends Linear nothing but reads.
4. To keep some teams from Kuroko altogether, limit the key to specific teams. Kuroko cannot read what the key does not show.
5. Copy the key.

An admin sees the workspace's keys in the same place as that switch, and can revoke one there.

## Give the key to Kuroko

1. In Kuroko, open Settings and choose **Sources**.
2. Under **Add a source**, choose **Linear**, give the account a name if you like, paste the key and press **Add**.
3. Kuroko asks Linear about the key. Once the account's row says who the key acts as, it lists the teams the key shows: tick those Kuroko is to read, choose under **How far back** whether to read the last twelve months or everything, and press **Start reading**.

Kuroko keeps the key on this Mac, sealed in its vault ([using-kuroko.md](../using-kuroko.md#getting-started)). **Remove…** in the account's row removes the account and everything read through it from the database.

For development, the command line connects an account too: `sources connect linear` hands the key from the variable `KUROKO_SOURCE_LINEAR_API_KEY` to the core that serves the data folder, which holds it until it stops and saves it nowhere ([command-line.md](../command-line.md)).

## What Kuroko reads

- **The people of the workspace,** and **of each team you chose** its issues with their history (who an issue was assigned to, its state, its due date and its priority), the comments on them, and its projects.
- **How often:** each of these every 2 minutes, and less often for an account of more than 6 teams. Once a day it also lists what each team holds, to learn what is gone.
- **At what pace:** Linear allows you so much in an hour, which on the day below was 2,500 requests and 3,000,000 points for all your keys together, and gives it back evenly as the hour passes. Kuroko keeps half of each in reserve where it can: where the next page of a long read, a page of a listing or a read of items again by their ids would leave less than half, it waits until the half is back. That does not hold what it uses in an hour to half, since it may spend whatever Linear gives back above the half. Four things are asked for whatever is left: a check of your key, the regular look for changes, which by itself takes at most a quarter of the requests, the first page of what changed, and the requests that follow a page or a read by id for the rest of its issues' histories and the names they hold.
- **From which host:** `api.linear.app`, and no other.
- **What it never does:** write to Linear, follow a link, or fetch an attachment.

## What leaves your Mac because of it

- **To Linear:** your API key, and read-only queries that name the teams you chose, the times read from and to, the ids of items read again, and the ids of the issues whose longer history is read and of the people and states that history names.
- **To your model providers:** an item read from Linear is cut into chunks like any other source's. Its title and text go to the embedding provider, and a comment's or a project's to the model that reads facts too, with the names your sources give whoever wrote it, never an issue's own text. With a comment made on an issue, and with any text read for facts that names the issue by its key, the issue's key and title, what its record says now of who owns it, its state and its due date, and the names of its owner go to the model that reads facts too, for twelve issues and pull requests at the most. When a question finds its excerpts, they go to the answer model, and with each line that model writes that names a source, to the model that checks the line. Where an excerpt names an issue by its key, the issue's record, who owned it, its states and its due dates with their days, goes to both with the excerpts, for three issues at the most ([using-kuroko.md](../using-kuroko.md#what-leaves-your-mac)). Where the model that reads facts found in an excerpt of any source who owned an issue, its state or its due date, and the issue's record has since changed that, the answer model is told so with the excerpt, with the issue's key and, where Linear recorded the change, its day. A decision read from a comment or a project can also go to both in its own words, in the record of the latest decision on its question and the one it replaced, when a question finds an excerpt of any source that states one of the two.
- **To your speech-to-text provider,** only while key terms are switched on in Settings: as names to listen for in a meeting, the names of the people Linear named in the last 30 days (also in items deleted or hidden since), the titles of its open projects and the prefixes of its issues' keys, without a name that a term you said never to send stops. Names that were sent stay with the provider on its own terms, also after you remove the account ([using-kuroko.md](../using-kuroko.md#what-leaves-your-mac)).

## What is not read, or read late

- A bot's comments are not read.
- The comments on an issue that is in Linear's trash leave search within a day, and come back if the issue is restored.
- Comments on a passage of an issue's description may not be read: Linear may keep them apart from the issue's comments.
- A team that Linear has archived is not offered.
- When an issue moves between two teams you chose, its earlier comments can be out of search for up to a day.
- When an issue moves in from a team you did not choose, its earlier comments are not read until they change.
- Kuroko reads Linear by this Mac's clock. A clock that runs more than a minute fast makes it miss changes: leave the clock set automatically.

## What a deletion in Linear does here

Kuroko erases what Linear says is deleted, and Linear says so only of what is in its trash. What goes in any other way is at most hidden: taken out of search, so that no new answer uses it, with its text still in Kuroko's database. An answer already written from it keeps its words.

- **An issue or a project you move to Linear's trash is erased here, where Linear still shows it to your key as trashed:** every version of its text, with what search holds of it and the lines of any answer written from it. A row stays that says it existed, with nothing of what it said. That takes a few minutes where Linear shows the trashed item among what changed, and up to a day otherwise. Whether Linear shows a trashed item to a key at all has not been seen: if it does not, the item is hidden like anything else Linear stops showing, not erased. An item you restore from the trash is read again once Linear shows it as changed.
- **A comment you delete in Linear is not erased here.** Linear has no trash for a comment and does not say that one was deleted. Where it stops returning the comment, Kuroko hides it within a day, and its text stays in the database until you remove the account. Whether Linear stops returning a deleted comment has not been seen.
- **The comments on an issue in the trash are hidden, not erased,** and stay so once Linear has removed the issue for good.
- **What Linear stops showing is hidden, not erased:** an issue moved to a team you did not choose, and an issue Linear removed for good while Kuroko was not reading. Kuroko cannot tell either from an item the key may no longer see.
- **A team that the key no longer shows, or that Linear refuses to it, is neither erased nor hidden once a read of it has failed.** Its reads then end with an error, and while they do Kuroko looks for nothing in it and takes nothing of it out of search and answers. A daily listing that comes before such a read can hide what a team the key no longer shows holds: its issues where there are 20 or fewer, and likewise its comments and its projects.
- **What the daily listing finds can take longer.** The listing goes on later while Linear cannot be asked, and is made again a day later when it fails. Where it finds more than 20 items and more than a fifth of a team's issues, comments or projects missing at once, Kuroko changes nothing and the account's row asks you ([using-kuroko.md](../using-kuroko.md#settings)).
- **The people of the workspace are never removed** while the account stays: someone who leaves is kept as last read, with their name and address.
- **Removing the account erases everything read through it from the database,** the people included, though Kuroko's backups made before still hold it until a fresh one replaces them, within the hour ([using-kuroko.md](../using-kuroko.md#settings)): **Remove…** in its row, or `sources remove` ([command-line.md](../command-line.md)).

---

Written from Linear's own pages as read on 2026-12-06: <https://linear.app/docs/api-and-webhooks> (where a key is made, its permissions and teams, the admins' switch), <https://linear.app/developers/graphql> (the address, and how a key is sent) and <https://linear.app/developers/rate-limiting> (what a key is allowed in an hour).
