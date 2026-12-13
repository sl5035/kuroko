import { t } from "@shared/i18n"
import type { SetupStep } from "@shared/setup"
import { captureInWords, readiness, stepName, stepStanding, WORKING_STEPS, type Readiness, type Standing } from "@/lib/setup"
import { Button } from "@/components/ui/button"
import { Card, MarkedLine } from "@/components/ui/guide"
import { SettingsUnread } from "./SettingsUnread"
import { StepPage, type SetupStepProps } from "./SetupParts"

/** What the first day with Kuroko takes to know, a line each. */
const FIRST_DAY: readonly string[] = [
  t("Kuroko has no Dock icon. Its toolbar floats at the top of your screen, and its icon in the menu bar opens Settings and this guide."),
  t(
    "Press Listen on the toolbar when a meeting starts. Kuroko shows the transcript, and answers when you press Answer or type a question."
  ),
  t("An answer marks what each line rests on, and says so when your sources hold nothing for a question about your team.")
]

// What the page is called and says first: a line for each way it can be headed, which the compiler asks for.
const HEADED: Record<Readiness, { title: string; intro: string }> = {
  ready: {
    title: t("Kuroko is ready"),
    intro: t("This is how Kuroko is set up. Every step can be changed here again, and in Settings.")
  },
  almost: {
    title: t("Almost ready"),
    intro: t("Kuroko can't do everything yet. The steps marked below say what is missing, and each can be finished now or later.")
  },
  unknown: {
    title: t("Your set-up"),
    intro: t("This is how Kuroko is set up, as far as it can tell right now. Every step can be changed here again, and in Settings.")
  }
}

/**
 * The last step: how each step before it stands, with the way back to any, and what to know for the first day. It is also
 * what the guide shows when it is opened again after it was finished.
 */
export function SetupReady({ setup, go }: SetupStepProps) {
  const { progress } = setup
  const standings = WORKING_STEPS.map((step) => ({ step, standing: stepStanding(step, progress) }))
  const { title, intro } = HEADED[readiness(progress)]
  return (
    <StepPage title={title} intro={[intro]}>
      {/* The title has the focus from the start, and changes once the core and the shell have answered: said again here. */}
      <p aria-live="polite" className="sr-only">
        {title}
      </p>
      <SettingsUnread unread={setup.keysUnread} retry={setup.reload} />
      <Card>
        <ul className="space-y-3">
          {standings.map(({ step, standing }) => (
            <StandingRow key={step} step={step} standing={standing} onOpen={() => go(step)} />
          ))}
        </ul>
      </Card>
      <Card aria-labelledby="setup-first-day" className="space-y-2">
        <h2 id="setup-first-day" className="text-content font-medium text-fg">
          {t("Good to know")}
        </h2>
        <ul className="list-disc space-y-1.5 pl-4 text-body text-fg-2 marker:text-fg-4">
          {FIRST_DAY.map((line) => (
            <li key={line} className="max-w-prose">
              {line}
            </li>
          ))}
          {/* Said once the shell has told which way the switch stands. */}
          {setup.settings && <li className="max-w-prose">{captureInWords(setup.settings.stealth)}</li>}
        </ul>
      </Card>
    </StepPage>
  )
}

interface StandingRowProps {
  step: SetupStep
  /** How the step stands, or null while what would say has not answered. */
  standing: Standing | null
  onOpen: () => void
}

/** One step in the list of the last: its name, how it stands, and the button that goes back to it. */
function StandingRow({ step, standing, onOpen }: StandingRowProps) {
  return (
    <li className="flex items-start gap-3">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-content font-medium text-fg">{stepName(step)}</p>
        {standing && <MarkedLine mark={standing.mark}>{standing.words}</MarkedLine>}
      </div>
      <Button variant="ghost" size="sm" className="shrink-0" onClick={onOpen}>
        {standing?.mark === "well" ? t("Change") : t("Set up")}
      </Button>
    </li>
  )
}
