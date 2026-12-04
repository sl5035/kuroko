import { _electron as electron, expect, test } from "@playwright/test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const APP_FOLDER = path.resolve(__dirname, "..")

test("the app starts in its own data folder, shows the toolbar and quits", async () => {
  // A short path, resolved: the folder later holds a Unix socket, whose path length is limited.
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "kk-e2e-"))
  const app = await electron.launch({ args: [APP_FOLDER], env: { ...process.env, KUROKO_HOME: home } })
  try {
    const toolbar = await app.firstWindow()
    await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
    await expect(toolbar.getByRole("button", { name: "Ask" })).toBeVisible()
    await toolbar.screenshot({ path: test.info().outputPath("toolbar.png") })

    const mode = (file: string): number => fs.statSync(path.join(home, file)).mode & 0o777
    expect(mode("logs/shell.log")).toBe(0o600)
    expect(mode("shell/chromium")).toBe(0o700)
    expect(await app.evaluate(({ app: electronApp }) => electronApp.isPackaged)).toBe(false)
  } finally {
    await app.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
