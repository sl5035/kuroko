import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowLeft } from "lucide-react"
import { t } from "@shared/i18n"
import type { SetupStep } from "@shared/setup"
import { api, log } from "@/lib/api"
import { plainError } from "@/lib/errors"
import { COUNTED_STEPS, setupOpensOn, stepAfter, stepBefore, stepDone, stepName, type GuideState, type SetupProgress } from "@/lib/setup"
import { useSetupState } from "@/lib/setupState"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { StepMark } from "@/components/ui/guide"
import { SetupKeys } from "./SetupKeys"
import type { SetupStepProps } from "./SetupParts"
import { SetupReady } from "./SetupReady"
import { SetupShortcuts } from "./SetupShortcuts"
import { SetupSound } from "./SetupSound"
import { SetupSources } from "./SetupSources"
import { SetupWelcome } from "./SetupWelcome"

// A page for each step, which the compiler asks for.
const STEP_VIEWS: Record<SetupStep, React.FC<SetupStepProps>> = {
  welcome: SetupWelcome,
  keys: SetupKeys,
  sound: SetupSound,
  sources: SetupSources,
  shortcuts: SetupShortcuts,
  ready: SetupReady
}

/**
 * The setup guide: a step at a time from a first start to a Kuroko that listens and answers. No step holds the user back:
 * each can be skipped, gone back to from the strip of steps, and done later in Settings.
 */
export function SetupWindow() {
  const setup = useSetupState()
  const finished = setup.progress.facts?.finished ?? null
  const [chosen, setChosen] = useState<SetupStep | null>(null)
  // A guide that was finished opens on how things stand, and one that was not on its welcome. Nothing is drawn until the
  // shell has said which, so that neither page shows for a moment before the other.
  const step = chosen ?? setupOpensOn(finished)

  const page = useRef<HTMLElement>(null)
  useEffect(() => {
    // In braces: scrolling answers with a promise in a newer Chromium, which an effect must not return.
    page.current?.scrollTo({ top: 0 })
  }, [step])
  const finish = useCallback((): void => {
    void api.invoke("setup:finish").catch((err: unknown) => log("error", "setup", "guide not finished", plainError(err)))
  }, [])

  if (step === null) return <div className="h-screen bg-surface" />
  const View = STEP_VIEWS[step]
  const counted = step !== "welcome"
  return (
    <div className="flex h-screen flex-col bg-surface text-fg">
      {counted && <StepStrip current={step} progress={setup.progress} onChoose={setChosen} />}
      <main ref={page} className="scroll min-h-0 flex-1 px-8 py-6">
        <View key={step} setup={setup} go={setChosen} finish={finish} />
      </main>
      {counted && (
        <StepFooter
          step={step}
          done={stepDone(step, setup.progress)}
          finished={finished === true}
          onBack={() => setChosen(stepBefore(step))}
          onNext={() => setChosen(stepAfter(step))}
          onFinish={finish}
        />
      )}
    </div>
  )
}

interface StepStripProps {
  current: SetupStep
  progress: SetupProgress
  onChoose: (step: SetupStep) => void
}

/** The steps the guide counts, in a row: each with its number, or a tick once it is done, and the one shown marked. Any can be gone to. */
function StepStrip({ current, progress, onChoose }: StepStripProps) {
  return (
    <nav aria-label={t("Steps")} className="shrink-0 border-b border-white/[0.06] px-6 py-2.5">
      <ol className="flex items-center">
        {COUNTED_STEPS.map((step, index) => {
          const here = step === current
          const done = stepDone(step, progress) === true
          const state: GuideState = done ? "done" : here ? "current" : "ahead"
          return (
            <li key={step} className="flex min-w-0 flex-1 items-center last:flex-none">
              <button
                type="button"
                aria-current={here ? "step" : undefined}
                onClick={() => onChoose(step)}
                className={cn(
                  "flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-ui transition-colors duration-150 ease-out",
                  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/70",
                  here ? "font-medium text-white" : "text-fg-3 hover:text-fg-2"
                )}
              >
                <StepMark n={index + 1} state={state} />
                <span className="truncate">{stepName(step)}</span>
                {done && <span className="sr-only">{t("Done")}</span>}
              </button>
              {index < COUNTED_STEPS.length - 1 && <span aria-hidden className="mx-1 h-px min-w-2 flex-1 bg-white/[0.1]" />}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

interface StepFooterProps {
  step: SetupStep
  /** Whether the step is done, or null while what would say has not answered. */
  done: boolean | null
  /** Whether the guide was finished before: it then shows how things stand, and is closed and not finished. */
  finished: boolean
  onBack: () => void
  onNext: () => void
  onFinish: () => void
}

/** The way back, where the guide is, and the way on: Continue from a step that is done, and Skip for now from one that is not. */
function StepFooter({ step, done, finished, onBack, onNext, onFinish }: StepFooterProps) {
  const position = { n: COUNTED_STEPS.indexOf(step) + 1, count: COUNTED_STEPS.length }
  return (
    <footer className="flex shrink-0 items-center gap-3 border-t border-white/[0.06] px-6 py-3">
      <Button variant="ghost" size="md" onClick={onBack}>
        <ArrowLeft aria-hidden className="h-3.5 w-3.5" />
        {t("Back")}
      </Button>
      <p className="min-w-0 flex-1 text-center text-ui text-fg-3">{t("Step {n} of {count}", position)}</p>
      {step === "ready" ? (
        <Button variant="primary" size="md" onClick={onFinish}>
          {finished ? t("Close") : t("Finish")}
        </Button>
      ) : (
        <Button variant={done === true ? "primary" : "secondary"} size="md" onClick={onNext}>
          {done === false ? t("Skip for now") : t("Continue")}
        </Button>
      )}
    </footer>
  )
}
