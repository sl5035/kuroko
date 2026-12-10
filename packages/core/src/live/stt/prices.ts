import type { SttProviderName } from "./types"

/** What a provider bills a stream by: the audio it was sent, or the time it was open. */
export type SttBillingBasis = "audio" | "open"

/** What one stream costs at a provider, on its pay-as-you-go plan. */
export interface SttPrice {
  /** The model the price is for: the one the provider's client asks for. */
  model: string
  basis: SttBillingBasis
  /** In US dollars for an hour of the basis. */
  usdPerHour: number
  /** What an hour costs more on a stream that was given key terms. */
  keytermsUsdPerHour: number
  /** The last day, in UTC, of a price the provider has said will end; a price with no end in sight when omitted. */
  validThrough?: string
}

/** What a stream's provider can bill of it, as its row keeps it. */
export interface BilledStream {
  /** When the stream was opened, as UTC time in the fixed form the store keeps. */
  openedAt: string
  openMs: number
  audioMs: number
  keyterms: boolean
}

/** The day the prices were read from the providers' own pricing pages. */
export const STT_PRICES_READ_ON = "2026-12-06"

/** What each provider's streams cost. An account on another plan pays another price. */
export const STT_PRICES: Readonly<Record<SttProviderName, SttPrice>> = {
  assemblyai: { model: "assemblyai-stt-3-7-realtime", basis: "open", usdPerHour: 0.3, keytermsUsdPerHour: 0 },
  // $0.0048 a minute, and $0.0013 more with key terms. The page calls the price a promotion and its data ends it on this day.
  deepgram: { model: "nova-3", basis: "audio", usdPerHour: 0.288, keytermsUsdPerHour: 0.078, validThrough: "2027-02-13" }
}

const HOUR_MS = 3_600_000

/**
 * What a stream cost in dollars so far, or null where the table cannot say: a stream opened after the last day its
 * provider's price is known to hold.
 */
export function sttCostOf(provider: SttProviderName, stream: BilledStream): number | null {
  const price = STT_PRICES[provider]
  if (price.validThrough !== undefined && stream.openedAt.slice(0, 10) > price.validThrough) return null
  const billedMs = price.basis === "audio" ? stream.audioMs : stream.openMs
  return (billedMs / HOUR_MS) * (price.usdPerHour + (stream.keyterms ? price.keytermsUsdPerHour : 0))
}
