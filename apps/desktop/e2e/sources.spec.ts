import { expect, type Locator, type Page } from "@playwright/test"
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
  showSection,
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
