import { app, Menu, nativeImage, Tray, type MenuItemConstructorOptions } from "electron"
import path from "node:path"
import { t } from "../shared/i18n"
import type { CoreState } from "../shared/types"
import type { Supervisor } from "./supervisor/supervisor"
import type { WindowManager } from "./windows/WindowManager"

let tray: Tray | null = null

interface TrayActions {
  openLogs: () => void
  /** The folder with every finished session as a text file. */
  openTranscripts: () => void
  /** The panel with the "use your own API key" form. */
  ownKey: () => void
}

export function createTray(windows: WindowManager, core: Pick<Supervisor, "state" | "onChange">, actions: TrayActions): Tray {
  const iconPath = app.isPackaged ? path.join(process.resourcesPath, "tray.png") : path.join(app.getAppPath(), "resources", "tray.png")
  let icon = nativeImage.createFromPath(iconPath)
  if (icon.isEmpty()) icon = nativeImage.createEmpty()
  icon = icon.resize({ width: 18, height: 18 })

  tray = new Tray(icon)
  tray.setToolTip(t("Kuroko"))
  // A menu is fixed once it is set, so it is set again whenever what it says of the core changes.
  const setMenu = (): void => tray?.setContextMenu(Menu.buildFromTemplate(menuItems(windows, actions, core.state)))
  setMenu()
  core.onChange(setMenu)
  tray.on("double-click", () => windows.showMain())
  return tray
}

function menuItems(windows: WindowManager, actions: TrayActions, coreState: CoreState): MenuItemConstructorOptions[] {
  return [
    { label: t("Show toolbar"), click: () => windows.showMain() },
    { label: t("Show / hide all windows"), click: () => windows.toggleAll() },
    { label: t("Live transcript"), click: () => windows.showPanel("transcript") },
    { label: t("Open saved transcripts"), click: () => actions.openTranscripts() },
    { type: "separator" },
    { label: t("Settings…"), click: () => windows.showSettings() },
    { label: t("Use your own API key…"), click: () => actions.ownKey() },
    { label: t("Open the log folder"), click: () => actions.openLogs() },
    { type: "separator" },
    { label: coreStateText(coreState), enabled: false },
    ...(coreState === "failed" ? [{ label: t("Open the logs to see why"), click: () => actions.openLogs() }] : []),
    { type: "separator" },
    { label: t("Quit Kuroko"), click: () => app.quit() }
  ]
}

/** The core's state as the menu puts it. */
function coreStateText(state: CoreState): string {
  switch (state) {
    case "starting":
      return t("Core: starting…")
    case "ready":
      return t("Core: running")
    case "restarting":
      return t("Core: stopped, starting again…")
    case "failed":
      return t("Core: stopped after failing repeatedly")
    case "stopped":
      return t("Core: stopped")
  }
}
