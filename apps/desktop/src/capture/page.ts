import { CAPTURE_PORT_MESSAGE } from "@shared/capture"
import { openAudio } from "./audio"
import { serveCapture } from "./capture"
// The worklet is a file of its own, which the bundler builds and whose address it gives here. In a run from the
// source tree the development server serves it; built or packaged, it lies beside this script and is found from it.
import workletAddress from "./worklet?worker&url"

function setTimer(fn: () => void, ms: number): () => void {
  const timer = window.setTimeout(fn, ms)
  return () => window.clearTimeout(timer)
}

function onMessage(event: MessageEvent<unknown>): void {
  // Only the preload posts into this window from the window itself, and the port it sends leads to the shell.
  const [port] = event.ports
  if (event.source !== window || event.data !== CAPTURE_PORT_MESSAGE || !port) return
  window.removeEventListener("message", onMessage)
  // The window's own Web Audio. What is made of it, and that none of it plays to a device, is for `openAudio` to say.
  const audio = { AudioContext, AudioWorkletNode }
  const command = serveCapture(port, { devices: navigator.mediaDevices, openAudio: () => openAudio(audio, workletAddress), setTimer })
  port.onmessage = (message: MessageEvent<unknown>) => command(message.data)
}

window.addEventListener("message", onMessage)
