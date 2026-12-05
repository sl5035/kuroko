import { expect } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import { quitApp, test } from "./support"

test("the app starts in its own data folder, shows the toolbar and quits", async ({ home, launchApp }) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  await expect(toolbar.getByRole("button", { name: "Ask" })).toBeVisible()
  await toolbar.screenshot({ path: test.info().outputPath("toolbar.png") })

  const mode = (file: string): number => fs.statSync(path.join(home, file)).mode & 0o777
  expect(mode("logs/shell.log")).toBe(0o600)
  expect(mode("shell/chromium")).toBe(0o700)
  expect(await app.evaluate(({ app: electronApp }) => electronApp.isPackaged)).toBe(false)

  await quitApp(app)
})
