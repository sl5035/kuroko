import type { MethodParams } from "@kuroko/protocol"
import { t } from "../../shared/i18n"
import type { CoreCallReply, ScreenAskReply } from "../../shared/ipc"
import type { Capture } from "../services/capture"
import { errorLabel, type Logger } from "../services/logger"

export interface ScreenQuestionDeps {
  /** Takes a picture of the screen, as a JPEG. */
  capture(): Promise<Capture>
  /** Takes the app's own windows off the screen where the picture would show them, and returns what puts them back. */
  hideForCapture(): () => void
  /** Puts a question to the core: answers with the id its answer has there, or with why the core did not take it. */
  ask(params: MethodParams<"answer.ask">): Promise<CoreCallReply<"answer.ask">>
  logger: Pick<Logger, "warn">
}

const SCOPE = "answers"

/**
 * What came of each question about the screen that the shell asked by itself, kept until the panel takes it. A message
 * with it would be lost on a page that is still loading, as the panel's is when the question's shortcut made its window.
 */
export class ScreenReplies {
  private readonly waiting: ScreenAskReply[] = []

  /** `tellPanel` tells the panel that something waits for it, which a page that is not there yet does not hear. */
  constructor(private readonly deps: { tellPanel(): void }) {}

  /** Keeps what came of a question until the panel takes it, and tells the panel that it waits. */
  keep(reply: ScreenAskReply): void {
    this.waiting.push(reply)
    this.deps.tellPanel()
  }

  /** Hands over what waits, the oldest first, and keeps none of it: each reply is taken once. */
  take(): ScreenAskReply[] {
    return this.waiting.splice(0)
  }
}

/**
 * Makes what asks the core a question about the screen: a picture of it goes with the question, as its image. A
 * picture that could not be taken is said in words, and nothing is asked then.
 */
export function screenQuestions({
  capture,
  hideForCapture,
  ask,
  logger
}: ScreenQuestionDeps): (question: string) => Promise<ScreenAskReply> {
  return async (question) => {
    const restore = hideForCapture()
    let shot: Capture
    try {
      shot = await capture()
    } catch (err) {
      logger.warn(SCOPE, "screen not captured", { error: errorLabel(err) })
      return {
        ok: false,
        message: t(
          "Kuroko could not capture your screen, so nothing was asked. Allow Kuroko under System Settings → Privacy & Security → Screen & System Audio Recording, then ask again."
        )
      }
    } finally {
      restore()
    }
    const reply = await ask({ question, image: { mediaType: "image/jpeg", base64: shot.base64 } })
    return reply.ok ? { ok: true, answerId: reply.result.answerId } : reply
  }
}
