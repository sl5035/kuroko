import OpenAI from "openai"
import { getLanguage, type LanguageCode, type OwnKey } from "../../shared/types"
import { describeOwnKeyError, PLAIN_BOX, reasoningFor, type SecretBox } from "./ownKey"
import type { SettingsStore } from "./settings"
import { t } from "../../shared/i18n"

export interface LlmMessage {
  role: "system" | "user" | "assistant"
  content: string
}

export interface LlmResult {
  text: string
  tokens: number
}

/** Cut-offs the SDK lacks: its own 90 s timeout stops counting once response headers arrive. */
export interface LlmLimits {
  /** The longest gap between streamed chunks. */
  streamIdleMs: number
  /** The longest a reply that is not streamed may take, body included. */
  requestMs: number
}

const LIMITS: LlmLimits = { streamIdleMs: 30_000, requestMs: 120_000 }

/** The endpoint went quiet partway through a reply. */
export class LlmStalledError extends Error {
  constructor() {
    super(t("The AI service stopped responding. Try again."))
    this.name = "LlmStalledError"
  }
}

/** Aborts a request when its countdown runs out; `arm` starts the countdown again. */
class StallTimer {
  private readonly controller = new AbortController()
  private timer: NodeJS.Timeout | undefined
  readonly signal = this.controller.signal

  arm(ms: number): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.controller.abort(), ms)
  }

  get fired(): boolean {
    return this.signal.aborted
  }

  stop(): void {
    clearTimeout(this.timer)
  }
}

interface Route {
  client: OpenAI
  model: string
  own: OwnKey
}

/**
 * Chat and vision straight to the user's own OpenAI-compatible endpoint, the only place a request goes.
 * It speaks the OpenAI wire format, so the official client works unchanged.
 */
export class Llm {
  private own: { signature: string; client: OpenAI } | null = null

  constructor(
    private readonly settings: Pick<SettingsStore, "get">,
    private readonly box: SecretBox = PLAIN_BOX,
    private readonly limits: LlmLimits = LIMITS
  ) {}

  languageInstruction(code?: LanguageCode): string {
    return getLanguage(code ?? this.settings.get().outputLanguage).instruction
  }

  /** Read per request: the own key can be set or removed at any time. */
  private route(): Route {
    const own = this.settings.get().ownKey
    if (!own) throw new Error(t("AI answers need your own API key: open the tray menu and choose Use your own API key…"))
    const key = own.key ? this.box.decrypt(own.key) : ""
    const signature = `${own.baseUrl}
${key}`
    if (this.own?.signature !== signature) {
      this.own = { signature, client: new OpenAI({ apiKey: key || "none", baseURL: own.baseUrl, maxRetries: 1, timeout: 90_000 }) }
    }
    return { client: this.own.client, model: own.model, own }
  }

  /** Chat completion; streams through `onChunk` when provided. */
  async chat(messages: LlmMessage[], onChunk?: (delta: string) => void): Promise<LlmResult> {
    const route = this.route()
    const params = { model: route.model, messages, ...reasoningFor(route.model) }
    const stall = new StallTimer()
    try {
      if (!onChunk) {
        stall.arm(this.limits.requestMs)
        const res = await route.client.chat.completions.create(params, { signal: stall.signal })
        return { text: res.choices[0]?.message?.content ?? "", tokens: res.usage?.total_tokens ?? 0 }
      }
      const stream = await route.client.chat.completions.create(
        { ...params, stream: true, stream_options: { include_usage: true } },
        { signal: stall.signal }
      )
      let text = ""
      let tokens = 0
      stall.arm(this.limits.streamIdleMs)
      for await (const chunk of stream) {
        stall.arm(this.limits.streamIdleMs)
        const delta = chunk.choices[0]?.delta?.content
        if (delta) {
          text += delta
          onChunk(delta)
        }
        if (chunk.usage?.total_tokens) tokens = chunk.usage.total_tokens
      }
      // The SDK ends an aborted stream quietly, as if the reply were complete.
      if (stall.fired) throw new LlmStalledError()
      return { text, tokens }
    } catch (err) {
      if (stall.fired) throw err instanceof LlmStalledError ? err : new LlmStalledError()
      throw describeOwnKeyError(err, route.own)
    } finally {
      stall.stop()
    }
  }

  /** Describe a JPEG screenshot. */
  async vision(base64Jpeg: string, prompt: string, system?: string): Promise<LlmResult> {
    const route = this.route()
    const stall = new StallTimer()
    stall.arm(this.limits.requestMs)
    try {
      const res = await route.client.chat.completions.create(
        {
          model: route.model,
          ...reasoningFor(route.model),
          messages: [
            ...(system ? [{ role: "system" as const, content: system }] : []),
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64Jpeg}` } }
              ]
            }
          ]
        },
        { signal: stall.signal }
      )
      return { text: res.choices[0]?.message?.content ?? "", tokens: res.usage?.total_tokens ?? 0 }
    } catch (err) {
      if (stall.fired) throw new LlmStalledError()
      throw describeOwnKeyError(err, route.own)
    } finally {
      stall.stop()
    }
  }
}
