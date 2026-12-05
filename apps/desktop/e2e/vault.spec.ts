import { expect, type Page } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import { homePaths, type CoreConnection } from "@kuroko/core/client"
import {
  connectWhenServed,
  CORE_READY_MS,
  coreProcessId,
  filesHolding,
  openedWithStandInKey,
  quitApp,
  SAMPLE_WORKSPACE,
  test
} from "./support"

/** Nobody's key: no provider is ever sent it. It has no shape a logger cuts short, as `sk-` is, so a log that held it is found. */
const MADE_UP_KEY = "made-up-key-for-the-vault-0123456789"

/** The names the core says it holds a key under, asked by a client of the test's own. */
async function heldBy(client: CoreConnection): Promise<string[]> {
  const { secrets } = await client.call("secrets.status", {})
  return secrets.filter(({ set }) => set).map(({ name }) => name)
}

/** The same, asked as a window asks: through the bridge, which is all a window learns of a key. */
async function heldAsAWindowSees(window: Page): Promise<string[]> {
  const reply = await window.evaluate<{ ok: boolean; result: { secrets: Array<{ name: string; set: boolean }> } }>(
    `window.api.core.call("secrets.status", {})`
  )
  expect(reply.ok).toBe(true)
  return reply.result.secrets.filter(({ set }) => set).map(({ name }) => name)
}

test("a key a window hands the shell is sealed in the vault, handed to the core and to the core started in its place, and removed from both", async ({
  home,
  launchApp
}) => {
  const paths = homePaths(home)
  const vaultFile = path.join(home, "vault.json")
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect(toolbar.getByRole("button", { name: "Settings" })).toBeVisible()
  const first = await connectWhenServed(paths.socket)
  // The shell hands a change over at once only to a core it has reached itself.
  await expect.poll(() => toolbar.evaluate(`window.api.invoke("core:state")`), { timeout: CORE_READY_MS }).toMatchObject({ state: "ready" })
  expect(await heldBy(first)).toEqual([])
  expect(fs.existsSync(vaultFile)).toBe(false)

  // The window is answered that the key is saved, and with nothing of the key.
  const save = `window.api.invoke("vault:set", { name: "openai.apiKey", value: ${JSON.stringify(MADE_UP_KEY)} })`
  expect(await toolbar.evaluate(save)).toEqual({ ok: true })
  // The core was sent the key before the window was answered, so the window's next question finds it there.
  expect(await heldAsAWindowSees(toolbar)).toEqual(["openai.apiKey"])
  expect(await heldBy(first)).toEqual(["openai.apiKey"])

  // The file is the user's alone and holds the key sealed, by Chromium's stand-in for the Keychain's key and no other.
  const sealed = JSON.parse(fs.readFileSync(vaultFile, "utf8")) as Record<string, string>
  expect(Object.keys(sealed)).toEqual(["openai.apiKey"])
  expect(fs.readFileSync(vaultFile, "utf8")).not.toContain(MADE_UP_KEY)
  expect(fs.statSync(vaultFile).mode & 0o777).toBe(0o600)
  expect(sealed["openai.apiKey"]).toMatch(/^enc:/)
  expect(openedWithStandInKey(Buffer.from(sealed["openai.apiKey"].slice("enc:".length), "base64"))).toBe(MADE_UP_KEY)

  // A core holds a key in memory alone, so the one started in a killed core's place has it from the shell again.
  const firstPid = await coreProcessId(app)
  first.close()
  process.kill(firstPid, "SIGKILL")
  const second = await connectWhenServed(paths.socket)
  expect(second.hello.pid).toBe(await coreProcessId(app, firstPid))
  await expect.poll(() => heldBy(second), { timeout: CORE_READY_MS }).toEqual(["openai.apiKey"])

  const remove = `window.api.invoke("vault:remove", { name: "openai.apiKey" })`
  expect(await toolbar.evaluate(remove)).toEqual({ ok: true })
  expect(await heldAsAWindowSees(toolbar)).toEqual([])
  expect(await heldBy(second)).toEqual([])
  expect(JSON.parse(fs.readFileSync(vaultFile, "utf8"))).toEqual({})
  second.close()

  // Sealed in the vault was the one place the key was written to: no log, no setting and no file of the core's has it.
  await quitApp(app)
  expect(filesHolding(home, MADE_UP_KEY)).toEqual([])
})

test("the settings window saves a key that is typed into it, says that it is saved, and removes it", async ({ home, launchApp }) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await settings.getByRole("button", { name: "Keys", exact: true }).click()
  await expect(settings.getByRole("heading", { name: "Keys", exact: true })).toBeVisible()
  const client = await connectWhenServed(homePaths(home).socket)

  const deepgram = settings.getByRole("form", { name: "Deepgram" })
  const field = deepgram.getByLabel("Deepgram key")
  await expect(deepgram.getByRole("status")).toHaveText("Not set")
  await expect(deepgram.getByRole("button", { name: "Save" })).toBeDisabled()
  await expect(deepgram.getByRole("button", { name: "Remove" })).toHaveCount(0)

  // A paste often brings blanks around the key, which are no part of it.
  await field.fill(`  ${MADE_UP_KEY} `)
  await deepgram.getByRole("button", { name: "Save" }).click()
  await expect(deepgram.getByRole("status")).toHaveText("Saved")
  await settings.screenshot({ path: test.info().outputPath("keys.png") })
  expect(await heldBy(client)).toEqual(["deepgram.apiKey"])
  // What the shell sealed, and so what the core was handed, is the key alone, without the blanks typed around it.
  const sealed = JSON.parse(fs.readFileSync(path.join(home, "vault.json"), "utf8")) as Record<string, string>
  expect(openedWithStandInKey(Buffer.from(sealed["deepgram.apiKey"].slice("enc:".length), "base64"))).toBe(MADE_UP_KEY)
  // The key went one way: the field is empty again, and nothing the page holds has it.
  await expect(field).toHaveValue("")
  expect(await settings.content()).not.toContain(MADE_UP_KEY)
  await expect(settings.getByRole("form", { name: "OpenAI" }).getByRole("status")).toHaveText("Not set")

  await deepgram.getByRole("button", { name: "Remove" }).click()
  await expect(deepgram.getByRole("status")).toHaveText("Not set")
  expect(await heldBy(client)).toEqual([])
  client.close()

  // Typed into the window, sealed and removed, the key is in no file the app leaves: no log has it, and no file of Chromium's.
  await quitApp(app)
  expect(filesHolding(home, MADE_UP_KEY)).toEqual([])
})

test("the core of a run from the source tree serves the development methods, which is how a test gives it something to answer from", async ({
  home,
  launchApp
}) => {
  await launchApp()
  const client = await connectWhenServed(homePaths(home).socket)

  const loaded = await client.call("dev.seed", { path: SAMPLE_WORKSPACE })

  expect(loaded.chunks).toBeGreaterThan(0)
  expect((await client.call("sources.list", {})).accounts).toHaveLength(1)
  client.close()
})
