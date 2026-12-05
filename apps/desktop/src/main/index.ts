import { app, BrowserWindow, dialog, safeStorage, session as electronSession, shell, webContents } from "electron"
import fs from "node:fs"
import path from "node:path"
import { openOwnKeyForm, registerIpc } from "./bridge"
import { listenForDevelopmentCapture } from "./capture/development"
import { CaptureManager } from "./capture/manager"
import { captureChannel, captureWindow } from "./capture/window"
import { developmentSwitches, dropLibrarySettings, dropRuntimeSettings, type DevelopmentSwitches } from "./environment"
import { dataPaths, openDataFolder, type DataPaths } from "./paths"
import { installPermissionHandlers } from "./permissions"
import { Logger } from "./services/logger"
import { captureScreen } from "./services/capture"
import { ChatService, describeTiming, type AnswerTiming } from "./services/chat"
import { Llm } from "./services/llm"
import { RecordingSession } from "./services/session"
import { SettingsStore } from "./services/settings"
import { saveTranscriptFile } from "./services/transcriptFiles"
import { autoAnswerAllowed } from "../shared/types"
import { t } from "../shared/i18n"
import { OwnKeyService } from "./services/ownKey"
import { keychainBox } from "./services/secretBox"
import { ShortcutManager } from "./shortcuts"
import { finishBeforeQuit } from "./quit"
import { coreSupervisor } from "./supervisor"
import { setTimer } from "./timer"
import { createTray } from "./tray"
import { appPage, capturePage } from "./windows/page"
import { PlacementStore } from "./windows/placement"
import { WindowManager } from "./windows/WindowManager"

start()

function start(): void {
  if (app.isPackaged) {
    // Node has acted on its variables and Chromium is about to act on its switches, so the app starts again
    // with neither. Nothing else has run: no debugger listens yet and the data folder is not open.
    if (dropRuntimeSettings(process.env, process.argv)) {
      app.relaunch({ execPath: process.execPath, args: [] })
      app.exit(0)
      return
    }
    dropLibrarySettings(process.env)
  }
  // An installed app takes one thing from its environment: where its data folder is.
  const paths = dataPaths({ appData: app.getPath("appData"), packaged: app.isPackaged, env: process.env })
  // The data folder comes first: Electron keeps the single-instance lock inside it.
  if (!dataFolderOpened(paths)) {
    app.exit(1)
  } else if (!app.requestSingleInstanceLock()) {
    app.quit()
  } else {
    bootstrap(paths, developmentSwitches(app.isPackaged, process.env))
  }
}

/** Opens the data folder, or tells the user why Kuroko can't start: no window, tray or log exists yet to say so. */
function dataFolderOpened(paths: DataPaths): boolean {
  try {
    openDataFolder(app, paths)
  } catch (err) {
    dialog.showErrorBox(
      t("Kuroko can't start"),
      t("Its data folder, {folder}, can't be created ({code}). Check that you can write there, then start Kuroko again.", {
        folder: paths.home,
        code: (err as NodeJS.ErrnoException).code ?? "unknown"
      })
    )
    return false
  }
  return true
}

function bootstrap(paths: DataPaths, switches: DevelopmentSwitches): void {
  app.commandLine.appendSwitch("disable-background-timer-throttling")
  process.on("uncaughtException", (err) => console.error("[main] uncaught:", err))
  process.on("unhandledRejection", (reason) => console.error("[main] unhandled rejection:", reason))

  const logger = new Logger(paths.log, switches.logLevel)
  captureConsole(logger)
  logger.info("app", "starting", { version: app.getVersion(), electron: process.versions.electron, packaged: app.isPackaged })

  const settings = new SettingsStore(paths.settings)
  const box = keychainBox(safeStorage)
  const llm = new Llm(settings, box)
  // Each finished session is a .txt under transcripts/ in the data folder.
  let lastTranscript: string | null = null
  const openTranscripts = () => {
    fs.mkdirSync(paths.transcripts, { recursive: true, mode: 0o700 })
    void shell.openPath(paths.transcripts)
  }
  // After Stop: the file manager opens with the new .txt selected.
  const transcripts = {
    reveal: () => (lastTranscript && fs.existsSync(lastTranscript) ? shell.showItemInFolder(lastTranscript) : openTranscripts())
  }
  // The log folder in the file manager, with the shell's own log selected.
  const openLogs = (): void => shell.showItemInFolder(logger.file)
  const session = new RecordingSession({
    settings,
    onFinished: (meeting) => {
      lastTranscript = saveTranscriptFile(paths.transcripts, meeting, logger) ?? lastTranscript
    }
  })
  const pages = {
    app: appPage(path.join(__dirname, "../renderer/index.html"), switches.rendererUrl),
    capture: capturePage(path.join(__dirname, "../renderer/capture.html"), switches.rendererUrl)
  }
  const preload = path.join(__dirname, "../preload/index.js")
  const windows = new WindowManager(preload, new PlacementStore(paths.windowPosition), pages.app, pages.capture)
  const capture = new CaptureManager({
    makeWindow: () => captureWindow(windows.createCapture()),
    makeChannel: captureChannel,
    setTimer,
    // Nothing takes the audio yet: no meeting starts a capture, and the one a development run starts is only counted.
    sink: () => {},
    logger
  })
  const chat = new ChatService({
    settings,
    llm,
    session,
    capture: captureScreen,
    hideForCapture: () => windows.hideForCapture(),
    canAutoAnswer: () => autoAnswerAllowed(settings.get())
  })
  const shortcuts = new ShortcutManager({ settings, windows, session, chat })
  const ownKey = new OwnKeyService({ settings, box })
  const core = coreSupervisor({
    home: paths.home,
    mainFolder: __dirname,
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    env: process.env,
    kill: (pid, signal) => void process.kill(pid, signal),
    logger
  })

  let lastShortcuts = JSON.stringify(settings.get().shortcuts)
  const applySettings = () => {
    const s = settings.get()
    windows.setStealth(s.stealth)
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: s.autoLaunch })
    const serialized = JSON.stringify(s.shortcuts)
    if (serialized !== lastShortcuts) {
      lastShortcuts = serialized
      shortcuts.register()
    }
  }

  const onReady = (): void => {
    app.dock?.hide()
    core.start()
    installPermissionHandlers({
      session: electronSession.defaultSession,
      windows,
      contentsOf: (frame) => webContents.fromFrame(frame),
      pages,
      refused: ({ permission, window }) => logger.warn("permissions", "request refused", { permission, window })
    })
    registerIpc({ settings, windows, session, chat, logger, ownKey, transcripts, logs: { reveal: openLogs }, core, capture, setTimer })
    listenForDevelopmentCapture(app, {
      start: () => capture.start({ source: settings.get().audioSource, deviceId: settings.get().audioDeviceId }),
      stop: () => capture.stop()
    })
    instrument({ logger, settings, session, chat, windows })
    applySettings()
    settings.onChange(applySettings)
    windows.createMain()
    createTray(windows, core, { openLogs, openTranscripts, ownKey: () => openOwnKeyForm(windows) })
    shortcuts.register()

    // For testing by hand: the user stops it from the toolbar.
    if (switches.listenAtStart) {
      setTimeout(() => {
        windows.showPanel("transcript")
        session.start().then(
          () => logger.info("app", "autostart: recording"),
          (err) => logger.warn("app", "autostart failed", err)
        )
      }, 2500)
    }
  }
  void app
    .whenReady()
    .then(onReady)
    .catch((err: unknown) => logger.error("app", "start-up failed", err))

  app.on("second-instance", () => windows.showMain())
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) windows.createMain()
    else windows.showMain()
  })
  // With no listener Electron quits once every window is closed; the app stays in the tray instead.
  app.on("window-all-closed", () => {})
  // A quit closes every window. The capture's is let go of first, or its going would be taken for a window that died.
  app.on("before-quit", () => capture.stop())
  app.on("will-quit", () => {
    logger.info("app", "quitting")
    shortcuts.unregister()
  })
  finishBeforeQuit(app, session, core)
}

/** Everything already written with console.* lands in the log file too. */
function captureConsole(logger: Logger): void {
  const scopeOf = (args: unknown[]): { scope: string; message: string } => {
    const first = typeof args[0] === "string" ? args[0] : ""
    const match = first.match(/^\[([a-z-]+)\]\s*(.*)$/i)
    const rest = args.slice(1).map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === "string" ? a : safeJson(a)))
    if (match) return { scope: match[1], message: [match[2], ...rest].filter(Boolean).join(" ") }
    return { scope: "main", message: [first || safeJson(args[0]), ...rest].filter(Boolean).join(" ") }
  }
  for (const level of ["log", "info", "warn", "error"] as const) {
    const original = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      const { scope, message } = scopeOf(args)
      logger[level === "log" ? "info" : level](scope, message)
      original(...args)
    }
  }
}

interface InstrumentDeps {
  logger: Logger
  settings: SettingsStore
  session: RecordingSession
  chat: ChatService
  windows: WindowManager
}

/** Log the lifecycle events that matter when diagnosing a session afterwards. */
function instrument({ logger, settings, session, chat, windows }: InstrumentDeps): void {
  let lastStatus = ""
  session.on("state", (state) => {
    if (state.status === lastStatus) return
    lastStatus = state.status
    logger.info("session", `status ${state.status}`, {
      connected: state.connected,
      source: state.audioSource,
      device: state.audioDeviceId || "default",
      notice: state.notice
    })
  })
  session.on("utterance", (u) => logger.info("session", "utterance", { speaker: u.speaker, chars: u.text.length }))
  chat.on("message", (m) => logger.info("chat", `${m.role}/${m.kind}`, { chars: m.text.length }))
  chat.on("busy", (busy) => logger.debug("chat", `busy ${busy}`))
  chat.on("timing", (timing: AnswerTiming) => logger.info("timing", describeTiming(timing)))
  settings.onChange((s) =>
    logger.info("settings", "changed", {
      source: s.audioSource,
      device: s.audioDeviceId || "default",
      autoAnswer: s.autoAnswer,
      stealth: s.stealth
    })
  )

  // Renderer console output (audio capture warnings live there) goes to the same file.
  const attach = (kind: string, contents: Electron.WebContents) => {
    contents.on("console-message", (event) => {
      const line = `${event.message} (${path.basename(event.sourceId)}:${event.lineNumber})`
      if (event.level === "error") logger.error(`renderer:${kind}`, line)
      else if (event.level === "warning") logger.warn(`renderer:${kind}`, line)
      else if (/\[(audio|session|chat)\]/.test(event.message)) logger.info(`renderer:${kind}`, event.message)
    })
    contents.on("render-process-gone", (_e, details) => logger.error(`renderer:${kind}`, "process gone", details))
  }
  windows.on("created", (kind: string, contents: Electron.WebContents) => attach(kind, contents))
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}
