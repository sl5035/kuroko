# Connecting Notion

Kuroko reads the pages you choose in a Notion workspace, with every page and database under them, through a token that you make at Notion and hand to Kuroko. It reads, and never writes.

**What was run.** The connector is written from Notion's API reference and is tested against responses written from it. It has **not yet been run against a real workspace:** nothing in it has asked Notion anything.

**The app's setup guide has these steps, each with a button that opens the page it names:** choose **Set up Kuroko…** in Kuroko's menu in the menu bar, then **Sources**, then **Notion**.

## Make a token at Notion

Either kind of token will do. The labels are Notion's own, as its pages had them on the day at the foot of this page.

**A personal access token** acts as you, and reads what you can read in one workspace.

1. Open **Personal access tokens** in Notion's Developer portal, `https://www.notion.so/developers/tokens`, and select **New token**.
2. Name it, such as Kuroko, and give it the **Notion API** capability alone. Choose an **Expiration**: **7 days**, **30 days**, **90 days**, **180 days** or **1 year**, which is what you get when you choose none. If a workspace picker appears, select the workspace.
3. Select **Create token**, and copy the token: Notion does not show it again.

Notion offers no token of this kind that can only read: the Notion API capability can also create and update. So Kuroko's code sends Notion eight kinds of read, and refuses any other request before it leaves this Mac. A workspace's policy decides who may make such a token, on some plans its owners alone. An expired token is refused, and a new one is made the same way.

**An internal connection** acts as a bot of its own, and reads only the pages shared with it. Only a workspace owner can make one.

1. In the Developer portal, `https://app.notion.com/developers/connections`, select **New connection** on the **Developer connections** tab. Name it, choose **API token** under **Authentication method**, and select **Create connection**.
2. On its **Configuration** tab, keep **Read content**, choose **User information without email addresses**, and grant nothing else. Copy its **API token** there.
3. On its **Content access** tab, select **Edit access** and choose the pages Kuroko may read; or, on a page, **•••**, then **Connections** and **+ Add connection**. Sharing a page shares every page under it.

Without user information, every page is still read and nobody is named: a mention reads `@someone`, a page has no author, and no one's name or address is stored. The check of the token does not say so.

## Give the token to Kuroko

- **In the app:** Settings, Sources, Add a source: choose Notion. The form first shows what Kuroko reads, keeps and sends (the notice below) and a box to tick that you agree: Add stays off, and nothing leaves the window, until the box is ticked and the token typed. Kuroko then checks the token and offers the pages at the top of what it sees. Choose the ones to read, and how far back.
- **From the command line,** for development on a throwaway workspace: `sources connect notion` takes the token from the variable `KUROKO_SOURCE_NOTION_TOKEN` ([command-line.md](../command-line.md)). It shows no notice and asks nothing: typing it agrees to what the notice says.

## What Kuroko reads

- **The pages you choose, and everything under them:** the text of each page, its subpages, the pages in its toggles and columns, the databases that lie in it, and each of their rows with its properties, a line each before the row's own text. And the people they name: by name and, where the token gives them, by email address.
- **Not read:** comments, uploaded files and images, a linked view of a database that lies elsewhere, a meeting's transcript, and a database at the top of the workspace, which is never offered: it is read only where it lies under a page you choose.
- **What the check reads:** who the token acts as, and the titles of the pages at the top of what it sees, which it offers. It also asks for the content of the first page you chose, to learn whether the token may read it, and keeps nothing of it; while you have chosen none, it asks for the first page it offers, alone and not its content. It reads at most 50 replies of Notion's search, a hundred pages each: in a workspace of more pages a top page last edited long ago may not be offered, and a connection shared with just the pages to read avoids that. A page shared with an internal connection whose parent page it cannot see is offered; one in a toggle or a column of such a page is not.
- **How far back:** a page last edited before the day you give is stored as nothing, but its content is still read, at the first read and at each daily look, to find what lies under it.
- **How late:** a page is read once its last edit is 90 seconds old by Notion's clock, since Notion may keep two edits of one minute under one time. Each page you chose is polled every 5 minutes, through Notion's search, each database's query and the trash, back to 10 minutes before the last poll's end, since search shows an edit late. A first read takes about two requests a page, at two requests a second.
- **Once a day** Kuroko reads the content of every page and lists every row again, to learn what is gone: about one request for each page and row. A tag in a page that it cannot read gives that day's look up while the tag stands, and finds nothing gone.
- **From which host:** `api.notion.com`, and no other. Every request names the version of Notion's API it was written for, `2026-12-01`.

## What leaves your Mac because of it

- **To Notion:** your token, and read requests that name the pages you chose and those under them by their ids, the data sources of their databases, and the people they name. To learn whether a page or a database lies under a page you chose, they also name, by their ids, what lies above it and any page or database that a page shows from elsewhere: pages, blocks and the data sources of databases, wherever in the workspace these lie.
- **To your model providers:** a page is cut into chunks like any other source's. Its title and text go to the embedding provider and, with the names of the people who wrote it, to the model that reads facts when a reading of it is asked for. Each chunk of it also goes alone, its title and text and nothing else, to the model that serves Reading for search, which lists what the chunk settles, and those sentences go to the embedding provider. When a question finds its excerpts, they go to the answer model, each line opened with the day it was first written, and with each line that model writes that names a source, to the model that checks the line ([using-kuroko.md](../using-kuroko.md#what-leaves-your-mac)).

## The notice

Settings shows this before an account of Notion is added, with a box that reads "I agree that Kuroko reads, keeps and sends what this notice describes.":

> Kuroko copies to this Mac the text of the pages you choose and of every page under them, the names and email addresses of the people they name, and the titles of the pages at the top of what the token can see, so that you can choose. It keeps them until you remove this source. It sends that text to the model that serves Reading for search, excerpt by excerpt, to list what each settles, that text with the sentences listed to your embedding provider, and excerpts of it to your answer model, and to the model that checks its lines, when you ask. It sends Notion read requests and nothing else: a personal access token could also write, so Kuroko's code allows eight kinds of read and no other request. Notion's developer terms ask Kuroko for your consent before it collects any of this.

What the notice does not fit is on this page: a row's properties are copied with its text; a page older than the day you give is still read each day for what lies under it; the check asks for one page's content and keeps none of it; and what is hidden stays on this Mac until you remove the account. Nothing records that the box was ticked.

## What a deletion in Notion does here

- **A page under one you chose that is put in the trash is erased here,** at the next poll if putting it there moved the time of its last edit, which nobody has seen yet either way, and otherwise within a day, when the daily look asks Notion for it by its id. The pages read under it are erased with it, and a page under a block or a database in the trash by the daily look. A page taken back out of the trash with that time unmoved stays erased until it changes.
- **A page Notion no longer finds under one you chose, or that moved out from under it,** is hidden within a day: taken out of search and answers, with its text kept in Kuroko's database until you remove the account. Notion answers for a page deleted for good as for one closed to the token, so Kuroko cannot tell the two apart. A page that moved out is read no more from the next poll that shows it, nor is any page under it, and the daily look hides them all.
- **The daily look changes nothing when many pages look gone at once,** more than 20 that are also more than a fifth of the pages and rows Kuroko holds of the page you chose, as when a large part of it goes to the trash or moves out. Settings then says how many, and they stay in search and answers until you choose Ask about the missing items ([using-kuroko.md](../using-kuroko.md#settings)). While a tag it cannot read stands in a page, the daily look finds nothing gone.
- **A page you chose that is put in the trash** is erased at the next poll, with everything read under it, and no poll reads it while it stays there. The daily look still asks for its content and for that of the pages under it, and the check asks for its content where it is the first page you chose, but neither stores what they say. Taken back out, a page stays erased until it changes.
- **A page you chose that Notion no longer finds,** deleted for good or no longer shared with the token, keeps everything read of it and under it, in search and answers, until you remove the account. Its reads stop with an error until Notion answers for it again.
- **Removing the account erases everything read through it,** the people included (`sources remove`, [command-line.md](../command-line.md)), though Kuroko's backups made before still hold it until a fresh one replaces them, within the hour ([using-kuroko.md](../using-kuroko.md#settings)).

## When a read stops

- **A database with more than 10,000 rows made in one minute** stops the first read and the daily look of the page you chose that holds it: Notion shows a query no more than 10,000 rows, and keeps when a row was made to the minute.
- **A limit that Notion says not to retry** (`public_api_request_blocked`) stops the stream like a refusal, until a later read gets through: one is asked for after the account's next check, a day later at the latest.

---

Written from Notion's own pages as read on 2026-12-06, the one on personal access tokens again on 2026-12-08: <https://developers.notion.com/guides/connections-and-tokens/personal-access-tokens> (where a token is made, its capabilities, its expiry and who may make one), <https://developers.notion.com/guides/connections-and-tokens/internal-connections> (an internal connection and how a page is shared with it), <https://developers.notion.com/reference/capabilities> (the capabilities' names), <https://developers.notion.com/reference/request-limits> (the limit that is not to be retried) and <https://developers.notion.com/reference/query-a-data-source> (a query's 10,000 rows).
