import { ArrowRight } from "lucide-react"
import { t } from "@shared/i18n"
import { stepAbout, stepDone, stepName, stepNeeded, stepToResume, WORKING_STEPS } from "@/lib/setup"
import { Button } from "@/components/ui/button"
import { StepMark } from "@/components/ui/guide"
import { Mark } from "@/components/Mark"
import { OptionalTag, StepPage, type SetupStepProps } from "./SetupParts"

/**
 * What the guide opens on at a first start: what Kuroko is, what the steps ahead set up, and what stays on this Mac. The way
 * on goes to the first step, or past the steps that are done already when the guide was left half-way.
 */
export function SetupWelcome({ setup, go, finish }: SetupStepProps) {
  const resume = stepToResume(setup.progress)
  return (
    <div className="mx-auto flex min-h-full max-w-md flex-col justify-center gap-7 py-4">
      <div className="space-y-4">
        <span className="flex h-12 w-12 items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05]">
          <Mark className="h-7 w-7 text-white" />
        </span>
        <StepPage
          title={t("Welcome to Kuroko")}
          intro={[
            t(
              "Kuroko listens to a meeting through this Mac's audio. When you ask, it shows a short answer and marks what each line rests on. No bot joins the call."
            )
          ]}
        />
      </div>
      <ol className="space-y-3.5">
        {WORKING_STEPS.map((step, index) => {
          const done = stepDone(step, setup.progress) === true
          return (
            <li key={step} className="flex gap-3">
              <StepMark n={index + 1} state={done ? "done" : "ahead"} />
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="flex items-center gap-2 text-content font-medium text-fg">
                  {stepName(step)}
                  {done && <span className="sr-only">{t("Done")}</span>}
                  {!stepNeeded(step) && <OptionalTag />}
                </p>
                <p className="text-body text-fg-2">{stepAbout(step)}</p>
              </div>
            </li>
          )
        })}
      </ol>
      <p className="max-w-prose border-l-2 border-white/[0.12] pl-3 text-body text-fg-2">
        {t(
          "Everything Kuroko stores stays on this Mac. There is no Kuroko account and no Kuroko server: what leaves this Mac goes to the providers you choose in these steps, on your own keys."
        )}
      </p>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="lg" onClick={() => go(resume ?? WORKING_STEPS[0])}>
            {resume === null ? t("Get started") : t("Continue the set-up")}
            <ArrowRight aria-hidden className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="lg" onClick={finish}>
            {t("Skip the set-up")}
          </Button>
        </div>
        <p className="text-ui text-fg-3">{t("To open this guide again, choose Set up Kuroko… in Kuroko's menu in the menu bar.")}</p>
      </div>
    </div>
  )
}
