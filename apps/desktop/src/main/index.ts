import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  powerMonitor,
  safeStorage,
  session as electronSession,
  shell,
  systemPreferences,
  webContents
} from "electron"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { RunAnswers } from "./answers/runAnswers"
import { screenQuestions, ScreenReplies } from "./answers/screen"
import { isFileAt, sourceOpener } from "./answers/sources"
import { settingsApplier } from "./applySettings"
import { registerIpc } from "./bridge"
import { relayCore } from "./bridge/core"
import { CaptureManager } from "./capture/manager"
import { microphoneLister } from "./capture/microphones"
import { passFrameOn, systemAudioTracker } from "./capture/systemAudio"
import { captureChannel, captureWindow } from "./capture/window"
import { archiveWithDitto, diagnosticsExporter, exportFacts } from "./diagnostics/exporter"
import type { AppFacts } from "./diagnostics/files"
import { endpointHosts } from "./diagnostics/scrub"
import { pressedShellChecks, type ShellCheckDeps } from "./doctor/shellChecks"
import { developmentSwitches, dropRuntimeSettings, type DevelopmentSwitches } from "./environment"
import { googleTokenFetch } from "./google/oauth"
import { googleSignIn } from "./google/signIn"
import { loginItem } from "./loginItem"
import { MeetingController } from "./meeting/controller"
import { dataPaths, openDataFolder, type DataPaths } from "./paths"
import { installPermissionHandlers } from "./permissions"
import { captureConsole, Logger, logSettingsChanges } from "./services/logger"
import { captureScreen } from "./services/capture"
import { SettingsStore } from "./services/settings"
import { setupLinkOpener } from "./setup/links"
import { soundChecker } from "./setup/soundCheck"
import { sourceAccounts } from "./sources/accounts"
import { fileVaultState, runProgram } from "./sources/fileVault"
import { t } from "../shared/i18n"
import { handOverKeys } from "./vault/handOver"
import { keychainBox } from "./vault/secretBox"
import { Vault } from "./vault/vault"
import { ShortcutManager } from "./shortcuts"
import { finishBeforeQuit } from "./quit"
import { coreSupervisor } from "./supervisor"
import { setTimer } from "./timer"
import { createTray } from "./tray"
import { tellCoreOfWakes } from "./wake"
import { appPage, capturePage } from "./windows/page"
import { PlacementStore } from "./windows/placement"
import { WindowManager } from "./windows/WindowManager"

start()

function start(): void {
  // Node has acted on its variables and Chromium is about to act on its switches, so the app starts again
  // with neither. Nothing else has run: no debugger listens yet and the data folder is not open.
  if (app.isPackaged && dropRuntimeSettings(process.env, process.argv)) {
    app.relaunch({ execPath: process.execPath, args: [] })
    app.exit(0)
    return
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
  captureConsole(logger, console)
  logger.info("app", "starting", { version: app.getVersion(), electron: process.versions.electron, packaged: app.isPackaged })

  const settings = new SettingsStore(paths.settings)
  const vault = new Vault(paths.vault, { box: keychainBox(safeStorage), logger })
  // The log folder in the file manager, with the shell's own log selected.
  const openLogs = (): void => shell.showItemInFolder(logger.file)
  // What the checks only the shell can make read, afresh at each run: Diagnostics' press and an export's facts.
  const shellCheckDeps: ShellCheckDeps = {
    home: paths.home,
    freeBytes: (folder) => {
      const { bavail, bsize } = fs.statfsSync(folder)
      return bavail * bsize
    },
    fileBytes: (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0,
    mediaAccess: (device) => systemPreferences.getMediaAccessStatus(device),
    systemAudio: () => systemAudio.heard(),
    keychain: safeStorage,
    vault,
    fileVault: () => fileVaultState(runProgram),
    loginItem: () => login.state(),
    autoLaunch: () => settings.get().autoLaunch,
    logger
  }
  // A zip of facts for finding out what went wrong, written into the data folder on a press in Diagnostics and sent nowhere.
  const exportDiagnostics = diagnosticsExporter({
    home: paths.home,
    shellLog: logger.file,
    identity: () => ({
      home: os.homedir(),
      user: os.userInfo().username,
      host: os.hostname(),
      microphoneId: settings.get().audioDeviceId || null
    }),
    now: () => Date.now(),
    setTimer,
    turn: () => new Promise((resolve) => setImmediate(resolve)),
    facts: exportFacts({ app: appFacts, settings: () => settings.view(), shellChecks: shellCheckDeps }),
    askCore: async () => {
      const client = core.client
      if (client === null) throw new Error("no core is connected")
      const [health, report, coreSettings] = await Promise.all([
        client.call("health", {}),
        client.call("diagnostics.report", {}),
        client.call("settings.get", {})
      ])
      return { health, report, endpoints: endpointHosts(coreSettings.settings) }
    },
    coreState: () => core.status.state,
    archive: archiveWithDitto,
    reveal: (file) => shell.showItemInFolder(file),
    logger
  })
  const pages = {
    app: appPage(path.join(__dirname, "../renderer/index.html"), switches.rendererUrl),
    capture: capturePage(path.join(__dirname, "../renderer/capture.html"), switches.rendererUrl)
  }
  const preload = path.join(__dirname, "../preload/index.js")
  const windows = new WindowManager(preload, new PlacementStore(paths.windowPosition), pages.app, pages.capture)
  const core = coreSupervisor({
    home: paths.home,
    mainFolder: __dirname,
    packaged: app.isPackaged,
    tmutil: switches.tmutil,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    env: process.env,
    kill: (pid, signal) => void process.kill(pid, signal),
    logger
  })
  // The meeting's controller waits on this: a core is asked for a session only once its connection was sent the keys.
  const keys = handOverKeys({ vault, core, logger })
  // An account of a source and its credential are the shell's to make, replace and remove together.
  const sources = sourceAccounts({ vault, core, setTimer, logger, fileVaultState: () => fileVaultState(runProgram) })
  // Google's grant is given in the system browser and exchanged here, at the one address the shell sends a request to.
  const signInToGoogle = googleSignIn({
    openExternal: (url) => shell.openExternal(url),
    fetch: googleTokenFetch(),
    randomBytes,
    setTimer,
    sources,
    logger
  })
  const capture = new CaptureManager({
    makeWindow: () => captureWindow(windows.createCapture()),
    makeChannel: captureChannel,
    setTimer,
    // The meeting takes the audio: each frame goes to the core, or is kept while the core is away.
    sink: (frame) => passFrameOn(frame, meeting, systemAudio),
    logger
  })
  // The setup guide's sound check has a capture of its own, so that nothing it hears is a meeting's: its frames are measured
  // and dropped.
  const checkCapture = new CaptureManager({
    makeWindow: () => captureWindow(windows.createCapture()),
    makeChannel: captureChannel,
    setTimer,
    sink: (frame) => {
      soundCheck.hear(frame)
      systemAudio.frame(frame)
    },
    logger
  })
  // What the last capture heard of system audio, a meeting's or a sound check's, for the shell's checks: macOS lets no app
  // read whether it may record it.
  const systemAudio = systemAudioTracker({
    onStatus: (listener) => {
      capture.onStatus(listener)
      checkCapture.onStatus(listener)
    }
  })
  const soundCheck = soundChecker({
    capture: checkCapture,
    meeting: capture,
    deviceId: () => settings.get().audioDeviceId,
    setTimer,
    tell: (state) => windows.send("setup", "setup:sound", state),
    logger
  })
  // The settings window's list of the microphones: each listing makes a capture window of its own, which opens no device.
  const listMicrophones = microphoneLister({
    makeWindow: () => captureWindow(windows.createCapture()),
    makeChannel: captureChannel,
    setTimer,
    access: () => systemPreferences.getMediaAccessStatus("microphone"),
    logger
  })
  // The prompt shows only while macOS has not been asked, and its yes or no says no more: the window is told what macOS says.
  const allowMicrophone = async () => {
    await systemPreferences.askForMediaAccess("microphone")
    return systemPreferences.getMediaAccessStatus("microphone")
  }
  // macOS asks for the screen at the first look at it, and once: the look is as small as one can be, and its picture is dropped.
  const allowScreen = async () => {
    // A look that failed has made macOS ask all the same, or macOS had answered before: what it says now is the answer.
    await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }).catch(() => [])
    return systemPreferences.getMediaAccessStatus("screen")
  }
  // The pages the setup guide opens, in the system browser and in System Settings: its window names one, and never an address.
  const openSetupLink = setupLinkOpener({ openExternal: (address) => shell.openExternal(address), logger })
  const meeting = new MeetingController({
    core,
    capture,
    captureOptions: () => ({ source: settings.get().audioSource, deviceId: settings.get().audioDeviceId }),
    setTimer,
    logger,
    keys
  })
  // The shell asks no model and holds no answer: of the answers of this run it keeps the ids, and where their sources are.
  const answers = new RunAnswers()
  const relay = relayCore({ core, meeting, answers, windows, setTimer, logger })
  const askAboutScreen = screenQuestions({
    capture: captureScreen,
    hideForCapture: () => windows.hideForCapture(),
    ask: (params) => relay.ask(params),
    logger
  })
  // Only an address the core sent as a citation's gets this far: the system browser opens it, or Finder shows a cited file.
  const openSource = sourceOpener({
    answers,
    openExternal: (url) => shell.openExternal(url),
    revealFile: (file) => shell.showItemInFolder(file),
    isFile: isFileAt,
    logger
  })
  const screenReplies = new ScreenReplies({ tellPanel: () => windows.send("chat", "answers:screen", undefined) })
  const shortcuts = new ShortcutManager({ settings, windows, meeting, askAboutScreen, screenReplies })

  const applier = settingsApplier({ windows, shortcuts, registered: settings.get().shortcuts })
  const applySettings = () => applier(settings.get())
  // Asked of macOS only at a flip of General's switch, never as the app starts: a removal in System Settings stands.
  const login = loginItem({
    packaged: app.isPackaged,
    set: (openAtLogin) => app.setLoginItemSettings({ openAtLogin }),
    status: () => app.getLoginItemSettings().status
  })

  const onReady = (): void => {
    app.dock?.hide()
    core.start()
    tellCoreOfWakes({ power: powerMonitor, core, logger })
    installPermissionHandlers({
      session: electronSession.defaultSession,
      windows,
      contentsOf: (frame) => webContents.fromFrame(frame),
      pages,
      refused: ({ permission, window }) => logger.warn("permissions", "request refused", { permission, window }),
      granted: ({ permission, window }) => logger.info("permissions", "request granted", { permission, window })
    })
    registerIpc({
      settings,
      windows,
      meeting,
      logger,
      logs: { reveal: openLogs },
      core,
      relay,
      answers,
      askAboutScreen,
      screenReplies,
      openSource,
      capture,
      vault,
      sources,
      loginItem: login,
      microphones: { list: listMicrophones, allow: allowMicrophone },
      shortcuts,
      signInToGoogle,
      doctor: { shellChecks: pressedShellChecks(shellCheckDeps) },
      diagnostics: { export: exportDiagnostics },
      setup: {
        facts: () => ({
          finished: settings.get().setupFinished,
          microphone: systemPreferences.getMediaAccessStatus("microphone"),
          screen: systemPreferences.getMediaAccessStatus("screen"),
          systemAudio: systemAudio.heard()
        }),
        finish: () => {
          settings.update({ setupFinished: true })
          windows.closeSetup()
        },
        open: openSetupLink,
        soundCheck,
        allowScreen
      }
    })
    instrument({ logger, settings, windows })
    applySettings()
    settings.onChange(applySettings)
    // What to listen to, or the microphone, may be what changed: a capture that runs is started again on it.
    settings.onChange(() => meeting.sourceChanged())
    windows.createMain()
    createTray(windows, core, { openLogs })
    shortcuts.register()
    // Until the guide was finished or skipped it opens with the app, which is how a first start says what to do next.
    if (switches.setupAtStart && !settings.get().setupFinished) windows.showSetup()

    // For testing by hand: the user stops it from the toolbar.
    if (switches.listenAtStart) {
      setTimeout(() => {
        windows.showPanel("transcript")
        void meeting.start({ keep: true }).then((reply) => {
          if (reply.ok) logger.info("app", "autostart: listening")
          else logger.warn("app", "autostart refused", { code: reply.error.code })
        })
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
  app.on("will-quit", () => {
    logger.info("app", "quitting")
    shortcuts.unregister()
    signInToGoogle.close()
  })
  finishBeforeQuit(app, { windows, relay, meeting, soundCheck, capture, core, setTimer, logger })
}

/** What the shell knows of itself and this Mac for a diagnostics export, read afresh for each. */
function appFacts(): AppFacts {
  return {
    appVersion: app.getVersion(),
    packaged: app.isPackaged,
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    node: process.versions.node,
    macos: process.getSystemVersion(),
    arch: process.arch,
    memoryBytes: os.totalmem(),
    uptimeSeconds: os.uptime()
  }
}

interface InstrumentDeps {
  logger: Logger
  settings: SettingsStore
  windows: WindowManager
}

/** Log the lifecycle events that matter when diagnosing a meeting afterwards. */
function instrument({ logger, settings, windows }: InstrumentDeps): void {
  logSettingsChanges(logger, settings)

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
