import { useId, useRef, useState } from "react"
import {
  ArrowLeft,
  Cable,
  CalendarDays,
  ChevronRight,
  FileText,
  Folder,
  GitPullRequest,
  Hash,
  ListChecks,
  type LucideIcon
} from "lucide-react"
import type { SourceName } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import { useCoreSettings } from "@/lib/core"
import {
  connectionInWords,
  guideStateInWords,
  sourceGuides,
  SOURCES_IN_WORDS,
  sourceStepStates,
  type GuideStep as GuideStepWords,
  type SourceGuide
} from "@/lib/setup"
import { isFolderSource, sourceKind, type Source } from "@/lib/sources"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Card, GuideStep, MarkedLine } from "@/components/ui/guide"
import { SettingsCalendar } from "./SettingsCalendar"
import { SourceAccount } from "./SettingsSourceAccount"
import { ConnectSource } from "./SettingsSourceCredential"
import { ConnectGoogle } from "./SettingsSourceGoogle"
import { SettingsUnread } from "./SettingsUnread"
import { OpenPage, StepPage, type SetupStepProps } from "./SetupParts"

// A picture for each source the protocol has, which the compiler asks for: none is a source's own mark.
const SOURCE_ICONS: Record<SourceName, LucideIcon> = {
  fixture: Cable,
  slack: Hash,
  github: GitPullRequest,
  linear: ListChecks,
  notion: FileText,
  google: CalendarDays,
  localfs: Folder
}

/**
 * The step that connects sources: the list of them, each with how it stands, and behind each its own guide. None is needed:
 * Kuroko answers from the meetings it keeps until one is connected, and every source is connected later in Settings as well.
 */
export function SetupSources({ setup }: SetupStepProps) {
  const [open, setOpen] = useState<SourceName | null>(null)
  const guides = sourceGuides()
  const guide = guides.find(({ source }) => source === open)
  const { sources: accounts, now } = setup.progress

  if (guide !== undefined) {
    return (
      <SourceGuidePage
        key={guide.source}
        guide={guide}
        accounts={accounts?.filter(({ source }) => source === guide.source) ?? null}
        now={now}
        onChanged={setup.sourcesChanged}
        onBack={() => setOpen(null)}
      />
    )
  }
  return (
    <StepPage title={t("Connect your sources")} intro={[SOURCES_IN_WORDS, t("Connect any now, or later in Settings, under Sources.")]}>
      <SettingsUnread unread={setup.sourcesUnread} retry={setup.reload} />
      <ul className="space-y-2">
        {guides.map((one) => (
          <li key={one.source}>
            <SourceRow guide={one} accounts={accounts ?? []} now={now} onOpen={() => setOpen(one.source)} />
          </li>
        ))}
      </ul>
    </StepPage>
  )
}

interface SourceRowProps {
  guide: SourceGuide
  accounts: readonly Source[]
  now: Date
  onOpen: () => void
}

/** One source of the list: what it is, what Kuroko reads of it and how it stands, all of it the button that opens its guide. */
function SourceRow({ guide, accounts, now, onOpen }: SourceRowProps) {
  const Icon = SOURCE_ICONS[guide.source]
  const state = guideStateInWords(guide.source, accounts, now)
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        "flex w-full items-center gap-3 rounded-xl border border-white/[0.08] bg-white/[0.03] px-4 py-3 text-left",
        "transition-colors duration-150 ease-out hover:border-white/[0.14] hover:bg-white/[0.06]",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/70"
      )}
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.07]">
        <Icon aria-hidden className="h-4 w-4 text-fg-2" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-content font-medium text-fg">{guide.name}</span>
        <span className="block truncate text-body text-fg-3">{guide.reads}</span>
      </span>
      <span className={cn("shrink-0 text-ui", state?.mark === "well" ? "text-emerald-300" : state ? "text-amber-200" : "text-fg-3")}>
        {state?.words ?? t("Set up")}
      </span>
      <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-fg-4" />
    </button>
  )
}

interface SourceGuidePageProps {
  guide: SourceGuide
  /** The accounts of this source the core lists, or null while it has not said. */
  accounts: readonly Source[] | null
  /** The moment the accounts were listed, by which the day a credential stops working is read. */
  now: Date
  /** Called once an account was connected or changed, for the core to be asked again. */
  onChanged: () => void
  onBack: () => void
}

/**
 * One source's guide: what to do at the source, a step at a time and each with the button that opens its page, then the form
 * that hands Kuroko the credential, then what Kuroko is to read. The step to do now is marked, and no step holds the next back.
 */
function SourceGuidePage({ guide, accounts, now, onChanged, onBack }: SourceGuidePageProps) {
  const id = useId()
  // The heading of the step that connects takes the focus when the form under it goes or comes, which had it until then.
  const connectHeading = useRef<HTMLHeadingElement>(null)
  // How many of the steps at the source are behind the user: each button that opens a page puts its own step there.
  const [reached, setReached] = useState(0)
  // Whether the form shows again under an account that is connected, for another one.
  const [another, setAnother] = useState(false)
  // What the shell said of the account it made last, such as that FileVault is off: it outlives the form, which goes once connected.
  const [notice, setNotice] = useState<string | null>(null)
  // An account the core does not run itself has no controls, and is no account of a source the guide offers.
  const own = accounts?.filter(({ managed }) => managed) ?? []
  const folder = isFolderSource(guide.source)
  const name = sourceKind(guide.source)?.name ?? guide.name
  // An account is listed before its source was asked anything: connected is said once the source took its credential.
  const standing = connectionInWords(guide.source, name, own, now)
  const connected = standing?.mark === "well"
  const marks = sourceStepStates(guide.steps, reached, standing, guideStateInWords(guide.source, own, now)?.mark === "well")
  const added = (said: string | null): void => {
    setAnother(false)
    setNotice(said)
    onChanged()
    connectHeading.current?.focus()
  }

  return (
    <div className="space-y-4">
      <Button variant="ghost" size="sm" className="-ml-2.5" onClick={onBack}>
        <ArrowLeft aria-hidden className="h-3.5 w-3.5" />
        {t("All sources")}
      </Button>
      <StepPage title={t("Connect {name}", { name: guide.name })} intro={[guide.intro]}>
        <Card>
          <ol>
            {guide.steps.map((step, index) => (
              <GuideStep key={step.title} n={index + 1} state={marks.steps[index]} title={step.title} doneWord={t("Done")}>
                <StepWords step={step} />
                {step.open && (
                  <div className="flex flex-wrap items-center gap-2">
                    <OpenPage
                      open={step.open}
                      variant={marks.steps[index] === "current" ? "primary" : "secondary"}
                      onOpened={() => setReached((before) => Math.max(before, index + 1))}
                    />
                    {step.other && <OpenPage open={step.other} variant="ghost" />}
                  </div>
                )}
              </GuideStep>
            ))}
            <GuideStep
              n={guide.steps.length + 1}
              state={marks.connect}
              title={guide.connect.title}
              doneWord={t("Done")}
              headingId={`${id}-connect`}
              headingRef={connectHeading}
            >
              <StepWords step={guide.connect} />
              {/* Always there: what is put into a live region that was there before is what gets announced. */}
              <div aria-live="polite" className="empty:!mt-0">
                {standing && !another && <MarkedLine mark={standing.mark}>{standing.words}</MarkedLine>}
              </div>
              {standing && !another ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="-ml-2.5"
                      onClick={() => {
                        setAnother(true)
                        connectHeading.current?.focus()
                      }}
                    >
                      {folder ? t("Add another folder") : t("Connect another account")}
                    </Button>
                  </div>
                  {notice && (
                    <p role="alert" className="selectable max-w-prose text-body text-amber-200">
                      {notice}
                    </p>
                  )}
                </>
              ) : guide.source === "google" ? (
                <ConnectGoogle labelledBy={`${id}-connect`} onConnected={added} />
              ) : (
                <ConnectSource source={guide.source} labelledBy={`${id}-connect`} named={own.length > 0} onAdded={added} />
              )}
            </GuideStep>
            {guide.source === "google" ? (
              <CalendarStep n={guide.steps.length + 2} guide={guide} connected={connected} />
            ) : (
              <GuideStep n={guide.steps.length + 2} state={marks.choose} title={guide.choose.title} doneWord={t("Done")}>
                <StepWords step={guide.choose} />
                {own.map((account) => (
                  <div key={account.accountId} className="rounded-lg border border-white/[0.08] bg-white/[0.03] p-3">
                    <SourceAccount source={account} now={now} onChanged={onChanged} />
                  </div>
                ))}
              </GuideStep>
            )}
          </ol>
        </Card>
        <div className="flex flex-wrap items-center gap-2">
          <OpenPage open={guide.about} variant="ghost" />
        </div>
      </StepPage>
    </div>
  )
}

/** What a step says to do, a paragraph each. */
function StepWords({ step }: { step: Pick<GuideStepWords, "words"> }) {
  return (
    <>
      {step.words.map((words) => (
        <p key={words} className="selectable max-w-prose text-body text-fg-2">
          {words}
        </p>
      ))}
    </>
  )
}

interface CalendarStepProps {
  n: number
  guide: SourceGuide
  connected: boolean
}

/** The last step of Google's guide: the two switches that use the calendar, which Kuroko reads none of while both are off. */
function CalendarStep({ n, guide, connected }: CalendarStepProps) {
  const stored = useCoreSettings().data?.settings
  const used = stored !== undefined && (stored["meeting.brief"] || stored["meeting.cue"])
  return (
    <GuideStep n={n} state={!connected ? "ahead" : used ? "done" : "current"} title={guide.choose.title} doneWord={t("Done")}>
      <StepWords step={guide.choose} />
      {connected && <SettingsCalendar />}
    </GuideStep>
  )
}
