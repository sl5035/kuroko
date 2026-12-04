import { contextBridge, ipcRenderer } from "electron"
import type { MethodParams } from "@kuroko/protocol"
import { EVENT_CHANNELS, INVOKE_CHANNELS, SEND_CHANNELS, type CoreCallReply, type RendererApi, type WindowMethod } from "../shared/ipc"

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
