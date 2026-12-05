import { MessageChannelMain, type BrowserWindow, type MessagePortMain } from "electron"
import { CAPTURE_PORT_CHANNEL } from "../../shared/ipc"
import type { CapturePort, CaptureWindow } from "./manager"

/** The window the window manager made for a capture, as the capture manager uses one. */
export function captureWindow(window: BrowserWindow): CaptureWindow<MessagePortMain> {
  const contents = window.webContents
  return {
    deliver(port) {
      // The page listens for its port once its script has run, which a load that has finished says it has.
      contents.once("did-finish-load", () => contents.postMessage(CAPTURE_PORT_CHANNEL, null, [port]))
    },
    onGone(listener) {
      contents.on("render-process-gone", () => listener("renderer_gone"))
      contents.on("did-fail-load", (_event, _code, _description, _url, isMainFrame) => {
        if (isMainFrame) listener("load_failed")
      })
    },
    destroy() {
      if (!window.isDestroyed()) window.destroy()
    }
  }
}

/** A channel between the shell and a capture page: the shell keeps one end, and the other is the page's to be handed. */
export function captureChannel(): { shell: CapturePort; page: MessagePortMain } {
  const { port1, port2 } = new MessageChannelMain()
  return {
    shell: {
      postMessage: (command) => port1.postMessage(command),
      onMessage(listener) {
        port1.on("message", (event) => listener(event.data))
        // A port keeps what it is sent until it is started.
        port1.start()
      },
      close: () => port1.close()
    },
    page: port2
  }
}
