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
