# Connecting Slack

Kuroko reads the channels you choose in one Slack workspace with the user token of a Slack app that you create there from Kuroko's manifest. It reads, and never writes.

**What was run.** The connector is written from Slack's Web API reference and is tested against responses written from it. On 2026-12-14 the installed app read two channels of a real workspace, about 600 messages. That read found two faults, both fixed since: a channel never showed as read through and was asked every few seconds instead of every two minutes, and the first read took 11.4 minutes, since it asked again for people's names it had already asked for. **The fixed connector has not yet read a real workspace.** Settings connects Slack; this page says what that takes, and what Kuroko then does.

**The app's setup guide has these steps, each with a button that opens the page it names:** choose **Set up Kuroko…** in Kuroko's menu in the menu bar, then **Sources**, then **Slack**.

## Before you start

- **An admin may have to approve the app.** By default any member of a workspace can install an app. A Workspace Owner can turn on app approval, and in an Enterprise organization it is on for every workspace once the organization has set an app policy. Installing then needs approval, which members may be allowed to ask for, and whoever approves it approves the scopes the app asks for: the messages and names of the public channels and of the private channels you are in, and who people are. Wait for that approval: Kuroko offers no other way in.
- **Your company's rules come first.** Kuroko keeps a copy of what it reads on your Mac and sends excerpts of it to the model providers you chose. Ask whether your company allows that before you connect.
- **A token reads one workspace.** For a second, create the app there too, and connect a second account.

## Create the app from Kuroko's manifest

The labels are Slack's own, as its pages had them on the day at the foot of this page.

1. Signed in to the workspace in your browser, open the link below: it opens Slack's form for a new app with the manifest filled in. Or open <https://api.slack.com/apps?new_app=1>, click **Create New App**, choose to create the app from a manifest, and paste the manifest below.
2. Pick the workspace, click **Next**, check that the summary matches the manifest, and click **Create**.

```
https://api.slack.com/apps?new_app=1&manifest_json=%7B%22_metadata%22%3A%7B%22major_version%22%3A1%7D%2C%22display_information%22%3A%7B%22name%22%3A%22Kuroko%20(personal)%22%2C%22description%22%3A%22Reads%20the%20conversations%20I%20choose%20into%20Kuroko%20on%20my%20own%20Mac.%20Read-only.%22%7D%2C%22oauth_config%22%3A%7B%22scopes%22%3A%7B%22user%22%3A%5B%22channels%3Ahistory%22%2C%22groups%3Ahistory%22%2C%22channels%3Aread%22%2C%22groups%3Aread%22%2C%22users%3Aread%22%5D%7D%7D%2C%22settings%22%3A%7B%22org_deploy_enabled%22%3Afalse%2C%22socket_mode_enabled%22%3Afalse%2C%22token_rotation_enabled%22%3Afalse%7D%7D
```

```json
{
  "_metadata": {
    "major_version": 1
  },
  "display_information": {
    "name": "Kuroko (personal)",
    "description": "Reads the conversations I choose into Kuroko on my own Mac. Read-only."
  },
  "oauth_config": {
    "scopes": {
      "user": ["channels:history", "groups:history", "channels:read", "groups:read", "users:read"]
    }
  },
  "settings": {
    "org_deploy_enabled": false,
    "socket_mode_enabled": false,
    "token_rotation_enabled": false
  }
}
```

The manifest asks for five scopes, each for your own user and none for a bot: `channels:history` and `groups:history` read the messages of public and private channels, `channels:read` and `groups:read` their names, and `users:read` who people are. It makes no bot, turns Socket Mode off and subscribes to no event, and leaves token rotation off, so the token does not expire. Change none of it. Rotation cannot be turned off once it is on, and Kuroko refuses a token of an app that has it (one that begins `xoxe.`): such an app has to be created again.

## Install it, and copy the token

1. In the app's settings, open **OAuth & Permissions** and click **Install to Workspace**. Where your workspace needs approval, ask for it as Slack offers, and go on once the app is approved.
2. Slack asks you to allow the app: click **Allow**.
3. Back on **OAuth & Permissions**, under **OAuth Tokens**, copy the token that begins `xoxp-`: the user token, which Settings calls the User OAuth Token.

Slack uninstalls such an app when the member who installed it leaves the workspace or becomes a guest, and revokes the tokens of a member who is deactivated. Kuroko's check of the token then says that Slack refuses it.

## Give the token to Kuroko

- **In the app:** Settings, Sources, Add a source: choose Slack, paste the token as its User OAuth Token, and click Add. Before the account is made, Kuroko asks macOS whether FileVault is on. The account is made either way. When FileVault is off, or Kuroko cannot tell, the form says that what Kuroko reads from Slack is, or may be, kept unencrypted on this Mac, and that FileVault is in System Settings → Privacy & Security. Then Choose what to read offers the channels you are in that are not archived, by name, with How far back. It offers those of the first ten pages of Slack's list of them, 200 a page at most, so a channel past those pages is not offered.
- **From the command line,** for development: `sources connect slack` takes the token from the variable `KUROKO_SOURCE_SLACK_USER_TOKEN` ([command-line.md](../command-line.md)). It asks nothing about FileVault.

## Direct messages, for development only

Nothing made in the app reads a direct message: an account added in Settings reads channels alone. Only `sources connect slack --options '{"directMessages":true}'` makes an account that is also offered and reads your direct messages and group direct messages, and its token must come from an app made from this manifest, which adds `im:history`, `mpim:history`, `im:read` and `mpim:read`:

```json
{
  "_metadata": {
    "major_version": 1
  },
  "display_information": {
    "name": "Kuroko (personal)",
    "description": "Reads the conversations I choose into Kuroko on my own Mac. Read-only."
  },
  "oauth_config": {
    "scopes": {
      "user": [
        "channels:history",
        "groups:history",
        "channels:read",
        "groups:read",
        "users:read",
        "im:history",
        "mpim:history",
        "im:read",
        "mpim:read"
      ]
    }
  },
  "settings": {
    "org_deploy_enabled": false,
    "socket_mode_enabled": false,
    "token_rotation_enabled": false
  }
}
```

```
https://api.slack.com/apps?new_app=1&manifest_json=%7B%22_metadata%22%3A%7B%22major_version%22%3A1%7D%2C%22display_information%22%3A%7B%22name%22%3A%22Kuroko%20(personal)%22%2C%22description%22%3A%22Reads%20the%20conversations%20I%20choose%20into%20Kuroko%20on%20my%20own%20Mac.%20Read-only.%22%7D%2C%22oauth_config%22%3A%7B%22scopes%22%3A%7B%22user%22%3A%5B%22channels%3Ahistory%22%2C%22groups%3Ahistory%22%2C%22channels%3Aread%22%2C%22groups%3Aread%22%2C%22users%3Aread%22%2C%22im%3Ahistory%22%2C%22mpim%3Ahistory%22%2C%22im%3Aread%22%2C%22mpim%3Aread%22%5D%7D%7D%2C%22settings%22%3A%7B%22org_deploy_enabled%22%3Afalse%2C%22socket_mode_enabled%22%3Afalse%2C%22token_rotation_enabled%22%3Afalse%7D%7D
```

An excerpt of a direct message is marked Direct message in the panel. A direct message adds nobody to the names sent as key terms. A person of the workspace is among them all the same where Slack shows that their profile changed in the last 30 days.

## What Kuroko reads

- **The people of the workspace,** by the name each shows and their handle, and no email address, once a day.
- **Of each channel you chose,** what people wrote: first messages and the replies in their threads, with their edits. A mention of a person is written with their name, else with the name the message gives them, else as @someone. A mention of a channel is written with the name the message gives it, or with its own name where it is the channel being read, and otherwise as #channel. A link is written with its address, and a file by its title or name, never its content.
- **How often:** each channel every 2 minutes, which reads its last 72 hours again, and any thread whose replies Slack counts otherwise than before. Once a day, and whenever Kuroko has not read it for 10 minutes, as after your Mac slept, it reads the last 14 days again, with every thread that had a reply in the last 72 hours; after more than 14 days away, back to where it last read. The first read goes back 90 days.
- **How far back:** 90 days at most, whatever you choose. Moving it back later reads nothing again, since the last twelve months already reach past 90 days, and the choice says so: **The last 90 days, nothing read again**. Where the command line set a time within the last 90 days, moving it back reads the account again from the start, and the choice says **The last 90 days, read again from the start**. After more than 90 days away, what was said before the last 90 is not read.
- **At what pace:** Slack allows an app 50 or more requests a minute, in a workspace, to each method that reads channels. Kuroko spreads an account's requests over the channels it reads, so that all of them together send about 40 a minute: with 20 channels, each sends a request every 30 seconds on average. A channel's first read sends one for each 200 messages, one for each thread with replies, and one for each person it meets, whose name it asks once however many runs the read takes. A first read of many busy channels takes hours, and a channel's new messages wait while a read of it is under way: for minutes once a day while its 14 days are read again. When Slack says that the limit was reached, every channel of the account waits as long as Slack says.
- **From which host:** `slack.com`, and no other.
- **Never read:** a bot's messages, notices such as who joined a channel, link previews and attachments, reactions, and files themselves. A channel shared with another company, or waiting to be shared with one, is not offered.
- **What it never does:** write to Slack, or follow a redirect.

## What leaves your Mac because of it

- **To Slack:** your token, and read-only requests that name the channels you chose by their ids, the times read between, the threads read, and the people whose names are looked up. A check of your token asks who it acts as and which scopes it holds, and lists the channels you are in: once a day, and whenever you ask for one or replace the token.
- **To your model providers:** a message read from Slack is cut into chunks like any other source's. Its text goes to the embedding provider. Each chunk of a thread or a stretch of a channel, but a direct message's, also goes alone, its title and text and nothing else, to the model that serves Reading for search, which lists what the chunk settles, and those sentences go to the embedding provider. When a question finds its excerpts, they go to the answer model, and with each line that model writes that names a source, to the model that checks the line ([using-kuroko.md](../using-kuroko.md#what-leaves-your-mac)). An excerpt of a private channel is marked Private in the panel.
- **What the copy holds** is other people's names and words. It stays on this Mac, and goes from the database when you remove the account.

## What is not read, or read late

- A new reply in a thread whose first message is more than 72 hours old is read at the daily read of the 14 days. In one whose first message is older than 14 days it is not read, unless it was also sent to the channel.
- An edit or a deletion of a first message more than 72 hours old waits for the daily read, and of one more than 14 days old is never seen.
- An edit or a deletion of a message 3 to 14 days old, made while your Mac slept in the middle of a read of its channel, is found at the daily read of the 14 days, up to a day late.
- An edited reply is seen at the daily read where its thread had a reply in the last 72 hours, and otherwise only once the thread changes again: Slack shows a reply's edit nowhere but in its thread.
- A message or an edit of the 5 seconds before a read waits for the next read that reaches it. Kuroko reads Slack by this Mac's clock: leave it set automatically.
- A channel made private is marked so at the next read of its 14 days, for those 14 days. Its older excerpts stay unmarked.
- A public channel you leave in Slack is still read until you take it out of what Kuroko reads. A private channel you leave stops being read, with an error in its row, and what was read of it stays. A channel that becomes shared with another company, or waiting to be, is still read until the next read of its 14 days, a day later at most, and then stops the same way: what anyone wrote in it until then, the other company's people included, stays until you remove the account.

## What a deletion in Slack does here

- **A message deleted in Slack is erased here** once a read of its channel misses it: every version of its text, with what search holds of it and the lines of any answer written from it. A row stays that says it existed, with nothing of what it said. A deleted first message is missed at the next read while it is less than 72 hours old, and at the daily read while it is less than 14 days old; a deleted reply when its thread is read again, which its deletion brings about: at the next read while the thread's first message is less than 72 hours old, and at the daily read while it is less than 14 days old.
- **A first message deleted while its thread has replies** is erased at the next read that reaches it, and its replies stay.
- **A message your workspace's admins redact** stays here as it was read, until it is deleted in Slack and a read misses it.
- **When much goes at once,** more than 20 messages of a channel and more than a fifth of those one read looked at, Kuroko erases none of them then. Each is counted in the channel's row among the items that could not be read, and is erased a day later if it is still missing.
- **A message more than 14 days old is never erased here** by its deletion in Slack. Removing the account erases it.
- **A channel deleted in Slack** erases nothing here: it stops being read, with an error in its row, and what was read of it stays until you remove the account.
- **Removing the account erases everything read through it,** the people included (`sources remove`, [command-line.md](../command-line.md)), though Kuroko's backups made before still hold it until a fresh one replaces them, within the hour ([using-kuroko.md](../using-kuroko.md#settings)).

## Slack's terms, and whose reading decides

Kuroko does not settle for you whether your use fits Slack's terms: the reading is yours, and your company's. As read on the day below, Slack's API Terms and its Developer Policy say this, and leave the rest open:

- **Whose app this is.** You create the app in your own workspace, which Slack calls an internal app, and Slack's note of 2025-10-13 says that its rules for apps offered to other organizations never applied to such an app. The texts do not say whether Kuroko, by publishing the manifest, offers an app of its own.
- **Your model provider.** The Developer Policy, which binds every developer, forbids "sharing Data with third parties under any circumstances". That a provider answering for you is no such third party is a reading that no text confirms.
- **What the policy asks.** A public privacy policy; consent from the people whose data is used, which can include your colleagues; data "stored and served using strong encryption", which on this Mac only FileVault gives; no model trained on the data, so choose provider settings under which it is not used for training; and the data deleted when the app is: remove the account.
- **Bulk copies.** Slack's note of 2025-05-29 speaks against third-party apps that download conversations in bulk to index them.
- **The Free plan** shows 90 days of history. Kuroko keeps what it read once Slack hides it, which Slack could read as getting round its pricing.

---

Written from Slack's own pages as read on 2026-12-06: <https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests> (creating an app from a manifest, and the link that fills in the form), <https://docs.slack.dev/app-management/quickstart-app-settings> (Create New App, OAuth & Permissions, Install to Workspace, Allow, and the tokens under OAuth Tokens), <https://docs.slack.dev/authentication/tokens> and <https://docs.slack.dev/authentication/using-token-rotation> (a user token begins `xoxp-`, and rotation cannot be turned off), <https://slack.com/help/articles/202035138> and <https://slack.com/help/articles/222386767> (who may install an app, and app approval), <https://docs.slack.dev/app-management/distribution> and <https://slack.com/help/articles/360000446446> (an app uninstalled when its installer leaves, and a deactivated member's tokens), <https://docs.slack.dev/apis/web-api/rate-limits> (the requests allowed a minute), <https://docs.slack.dev/reference/objects/conversation-object> (a channel shared, or waiting to be shared, with another company), <https://slack.com/help/articles/115003205446> (the Free plan's 90 days), and <https://slack.com/terms-of-service/api>, <https://docs.slack.dev/developer-policy> and Slack's changelog entries of 2025-05-29 and 2025-10-13 (the terms).
