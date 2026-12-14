import { useEffect, useId, useRef, useState } from "react"
import { Mic, Monitor, Volume2, type LucideIcon } from "lucide-react"
import type { CaptureSource } from "@shared/capture"
import { t } from "@shared/i18n"
import type { SetupFacts, SoundCheckReply } from "@shared/setup"
import { api, log } from "@/lib/api"
import { plainError } from "@/lib/errors"
import {
  microphoneAccessWords,
  screenCanBeAsked,
  screenInWords,
  soundInWords,
  stepDone,
  type GuideLink,
  type SetupProgress
} from "@/lib/setup"
import { Dot } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, GuideStep, LevelMeter, MarkedLine } from "@/components/ui/guide"
import { OpenPage, OptionalTag, StepPage, type SetupStepProps } from "./SetupParts"

// The two panes of System Settings the step sends the user to, by what each button says.
const MICROPHONE_PANE: GuideLink = { link: "microphone-settings", label: t("Open Microphone settings") }
const AUDIO_PANE: GuideLink = { link: "audio-settings", label: t("Open Screen & System Audio Recording") }
const PANES: Record<"microphone-settings" | "audio-settings", GuideLink> = {
  "microphone-settings": MICROPHONE_PANE,
  "audio-settings": AUDIO_PANE
}

/** The button that opens the pane a line names, for a line that names one of the two. */
function PaneButton({ pane }: { pane: string | null }) {
  if (pane !== "microphone-settings" && pane !== "audio-settings") return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      <OpenPage open={PANES[pane]} size="sm" />
    </div>
  )
}

/**
 * The step that lets Kuroko hear a meeting: macOS is asked for the microphone, then a check opens the microphone and this
 * Mac's audio and shows what it hears of each. What the check hears is measured in the shell and goes nowhere.
 */
export function SetupSound({ setup }: SetupStepProps) {
  const { progress, refreshFacts } = setup
  const { facts, sound } = progress
  const [asking, setAsking] = useState(false)
  // The button that has macOS ask goes once macOS has answered: the heading over it takes the focus the button had.
  const allowHeading = useRef<HTMLHeadingElement>(null)
  // Why the last check was not started.
  const [refused, setRefused] = useState<string | null>(null)
  const running = sound?.running === true
  const allowed = facts?.microphone === "granted"
  const done = stepDone("sound", progress) === true

  // The check ends with the page that shows it.
  useEffect(
    () => () =>
      void api
        .invoke("setup:sound-check", false)
        .catch((err: unknown) => log("error", "setup", "sound check not stopped", plainError(err))),
    []
  )
  // What macOS says of this Mac's audio is only what a check heard: read again as each one ends.
  useEffect(() => {
    if (!running) refreshFacts()
  }, [running, refreshFacts])

  const allow = async (): Promise<void> => {
    setAsking(true)
    await api.invoke("microphones:allow").catch((err: unknown) => log("error", "setup", "microphone not asked for", plainError(err)))
    setAsking(false)
    refreshFacts()
    allowHeading.current?.focus()
  }
  const check = async (on: boolean): Promise<void> => {
    setRefused(null)
    const reply = await api.invoke("setup:sound-check", on).catch((err: unknown): SoundCheckReply | null => {
      log("error", "setup", "sound check not asked for", plainError(err))
      return null
    })
    if (reply === null) setRefused(t("Kuroko couldn't start the check. Try again."))
    else if (!reply.ok) setRefused(t("A meeting is listening now, and the audio is the meeting's. Check the sound once it has ended."))
  }
  const access = microphoneAccessWords(facts?.microphone ?? null)

  return (
    <StepPage
      title={t("Let Kuroko listen")}
      intro={[
        t(
          "A meeting has two sides. Kuroko hears you through the microphone, and everyone else through what this Mac plays. macOS asks you to allow each, the first time Kuroko opens it."
        )
      ]}
    >
      <Card>
        <ol>
          <GuideStep
            n={1}
            state={allowed ? "done" : "current"}
            title={t("Allow the microphone")}
            doneWord={t("Done")}
            headingRef={allowHeading}
          >
            <div aria-live="polite">
              <MarkedLine mark={access.mark}>{access.words}</MarkedLine>
            </div>
            {/* macOS asks the user once, and after an answer only System Settings changes it. */}
            {facts?.microphone === "not-determined" && (
              <Button variant="primary" size="md" disabled={asking} onClick={() => void allow()}>
                {t("Allow the microphone")}
              </Button>
            )}
            <PaneButton pane={access.settings} />
          </GuideStep>
          <GuideStep n={2} state={done ? "done" : allowed ? "current" : "ahead"} title={t("Check what Kuroko hears")} doneWord={t("Done")}>
            <p className="max-w-prose text-body text-fg-2">
              {t(
                "The check opens the microphone and this Mac's audio for up to a minute, and ends by itself once it has heard both. What it hears is measured here and goes nowhere: to no provider, and to no file."
              )}
            </p>
            <div className="flex flex-wrap items-center gap-3">
              {running ? (
                <Button variant="secondary" size="md" onClick={() => void check(false)}>
                  {t("Stop the check")}
                </Button>
              ) : (
                <Button variant={allowed && !done ? "primary" : "secondary"} size="md" onClick={() => void check(true)}>
                  {sound === null ? t("Start the check") : t("Check again")}
                </Button>
              )}
              {/* Always there: what is put into a live region that was there before is what gets announced. */}
              <p aria-live="polite" className="flex items-center gap-2 text-ui text-fg-2">
                {running && (
                  <>
                    <Dot className="bg-accent motion-safe:animate-pulse" />
                    {t("Listening…")}
                  </>
                )}
              </p>
            </div>
            {refused && (
              <p role="alert" className="selectable max-w-prose text-body text-amber-200">
                {refused}
              </p>
            )}
            <ul className="space-y-3 pt-1">
              <SoundRow source="microphone" icon={Mic} name={t("Your microphone")} progress={progress} />
              <SoundRow source="system" icon={Volume2} name={t("This Mac's audio")} progress={progress} />
            </ul>
          </GuideStep>
        </ol>
      </Card>
      <ScreenCard access={facts?.screen ?? null} onAsked={refreshFacts} />
    </StepPage>
  )
}

interface SoundRowProps {
  source: CaptureSource
  icon: LucideIcon
  name: string
  progress: Pick<SetupProgress, "facts" | "sound">
}

/** One source of the check: its name, how loud it is now, what the check says of it, and the pane that allows it where macOS refused. */
function SoundRow({ source, icon: Icon, name, progress }: SoundRowProps) {
  const { words, mark, settings } = soundInWords(source, progress)
  const level = progress.sound?.[source].level ?? 0
  return (
    <li className="space-y-1.5">
      <div className="flex items-center gap-2">
        <Icon aria-hidden className="h-4 w-4 shrink-0 text-fg-3" />
        <span className="min-w-0 flex-1 truncate text-body font-medium text-fg">{name}</span>
        <LevelMeter level={level} label={t("{name}: how loud", { name })} />
      </div>
      <div aria-live="polite">
        <MarkedLine mark={mark}>{words}</MarkedLine>
      </div>
      <PaneButton pane={settings} />
    </li>
  )
}

interface ScreenCardProps {
  /** What macOS says of Kuroko's capturing the screen, or null while the shell has not said. */
  access: SetupFacts["screen"] | null
  /** Called once macOS was asked, for what it then says to be read. */
  onAsked: () => void
}

/** The screen, which a question about it needs: what macOS says of capturing it, and the button that has macOS ask. */
function ScreenCard({ access, onAsked }: ScreenCardProps) {
  const id = useId()
  const [asking, setAsking] = useState(false)
  // Whether macOS was asked from here. Its answer reads the same before and after, so what to do next is said from then on.
  const [asked, setAsked] = useState(false)
  const { words, mark } = screenInWords(access, asked)
  const allow = async (): Promise<void> => {
    setAsking(true)
    await api.invoke("setup:allow-screen").catch((err: unknown) => log("error", "setup", "screen not asked for", plainError(err)))
    setAsking(false)
    setAsked(true)
    onAsked()
  }
  return (
    <Card aria-labelledby={`${id}-heading`} className="space-y-2">
      <div className="flex items-center gap-2">
        <Monitor aria-hidden className="h-4 w-4 shrink-0 text-fg-3" />
        <h2 id={`${id}-heading`} className="text-content font-medium text-fg">
          {t("A question about your screen")}
        </h2>
        <OptionalTag />
      </div>
      <div aria-live="polite">
        <MarkedLine mark={mark}>{words}</MarkedLine>
      </div>
      {/* It stays after a press: macOS answers no until Kuroko has started again, and asking once more does no harm. */}
      {screenCanBeAsked(access) && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="md" disabled={asking} onClick={() => void allow()}>
            {t("Allow the screen")}
          </Button>
          {asked && <OpenPage open={AUDIO_PANE} />}
        </div>
      )}
    </Card>
  )
}
