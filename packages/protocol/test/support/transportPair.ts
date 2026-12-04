import type { Transport } from "../../src/client"

type Data = string | Uint8Array

interface End {
  messageHandlers: ((data: Data) => void)[]
  closeHandlers: (() => void)[]
}

/** Two connected in-memory transports: what one sends the other receives at once, and closing either closes both. */
export function createTransportPair(): [Transport, Transport] {
  const left: End = { messageHandlers: [], closeHandlers: [] }
  const right: End = { messageHandlers: [], closeHandlers: [] }
  let isOpen = true

  function close(): void {
    if (!isOpen) return
    isOpen = false
    for (const handler of [...left.closeHandlers, ...right.closeHandlers]) handler()
  }

  function end(own: End, peer: End): Transport {
    return {
      send(data) {
        if (isOpen) for (const handler of peer.messageHandlers) handler(data)
      },
      close,
      onMessage(fn) {
        own.messageHandlers.push(fn)
      },
      onClose(fn) {
        own.closeHandlers.push(fn)
      }
    }
  }

  return [end(left, right), end(right, left)]
}
