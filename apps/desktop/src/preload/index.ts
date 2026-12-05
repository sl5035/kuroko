import { contextBridge, ipcRenderer } from "electron"
import type { MethodParams } from "@kuroko/protocol"
import { CAPTURE_PORT_MESSAGE } from "../shared/capture"
import {
  CAPTURE_PORT_CHANNEL,
  EVENT_CHANNELS,
  INVOKE_CHANNELS,
  SEND_CHANNELS,
  type CoreCallReply,
  type RendererApi,
  type WindowMethod
} from "../shared/ipc"

// The window this runs in. A preload is checked against Node's types, which describe none of it.
declare const window: { postMessage(message: unknown, targetOrigin: string, transfer: readonly unknown[]): void }

const invokeSet = new Set<string>(INVOKE_CHANNELS)
const sendSet = new Set<string>(SEND_CHANNELS)
const eventSet = new Set<string>(EVENT_CHANNELS)

const invoke: RendererApi["invoke"] = (channel, ...args) => {
  if (!invokeSet.has(channel)) return Promise.reject(new Error(`Unknown IPC channel: ${channel}`))
  return ipcRenderer.invoke(channel, ...args)
}

const api: RendererApi = {
  invoke,
  send: (channel, ...args) => {
    if (!sendSet.has(channel)) throw new Error(`Unknown IPC channel: ${channel}`)
    ipcRenderer.send(channel, ...args)
  },
  on: (channel, listener) => {
    if (!eventSet.has(channel)) throw new Error(`Unknown IPC event: ${channel}`)
    const wrapped = (_event: Electron.IpcRendererEvent, payload: unknown) => listener(payload as never)
    ipcRenderer.on(channel, wrapped)
    return () => ipcRenderer.removeListener(channel, wrapped)
  },
  core: {
    // The shell answers for the method it was asked for, so the answer holds that method's result.
    call: <M extends WindowMethod>(method: M, params: MethodParams<M>) => invoke("core:call", method, params) as Promise<CoreCallReply<M>>
  }
}

contextBridge.exposeInMainWorld("api", api)

// The shell sends a port to the capture window alone. A port cannot go over the bridge, so it is posted into the
// page's own window, which is where the capture page waits for it.
ipcRenderer.on(CAPTURE_PORT_CHANNEL, (event) => window.postMessage(CAPTURE_PORT_MESSAGE, "*", event.ports))
