import React from "react"
import ReactDOM from "react-dom/client"
import "@fontsource-variable/inter/opsz.css"
import "./index.css"
import type { WindowKind } from "@shared/types"
import { MainWindow } from "./windows/MainWindow"
import { PanelWindow } from "./windows/PanelWindow"
import { SettingsWindow } from "./windows/SettingsWindow"
import { SetupWindow } from "./windows/SetupWindow"

const WINDOWS: Record<WindowKind, React.FC> = {
  main: MainWindow,
  chat: PanelWindow,
  settings: SettingsWindow,
  setup: SetupWindow
}

function currentKind(): WindowKind {
  const kind = window.location.hash.replace(/^#\/?/, "") as WindowKind
  return kind in WINDOWS ? kind : "main"
}

const kind = currentKind()
document.body.dataset.window = kind
const Root = WINDOWS[kind]

const mountPoint = document.getElementById("root")
if (!mountPoint) throw new Error("index.html has no #root element to draw the interface in")

ReactDOM.createRoot(mountPoint).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>
)
