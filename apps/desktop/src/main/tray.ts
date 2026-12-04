import { app, Menu, nativeImage, Tray } from "electron"
import path from "node:path"
import { t } from "../shared/i18n"
import type { WindowManager } from "./windows/WindowManager"

let tray: Tray | null = null

interface TrayActions {
  openLogs: () => void
  /** The folder with every finished session as a text file. */
  openTranscripts: () => void
  /** The panel with the "use your own API key" form. */
  ownKey: () => void
}

export function createTray(windows: WindowManager, actions: TrayActions): Tray {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, "tray.png")
    : path.join(app.getAppPath(), "resources", "tray.png")
  let icon = nativeImage.createFromPath(iconPath)
  if (icon.isEmpty()) icon = nativeImage.createEmpty()
  icon = icon.resize({ width: 18, height: 18 })

  tray = new Tray(icon)
  tray.setToolTip(t("Kuroko"))
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: t("Show toolbar"), click: () => windows.showMain() },
      { label: t("Show / hide all windows"), click: () => windows.toggleAll() },
      { label: t("Live transcript"), click: () => windows.showPanel("transcript") },
      { label: t("Open saved transcripts"), click: () => actions.openTranscripts() },
      { type: "separator" },
      { label: t("Use your own API key…"), click: () => actions.ownKey() },
      { label: t("Open the log folder"), click: () => actions.openLogs() },
      { type: "separator" },
      { label: t("Quit Kuroko"), click: () => app.quit() }
    ])
  )
  tray.on("double-click", () => windows.showMain())
  return tray
}
