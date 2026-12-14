# Connecting Google

Kuroko reads your Google calendar through a client that you make in a Google Cloud project of your own, which only your Google account can sign in to. It asks Google for your account's address and for a view of your calendar's events. The one other thing it ever asks of Google is to end its access, when you remove the account.

**What was run.** The sign-in and the calendar's read are written from Google's pages and are tested against answers written from them. They have **not yet been run against Google,** and nobody has clicked through the steps below: their labels are quoted from Google's help pages, and the first real connection has to confirm them. Settings connects Google, and Kuroko reads its calendar for the meeting brief and the cue, each off until you switch it on in Settings, Calendar: while both are off Kuroko reads nothing ([using-kuroko.md](../using-kuroko.md#googles-calendar)).

**The app's setup guide has these steps, each with a button that opens the page it names:** choose **Set up Kuroko…** in Kuroko's menu in the menu bar, then **Sources**, then **Google Calendar**.

## Make a client at Google

The labels are Google's own, as its help pages had them on the day at the foot of this page.

1. In your browser, be signed in to the Google account whose calendar Kuroko should read, and to no other account while you do this.
2. Open <https://console.cloud.google.com/auth/overview/personal?clientType=desktop&isAgent=true>. It makes a project in Personal mode, which only the account that makes it can sign in to: Google does not review it, and shows no warning that it is unverified. Google publishes this link with one more part, which switches on every Workspace service; it is left out here.
3. Under **Select Project**, choose **Create a new project**.
4. As **Application type** choose **Desktop app**, and as **Name** type Kuroko.
5. Leave **Use this client for an AI-powered agent** ticked: Google's calendar server takes no client without it.
6. Tick **I agree to the Google API Services: User Data Policy**, and click **Continue**.
7. In the **OAuth client created** dialog, click **Download JSON**. Google shows the client's secret this once, and the file holds it. Keep the file somewhere private, or delete it once Kuroko is connected: you need the secret again only to connect again, and you can then add a new one under **Clients**, **Add Secret**.
8. Switch on the Calendar API and Google's calendar server in the same project: <https://console.cloud.google.com/flows/enableapi?apiid=calendar-json.googleapis.com,calendarmcp.googleapis.com>.

**A Google Workspace account** may need its administrator. One who forbids making projects has to make it for you, or let you make one. Where Google's page says `admin_policy_enforced` as you allow Kuroko, an administrator has to mark the client as trusted, under **Security**, **API controls**.

## Give the client to Kuroko

- **In the app:** Settings, Sources, Connect Google. Paste the client ID and the client secret, which the file holds as `installed.client_id` and `installed.client_secret`, and click **Connect**. Your browser opens Google's page: pick the same account, leave the box for your calendar's events ticked, click **Allow**, and close the tab when it says so. You have five minutes. Kuroko then checks the account, and its row says who it acts as.
- **FileVault.** Before the account is made, Kuroko asks macOS whether FileVault is on. The account is made either way. When FileVault is off, or Kuroko cannot tell, the form says that what Kuroko reads is, or may be, kept unencrypted on this Mac. Google's policy asks that its users' data be encrypted on a portable device: turn FileVault on in System Settings → Privacy & Security.
- **From the command line,** for development: `sources connect google` takes the client's ID and secret and a refresh token from three variables ([command-line.md](../command-line.md)). It signs in to nothing and asks nothing about FileVault.

Kuroko asks Google for your account's address (`openid` and `email`), which names who the account acts as, and for the view of your calendar's events (`calendar.events.readonly`), which changes nothing in it. A sign-in in which that box was left unticked connects nothing.

## What Kuroko reads

- **Only while the meeting brief or the cue is on.** Both are off until you switch one on in Settings, Calendar. While both are off, Kuroko reads none of your calendar and keeps no row of it.
- **Your primary calendar's events from 30 minutes ago to 18 hours ahead,** every 5 minutes, and at once when Kuroko starts, when your Mac wakes and when the account is connected. A window that Google needs more than four pages of 250 events to give is not stored.
- **Of each event:** its title, its times, its description as plain text, its organizer, the address, name and answer of each person invited, the address of its video call and its link in Google Calendar. Rooms are left out. A link in the description keeps its address as text, which nothing draws as a link.
- **Left out, and erased here if it was read before:** a cancelled event, an all-day event, one you declined, one with nobody invited and no call, which is a block of your own time, and a recurring meeting that Google gives as its series rather than as the day's meeting.
- **From which hosts:** `oauth2.googleapis.com`, for an access that lasts about an hour, and `calendarmcp.googleapis.com`, Google's calendar server, and no other.
- **What it never does:** call a tool of the calendar server that changes anything (it calls `list_events` alone), read another calendar, follow a link, or fetch an attachment.
- **A check,** when you connect, when you press Check the credential and when you press Run the checks in Settings, Diagnostics, asks Google for an access and reads who it acts as, and reads no event. Kuroko never checks a Google account by itself.

## What leaves your Mac because of it

- **To Google, as you connect:** the client's ID and secret, the code your sign-in brought back and a one-time secret that goes with it, in one request from the app to `https://oauth2.googleapis.com/token`. Your browser shows Google's own page, and brings Google's answer back to the app on `127.0.0.1`, where the app listens for five minutes at most.
- **To Google, at each check, and about once an hour while the brief or the cue is on:** the client's ID and secret and Kuroko's grant, for an access. With each read: the access, the times of the window and the version of Kuroko.
- **To Google, when you remove the account:** Kuroko's grant, to end it.
- **To your answer model's provider, while the brief is on:** with each answer of a meeting matched to an event, its brief: the event's title, the names of the people invited and the keys and titles of what the invitation names. The description is read on this Mac for keys and addresses, and never sent.
- **To your speech-to-text provider, while the brief and key terms are on:** the names of the people invited to a matched meeting.
- **To your other model providers:** nothing. The calendar's rows are never cut into chunks, embedded or searched.

## What is not read, or read late

- A change at Google is read at the next read, 5 minutes later at the most.
- An event of another calendar than your primary one, and the events left out above. Whether Google gives a weekly meeting as its series is not known until a real read.
- A Google Workspace calendar that Google holds for an approval, as it may for invitations from outside your organization. Kuroko asks for no approval.
- A read that fails, or that Google asks to wait, stores nothing: Kuroko keeps what it read before, but for an access Google refused (below), and reads again 5 minutes later, or once Google's wait is over.
- Kuroko reads by this Mac's clock: leave the clock set automatically.

## What Kuroko erases, and when

- **A read replaces what was read before in its window.** An event deleted, cancelled or declined at Google goes at the next read where it begins in the window, and otherwise by the rule below.
- **A row goes 7 days after its event ended, or 7 days after the last read that returned it,** whichever comes first, checked every five minutes while Kuroko runs and a switch is on, and at its next start.
- **Every row goes when both switches go off.**
- **When Google refuses Kuroko's access,** as when you remove Kuroko under your Google Account's third-party access, or Google ends it, Kuroko erases the account's rows at its next read, and the account's row says that the credential was refused.
- **Removing the account** erases its calendar rows at once, drops its credential from this Mac, and asks Google to end Kuroko's access. If that request fails, or Kuroko holds no credential for the account then, as its row says, Kuroko stays listed under your Google Account's third-party access until you remove it there.
- **Kuroko's backups made before an erasure** still hold the calendar rows it erased until a fresh one replaces them, within the hour ([using-kuroko.md](../using-kuroko.md#deleting-and-what-is-really-erased)).

## When it stops working

- **Five minutes passed and nothing was connected.** When your browser uses another Google account than the one that made the client, Google shows `client_user_mismatch` and Kuroko only sees the five minutes run out: switch to that account and connect again.
- **You clicked Allow and nothing was connected.** Kuroko stays listed under your Google Account's third-party access until you remove it there.
- **A grant stops working without a word** when Kuroko has not used it for six months, as while both switches are off; when Google deletes a client unused for six months, which it says by email 30 days before; and when one account holds a hundred live grants of one client, of which Google drops the oldest: every connection makes one. The next read or check finds the grant refused, and the account's row says so: remove the account and connect Google again, with a new client if Google deleted the old one.

## What the first real connection has to show

- That the labels above are Google's.
- That a personal account's calendar is answered at all, and whether a weekly meeting comes as the day's meeting. The core's log line `calendar` / `read` tells both: its `outcome`, and its `series`, which counts the meetings that came as their series.
- Whether a meeting under way is returned: Google does not say whether the window bounds an event's start or its end.
- That Google's answer to a refresh names the account, which is what the row's name rests on.
- What Google answers a client made without the agent box, and a project whose calendar server is not switched on.
- Whether Google's sign-in names itself (`iss`) in every answer it sends back, a refusal included.

---

Written from Google's own pages as read on 2026-12-06: <https://support.google.com/cloud/answer/15549945> (a project in Personal mode is not reviewed and shows no warning), <https://support.google.com/cloud/answer/15544987> (making a Personal-mode client, that only the account that made it signs in, and an administrator's part), <https://support.google.com/cloud/answer/15549257> (the Desktop app client, its secret shown once, clients deleted after six months unused, and the agent box), <https://developers.google.com/workspace/guides/configure-mcp-servers> (the link to the Personal-mode set-up, and the agent box for Google's MCP servers), <https://developers.google.com/workspace/calendar/api/v3/reference/mcp> (the calendar server's tools, and the scope `list_events` takes), <https://developers.google.com/workspace/guides/mcp-elicitation> (approvals), <https://developers.google.com/identity/protocols/oauth2/native-app> (signing in through the browser to an address on this Mac, and ending a grant), <https://developers.google.com/identity/protocols/oauth2> (why a grant stops working, and the hundred grants), <https://support.google.com/a/answer/7281227> (what a Workspace administrator controls) and <https://developers.google.com/workspace/workspace-api-user-data-developer-policy> (user data encrypted on a portable device).
