import { expect, type Locator, type Page } from "@playwright/test"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { homePaths, type CoreConnection } from "@kuroko/core/client"
import type { MethodResult } from "@kuroko/protocol"
import {
  connectWhenServed,
  CORE_READY_MS,
  filesHolding,
  LINEAR_KEY,
  loggedOf,
  MODEL_KEY,
  openedWithStandInKey,
  quitApp,
  sealedWithStandInKey,
  showSection,
  SLACK_TOKEN,
  test,
  windowAt
} from "./support"

/** The page asks a running core again every five seconds: long enough for that to have happened twice over. */
const ASKED_AGAIN_MS = 15_000
/** What Sources says while the core lists no account, over the form that adds one. */
const NO_SOURCE = "No source is connected yet. Add one below."
/** What the panel says of an answer whose lines the core erased. */
const LINES_GONE = "Cited · Its lines are no longer kept: a source it was written from has been deleted."
/** Whom the key acts as in the made-up Linear workspace, and its two teams as a check of the key offers them. */
const VIEWER = "Ada Lindqvist"
const ENGINEERING = "Engineering (ENG)"
const OPERATIONS = "Operations at wren-lattice (OPS)"
/** A question about one issue of the workspace, and the line the scripted model provider answers it with from that issue. */
const CARD_FORM = "Who has the card form retry?"
const CARD_FORM_LINE = "Bram Osei has the card form retry (since 2026-10-06; was Ada Lindqvist)"
/** The issue that says so, as the tracker titles it. */
const ISSUE_TITLE = "ENG-2 Retry the card form once"
/** Whom the token acts as in the made-up Slack workspace, as Slack names them, and the private channel a check of it offers. */
const SLACK_SELF = "mokafor"
const PRIVATE_CHANNEL = "cinder-wharf"
/** What the form says of a Slack account made while FileVault was off, or not known to be on, by what macOS told the shell. */
const FILE_VAULT_NOTICE = {
  off: "FileVault is off, so what Kuroko reads from this source is kept unencrypted on this Mac. Turn FileVault on in System Settings → Privacy & Security.",
  unknown:
    "Kuroko could not tell whether FileVault is on, so what it reads from this source may be kept unencrypted on this Mac. FileVault is in System Settings → Privacy & Security."
} as const
/** The requests that read what is said in a conversation, which a Slack account makes only once it is set to read one. */
const READS_A_CONVERSATION = /\/api\/conversations\.(history|replies)$/
/** Two accounts of the made-up workspace, each under a name and with a made-up key of its own, in the order they are added. */
const TWO_ACCOUNTS = [
  { label: "Linear one", key: "made-up-key-for-linear-one" },
  { label: "Linear two", key: "made-up-key-for-linear-two" }
] as const
/** What is typed into the second account's form for a new credential, which is never sent. */
const TYPED = "typed-but-not-sent"
/** A meeting a client keeps, which the core then lists as a source of its own. */
const KEPT_MEETING = { title: "Card form hand-over", line: "the retry moves to the new card form on friday" }
/** What the command line calls the account it makes before the app starts. */
const NEVER_SET_UP = "Never set up"
/** An account id of 26 characters of Crockford's base 32 that no core made, under which a vault entry is left. */
const GONE_ACCOUNT = "01KR".padEnd(26, "0")
/** The repository's folder, which the command line is run from. */
const REPOSITORY = path.resolve(__dirname, "../../..")

type Account = MethodResult<"sources.list">["accounts"][number]

/** How the shell says its core is doing, asked over the bridge. */
function coreState(window: Page): Promise<string> {
  return window.evaluate<string>(`window.api.invoke("core:state").then((status) => status.state)`)
}

/** Types a question into the panel's box and sends it, as a user does. */
async function ask(panel: Page, question: string): Promise<void> {
  await panel.getByRole("textbox", { name: "Question" }).fill(question)
  await panel.getByTitle("Send (Enter)").click()
}

/** The answers the panel shows, each with its question, in the order it shows them. */
function answers(panel: Page): Locator {
  return panel.getByRole("article")
}

/** Where the panel says an answer stands, by the answer's place among those it shows. */
function standing(panel: Page, place: number): Locator {
  return panel.getByRole("article").nth(place).getByRole("status")
}

/** An account as the core lists it now, asked by a client of the test's own. */
async function listedAccount(client: CoreConnection, accountId: string): Promise<Account> {
  const found = (await client.call("sources.list", {})).accounts.find((account) => account.accountId === accountId)
  if (found === undefined) throw new Error(`the core lists no account ${accountId}`)
  return found
}

/** A stream's name as its row shows it: the name the check gave the team in the place of the team's id. */
function shownAs(stream: string, team: { id: string; name: string }): string {
  return stream
    .split(":")
    .map((part) => (part === team.id ? team.name : part))
    .join(":")
}

/** The names `vault.json` holds an entry under; none while there is no file. */
function vaultNames(home: string): string[] {
  const file = path.join(home, "vault.json")
  return fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>) : []
}

/** The tests' own environment without a variable that hands a command a credential, a provider's key or a data folder. */
function withoutKeysOrFolder(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^KUROKO_|_API_KEY$/.test(name)))
}

/** What macOS says of FileVault, asked as the shell asks it: fdesetup's status and its one word, within the shell's 5 seconds. */
function fileVaultNow(): "on" | "off" | "unknown" {
  const asked = spawnSync("/usr/bin/fdesetup", ["isactive"], { encoding: "utf8", timeout: 5_000 })
  // A command that could not start or outlasted the limit has an error and no status: it said nothing of FileVault.
  if (asked.error !== undefined) return "unknown"
  const said = asked.stdout.trim()
  if (asked.status === 0 && said === "true") return "on"
  if (asked.status === 1 && said === "false") return "off"
  return "unknown"
}

/** What follows `said` on each line of the shell's log that holds it, in the order written: the data the line was written with. */
function shellLogged(home: string, said: string): string[] {
  const lines = fs.readFileSync(path.join(homePaths(home).logsDir, "shell.log"), "utf8").split("\n")
  return lines.flatMap((line) => {
    const at = line.indexOf(said)
    return at === -1 ? [] : [line.slice(at + said.length).trim()]
  })
}

test("a Linear account added in Settings is checked and read from a stand-in, answers a question about one of its issues, pauses, and leaves nothing of itself once removed", async ({
  home,
  launchApp,
  models,
  linear
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  // The shell connects an account only through a core it has reached itself.
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")

  // Where a source's requests and the prompts go is no window's to say: a client of the test's own names the two stand-ins,
  // and hands the core the key the scripted model provider takes, before anything is added.
  const client = await connectWhenServed(homePaths(home).socket)
  await client.call("settings.set", {
    changes: { "sources.endpoints": { linear: linear.url }, "models.endpoints": { openai: models.url } }
  })
  await client.call("secrets.set", { name: "openai.apiKey", value: MODEL_KEY })
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Sources")
  await expect(settings.getByText(NO_SOURCE, { exact: true })).toBeVisible()

  // The key goes the way a user's does: pasted into the form that adds a source, which offers Linear first. Once the shell
  // has taken it, the field is empty again.
  const adding = settings.getByRole("form", { name: "Add a source" })
  await expect(adding.getByRole("combobox", { name: "Source", exact: true }).locator("option:checked")).toHaveText("Linear")
  const keyField = adding.getByLabel("personal API key", { exact: true })
  await keyField.fill(LINEAR_KEY)
  await adding.getByRole("button", { name: "Add", exact: true }).click()
  await expect(keyField).toHaveValue("")

  // The form asks for the key's check by itself, and the account's row, named as the source when no name is typed, says
  // whom the key acts as once the stand-in has answered it. The test asks for no check.
  const account = settings.getByRole("region", { name: "Linear", exact: true })
  await expect(account.getByText(`Acts as ${VIEWER}`, { exact: true })).toBeVisible({ timeout: ASKED_AGAIN_MS })
  const { accounts } = await client.call("sources.list", {})
  expect(accounts).toHaveLength(1)
  const [{ accountId }] = accounts

  // What to read is chosen among the teams the check offered, the private one marked so. Everything is read: the made-up
  // workspace is of October 2026, which the last twelve months stop reaching a year on.
  const choosing = account.getByRole("form", { name: "What Linear reads" })
  await expect(choosing.getByRole("checkbox")).toHaveCount(2)
  await expect(choosing.getByRole("checkbox", { name: OPERATIONS, exact: true })).toHaveAccessibleDescription("Private")
  await choosing.getByRole("checkbox", { name: ENGINEERING, exact: true }).check()
  await choosing.getByRole("combobox", { name: "How far back", exact: true }).selectOption({ label: "Everything" })
  await choosing.getByRole("button", { name: "Start reading", exact: true }).click()

  // No event tells the section that a stream was read: the core is asked until each was read through, and the section,
  // which asks again by itself, is given the time to have done so since.
  const readThrough = async (): Promise<boolean> => {
    const { streams } = await listedAccount(client, accountId)
    return streams.length > 0 && streams.every(({ lastOkAt }) => lastOkAt !== null)
  }
  await expect.poll(readThrough, { timeout: CORE_READY_MS }).toBe(true)
  const read = await listedAccount(client, accountId)
  const team = read.check?.answer?.containers.find(({ name }) => name === ENGINEERING)
  if (team === undefined) throw new Error(`the last check offered no team named ${ENGINEERING}`)
  await expect(account.getByRole("status")).toHaveText("Connected", { timeout: ASKED_AGAIN_MS })
  await expect(account.getByRole("rowheader")).toHaveText(
    read.streams.map(({ stream }) => shownAs(stream, team)),
    { timeout: ASKED_AGAIN_MS }
  )
  await expect(account.getByText("Not read through yet")).toHaveCount(0, { timeout: ASKED_AGAIN_MS })
  // Chunks are cut from what was read after the read, so the line is held to what the core lists as it is looked at.
  const holdings = account.getByText(/^[\d,]+ events? · [\d,]+ chunks?$/)
  await expect(async () => {
    const { events, chunks } = await listedAccount(client, accountId)
    // The workspace holds more than one of each, so what the section says of them is in the plural.
    expect(Math.min(events, chunks)).toBeGreaterThan(1)
    expect(await holdings.textContent()).toBe(`${events.toLocaleString("en-US")} events · ${chunks.toLocaleString("en-US")} chunks`)
  }).toPass({ timeout: ASKED_AGAIN_MS })

  // The key was sealed in the vault under the account's name, with the stand-in for the Keychain's key, and every request
  // the stand-in answered carried it.
  const vault = JSON.parse(fs.readFileSync(path.join(home, "vault.json"), "utf8")) as Record<string, string>
  const keyName = `source.${accountId}.apiKey`
  expect(Object.keys(vault)).toEqual([keyName])
  expect(openedWithStandInKey(Buffer.from(vault[keyName].slice("enc:".length), "base64"))).toBe(LINEAR_KEY)
  expect(linear.requests().length).toBeGreaterThan(0)
  expect(linear.requests().filter(({ authorization }) => authorization !== LINEAR_KEY)).toEqual([])

  // With a vector for every chunk, a question about one issue is answered from it, with the line the provider wrote.
  await expect(async () => {
    const { chunks } = await listedAccount(client, accountId)
    expect((await client.call("health", {})).vectors).toEqual({ embedded: chunks, waiting: 0 })
  }).toPass({ timeout: CORE_READY_MS })
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answer = answers(panel).first()
  await expect(panel.getByRole("textbox", { name: "Question" })).toBeVisible()
  await ask(panel, CARD_FORM)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answer.getByText(CARD_FORM_LINE)).toBeVisible()
  await expect(answer.getByRole("list", { name: "Sources" }).getByRole("listitem")).toContainText([ISSUE_TITLE])

  // Paused, the account is read no more, and the core refuses to read it now whoever asks.
  await account.getByRole("button", { name: "Pause", exact: true }).click()
  await expect(account.getByRole("status")).toHaveText("Paused")
  await expect(account.getByRole("button", { name: "Resume", exact: true })).toBeVisible()
  await expect(account.getByRole("button", { name: "Read again", exact: true })).toHaveCount(0)
  await expect(client.call("sources.syncNow", { accountId })).rejects.toMatchObject({ code: "conflict" })

  // Removing asks first, in the row, and the account is still there while the question stands.
  await account.getByRole("button", { name: "Remove…", exact: true }).click()
  await expect(account.getByText(/^Remove Linear\? What Kuroko read from it leaves search at once/)).toBeVisible()
  await expect(account.getByRole("button", { name: "Keep it", exact: true })).toBeVisible()
  const remove = account.getByRole("button", { name: "Remove Linear", exact: true })
  await expect(remove).toBeVisible()
  expect((await client.call("sources.list", {})).accounts.map((listed) => listed.accountId)).toEqual([accountId])
  await remove.click()
  await expect(account).toHaveCount(0)
  await expect(settings.getByText(NO_SOURCE, { exact: true })).toBeVisible()

  // Nothing of it is left, as the core, the vault and the logs tell. The database's own bytes are not searched: SQLite can keep
  // a copy of a deleted row in a page it rebuilt until the file is written anew, which no removal does yet.
  expect(await client.call("sources.list", {})).toEqual({ accounts: [] })
  expect((await client.call("search.query", { query: "card form" })).hits).toEqual([])
  await expect
    .poll(
      async () => {
        const { jobs, vectors } = await client.call("health", {})
        return { pending: jobs.pending, running: jobs.running, ...vectors }
      },
      { timeout: CORE_READY_MS }
    )
    .toEqual({ pending: 0, running: 0, embedded: 0, waiting: 0 })
  // The answer is still given, under its question, without its line or the title of the issue it was written from.
  await expect(standing(panel, 0)).toHaveText(LINES_GONE)
  await expect(answer).not.toContainText(CARD_FORM_LINE)
  await expect(answer).not.toContainText(ISSUE_TITLE)
  await expect(answer).toContainText(CARD_FORM)
  await expect.poll(() => vaultNames(home).filter((name) => name.startsWith(`source.${accountId}.`))).toEqual([])
  client.close()

  // The key was sealed in the vault and is removed from it: no file of the data folder has it, the logs least of all. Of
  // the workspace only its own words are looked for: "card form retry" would have "retry" looked for, which a log says of its own.
  await quitApp(app)
  expect(filesHolding(home, LINEAR_KEY)).toEqual([])
  expect(loggedOf(home, ["wren-lattice", "Lindqvist", "Bram Osei"])).toEqual([])
})

test("a Slack account added in Settings is checked against a stand-in, with the form's words for the FileVault state macOS gives, offers its conversations with the private one marked, and leaves nothing of itself once removed", async ({
  home,
  launchApp,
  slack
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")

  // Where the account's requests go is no window's to say: a client of the test's own names the stand-in before anything is added.
  const client = await connectWhenServed(homePaths(home).socket)
  await client.call("settings.set", { changes: { "sources.endpoints": { slack: slack.url } } })
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Sources")
  await expect(settings.getByText(NO_SOURCE, { exact: true })).toBeVisible()

  // The token is pasted as a user's is, once Slack is chosen in the form. macOS is asked of FileVault just before Add is pressed,
  // as the shell asks it just after: what the form says follows what macOS said, on whichever Mac the test runs.
  const adding = settings.getByRole("form", { name: "Add a source" })
  await adding.getByRole("combobox", { name: "Source", exact: true }).selectOption({ label: "Slack" })
  const tokenField = adding.getByLabel("User OAuth Token", { exact: true })
  await tokenField.fill(SLACK_TOKEN)
  const fileVault = fileVaultNow()
  await adding.getByRole("button", { name: "Add", exact: true }).click()
  await expect(tokenField).toHaveValue("")
  const { accounts } = await client.call("sources.list", {})
  expect(accounts).toHaveLength(1)
  const [{ accountId }] = accounts
  expect(vaultNames(home).filter((name) => name.startsWith(`source.${accountId}.`))).toEqual([`source.${accountId}.userToken`])

  // The field is emptied in the update that sets the form's words, so they are final by now. The shell writes its two lines
  // in one turn, the connection before the warning: the warning is waited for, and looked for again once the app has quit.
  const alerts = adding.getByRole("alert")
  if (fileVault === "on") await expect(alerts).toHaveCount(0)
  else await expect(alerts).toHaveText([FILE_VAULT_NOTICE[fileVault]])
  const warned = fileVault === "on" ? [] : [JSON.stringify({ source: "slack", state: fileVault })]
  await expect.poll(() => shellLogged(home, "[sources] account connected")).toEqual([JSON.stringify({ accountId, source: "slack" })])
  await expect.poll(() => shellLogged(home, "[sources] file vault not on")).toEqual(warned)

  // The check the form asks for by itself names whom the token acts as and offers what the account may choose, in one answer:
  // each conversation by its name, the private one marked so. Nothing is chosen: the workspace's messages are soon past 90 days.
  const account = settings.getByRole("region", { name: "Slack", exact: true })
  const actsAs = async (): Promise<string | undefined> => (await listedAccount(client, accountId)).identity?.name
  await expect.poll(actsAs, { timeout: ASKED_AGAIN_MS }).toBe(SLACK_SELF)
  await expect(account.getByText(`Acts as ${SLACK_SELF}`, { exact: true })).toBeVisible({ timeout: ASKED_AGAIN_MS })
  const offered = (await listedAccount(client, accountId)).check?.answer?.containers ?? []
  expect(offered.filter(({ visibility }) => visibility === "private").map(({ name }) => name)).toContain(PRIVATE_CHANNEL)
  const choosing = account.getByRole("form", { name: "What Slack reads" })
  await expect(choosing.getByRole("checkbox")).toHaveCount(offered.length)
  for (const { name, visibility } of offered) {
    await expect(choosing.getByRole("checkbox", { name, exact: true })).toHaveAccessibleDescription(
      visibility === "private" ? "Private" : ""
    )
  }

  // Removing asks first, in the row. Once it is gone, the core lists nothing and the vault holds nothing of it.
  await account.getByRole("button", { name: "Remove…", exact: true }).click()
  await account.getByRole("button", { name: "Remove Slack", exact: true }).click()
  await expect(account).toHaveCount(0)
  await expect(settings.getByText(NO_SOURCE, { exact: true })).toBeVisible()
  expect(await client.call("sources.list", {})).toEqual({ accounts: [] })
  // The listing drops the account once it is marked. Its row, which holds the check's answer, goes only as the removal ends.
  await expect.poll(async () => (await client.call("diagnostics.report", {})).accounts, { timeout: CORE_READY_MS }).toEqual([])
  await expect.poll(() => vaultNames(home).filter((name) => name.startsWith(`source.${accountId}.`))).toEqual([])
  client.close()

  // Searched once the app has quit, so that what it writes as it quits is searched too: no file holds the token, the shell warned
  // of FileVault only as it did when the account was made, and no log names the workspace's private channel or its person.
  await quitApp(app)
  expect(filesHolding(home, SLACK_TOKEN)).toEqual([])
  expect(shellLogged(home, "[sources] file vault not on")).toEqual(warned)
  expect(loggedOf(home, [PRIVATE_CHANNEL, SLACK_SELF, "Maya Okafor"])).toEqual([])

  // Read once the app has quit, so that every request its core sent is among them, also one queued when the account was made:
  // each carried the token, and none read what is said in a conversation.
  const requested = slack.requests()
  expect(requested.length).toBeGreaterThan(0)
  expect(requested.filter(({ authorization }) => authorization !== `Bearer ${SLACK_TOKEN}`)).toEqual([])
  expect(requested.filter(({ path }) => READS_A_CONVERSATION.test(path))).toEqual([])
})

test("removing one of two accounts leaves the other's open form as it was, and the kept meetings' row has no control", async ({
  home,
  launchApp,
  linear
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  // A client of the test's own has the stand-in answer the accounts' checks, and keeps a meeting, which is read as a source too.
  const client = await connectWhenServed(homePaths(home).socket)
  await client.call("settings.set", { changes: { "sources.endpoints": { linear: linear.url } } })
  await client.call("session.start", { source: "transcript", keep: true, title: KEPT_MEETING.title })
  await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: KEPT_MEETING.line, startMs: 0, endMs: 4_000 })
  await client.call("session.finish", {})
  const keptMeetings = async (): Promise<string | undefined> =>
    (await client.call("sources.list", {})).accounts.find(({ source }) => source === "meeting")?.label
  await expect.poll(keptMeetings, { timeout: CORE_READY_MS }).toBeDefined()
  const meetings = await keptMeetings()
  if (meetings === undefined) throw new Error("the core lists no account of the meetings it keeps")

  // The core reads the kept meetings itself, and runs no account for them: their row has nothing to press.
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Sources")
  const kept = settings.getByRole("region", { name: meetings, exact: true })
  await expect(kept).toBeVisible({ timeout: ASKED_AGAIN_MS })
  await expect(kept.getByRole("button")).toHaveCount(0)

  // Two accounts added through the form, each checked by the form's own request.
  const adding = settings.getByRole("form", { name: "Add a source" })
  for (const { label, key } of TWO_ACCOUNTS) {
    await adding.getByRole("textbox", { name: "Name", exact: true }).fill(label)
    await adding.getByLabel("personal API key", { exact: true }).fill(key)
    await adding.getByRole("button", { name: "Add", exact: true }).click()
    const added = settings.getByRole("region", { name: label, exact: true })
    await expect(added.getByText(`Acts as ${VIEWER}`, { exact: true })).toBeVisible({ timeout: ASKED_AGAIN_MS })
  }
  // The rows follow the core's order, the order the accounts were made in: the first one's row is above the second's.
  const labels = async (): Promise<string[]> => (await client.call("sources.list", {})).accounts.map(({ label }) => label)
  expect(await labels()).toEqual([meetings, ...TWO_ACCOUNTS.map(({ label }) => label)])
  const [first, second] = TWO_ACCOUNTS.map(({ label }) => settings.getByRole("region", { name: label, exact: true }))

  // The second's form for a new credential is open with something typed in it when the first is removed.
  await second.getByRole("button", { name: "Replace the credential…", exact: true }).click()
  const replacing = second.getByRole("form", { name: "Replace the credential of Linear two" })
  const typed = replacing.getByLabel("personal API key", { exact: true })
  await typed.fill(TYPED)
  await first.getByRole("button", { name: "Remove…", exact: true }).click()
  await first.getByRole("button", { name: "Remove Linear one", exact: true }).click()

  // Each row is its account's: the second's is the one it was, with its form open and what was typed still in it.
  await expect(first).toHaveCount(0)
  expect(await labels()).toEqual([meetings, "Linear two"])
  await expect(replacing).toBeVisible()
  await expect(typed).toHaveValue(TYPED)
  client.close()
})

test("on its next start the app removes an account that was never set up and drops a credential whose account is gone", async ({
  home,
  launchApp
}) => {
  // Both are staged before the app starts. A running shell drops an entry whose account is gone at every look, a removal's own among
  // them, and removes an account never set up only in a connection's first look: neither could be staged through a running app.
  const made = JSON.parse(
    execFileSync("pnpm", ["--silent", "kuroko", "sources", "connect", "linear", "--label", NEVER_SET_UP, "--home", home, "--json"], {
      cwd: REPOSITORY,
      encoding: "utf8",
      env: withoutKeysOrFolder(process.env)
    })
  ) as { accountId: string; notSet: string[] }
  // With no credential to hand over and no core serving the folder, the command made the account on a core of its own.
  expect(made).toEqual({ accountId: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/), notSet: ["KUROKO_SOURCE_LINEAR_API_KEY"] })
  const orphaned = { [`source.${GONE_ACCOUNT}.apiKey`]: `enc:${sealedWithStandInKey("made-up-orphaned-credential").toString("base64")}` }
  fs.writeFileSync(path.join(home, "vault.json"), JSON.stringify(orphaned), { mode: 0o600 })

  const app = await launchApp()
  const toolbar = await app.firstWindow()
  const client = await connectWhenServed(homePaths(home).socket)
  await expect.poll(async () => (await client.call("sources.list", {})).accounts, { timeout: CORE_READY_MS }).toEqual([])
  // The shell says which account it removed for want of a credential, by its id alone.
  const removed = `[sources] account without a credential removed ${JSON.stringify({ accountId: made.accountId })}`
  const shellLog = path.join(homePaths(home).logsDir, "shell.log")
  await expect.poll(() => fs.readFileSync(shellLog, "utf8").includes(removed), { timeout: CORE_READY_MS }).toBe(true)
  await expect
    .poll(() => vaultNames(home).filter((name) => name.startsWith(`source.${GONE_ACCOUNT}.`)), { timeout: CORE_READY_MS })
    .toEqual([])
  client.close()

  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Sources")
  await expect(settings.getByText(NO_SOURCE, { exact: true })).toBeVisible()
  await expect(settings.getByRole("region", { name: NEVER_SET_UP, exact: true })).toHaveCount(0)
})
