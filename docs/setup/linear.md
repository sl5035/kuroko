# Connecting Linear

Kuroko reads a Linear workspace with a personal API key that you make in Linear and hand to Kuroko. It reads, and never writes.

**What was run.** The connector is written from Linear's schema and documentation and is tested against responses written from them. It has **not yet been run against a real workspace.** Nothing in the app connects Linear yet either: the Sources panel is not built and no core may reach Linear's address, so today nothing is read. This page says what connecting takes, and what Kuroko does once that is built.

## Make a key in Linear

The labels are Linear's own, as its help page had them on the day at the foot of this page.

1. In Linear, open **Settings > Account > Security & Access**.
2. Create a personal API key there. If you cannot, an admin of the workspace may have switched members' keys off: admins decide that under **Settings > Administration > API > Member API keys**, and can always create keys themselves.
3. Do not give the key full access. Restrict it to certain permissions and, of Read, Write, Admin, Create and update issues and Create comments, choose **Read** alone. Kuroko sends Linear nothing but reads.
4. To keep some teams from Kuroko altogether, limit the key to specific teams. Kuroko cannot read what the key does not show.
5. Copy the key.

An admin sees the workspace's keys in the same place as that switch, and can revoke one there.

## Give the key to Kuroko

- **In the app:** Settings, Sources, Add, once that panel is built. You then choose which of the teams the key shows are read.
- **Until then** only the command line makes a Linear account, and for development alone: `sources connect linear` takes the key from the variable `KUROKO_SOURCE_LINEAR_API_KEY` ([command-line.md](../command-line.md)). The key is saved nowhere, its check cannot be made, and nothing is read.

## What Kuroko reads

- **The people of the workspace,** and **of each team you chose** its issues with their history (who an issue was assigned to, its state, its due date and its priority), the comments on them, and its projects.
- **How often:** each of these every 2 minutes, and less often for an account of more than 6 teams. Once a day it also lists what each team holds, to learn what is gone.
- **At what pace:** Linear allows you so much in an hour, which on the day below was 2,500 requests and 3,000,000 points for all your keys together, and gives it back evenly as the hour passes. Kuroko keeps half of each in reserve where it can: where the next page of a long read or of a listing would leave less than half, it waits until the half is back. That does not hold what it uses in an hour to half, since it may spend whatever Linear gives back above the half. Four things are asked for whatever is left: a check of your key, the regular look for changes, which by itself takes at most a quarter of the requests, the first page of what changed or of a listing, and an item read again by its id.
- **From which host:** `api.linear.app`, and no other.
- **What it never does:** write to Linear, follow a link, or fetch an attachment.

## What leaves your Mac because of it

- **To Linear:** your API key, and read-only queries that name the teams you chose, the times read from and to, and the ids of items read again.
- **To your model providers:** an item read from Linear is cut into chunks like any other source's. Its title and text go to the embedding provider, and its excerpts to the answer model when a question finds them ([using-kuroko.md](../using-kuroko.md#what-leaves-your-mac)).

## What is not read, or read late

- A bot's comments are not read.
- The comments on an issue that is in Linear's trash leave search within a day, and come back if the issue is restored.
- Comments on a passage of an issue's description may not be read: Linear may keep them apart from the issue's comments.
- A team that Linear has archived is not offered.
- When an issue moves between two teams you chose, its earlier comments can be out of search for up to a day.
- When an issue moves in from a team you did not choose, its earlier comments are not read until they change.
- Kuroko reads Linear by this Mac's clock. A clock that runs more than a minute fast makes it miss changes: leave the clock set automatically.

## What a deletion in Linear does here

Kuroko erases what Linear says is deleted, and Linear says so only of what is in its trash. What goes in any other way is at most hidden: taken out of search and answers, with its text still in Kuroko's database.

- **An issue or a project you move to Linear's trash is erased here, where Linear still shows it to your key as trashed:** every version of its text, with what search holds of it and the lines of any answer written from it. A row stays that says it existed, with nothing of what it said. That takes a few minutes where Linear shows the trashed item among what changed, and up to a day otherwise. Whether Linear shows a trashed item to a key at all has not been seen: if it does not, the item is hidden like anything else Linear stops showing, not erased. An item you restore from the trash is read again once Linear shows it as changed.
- **A comment you delete in Linear is not erased here.** Linear has no trash for a comment and does not say that one was deleted. Where it stops returning the comment, Kuroko hides it within a day, and its text stays in the database until you remove the account. Whether Linear stops returning a deleted comment has not been seen.
- **The comments on an issue in the trash are hidden, not erased,** and stay so once Linear has removed the issue for good.
- **What Linear stops showing is hidden, not erased:** an issue moved to a team you did not choose, and an issue Linear removed for good while Kuroko was not reading. Kuroko cannot tell either from an item the key may no longer see.
- **The name of a project you delete stays in its issues.** An issue's text names its project, and deleting the project erases at most the project: the name stays in search until Linear shows the issue changed without it, and in the database for as long as the issue is kept.
- **The people of the workspace are never removed** while the account stays: someone who leaves is kept as last read, with their name and address.
- **Removing the account erases everything read through it,** the people included (`sources remove`, [command-line.md](../command-line.md)).

---

Written from Linear's own pages as read on 2026-12-06: <https://linear.app/docs/api-and-webhooks> (where a key is made, its permissions and teams, the admins' switch), <https://linear.app/developers/graphql> (the address, and how a key is sent) and <https://linear.app/developers/rate-limiting> (what a key is allowed in an hour).
