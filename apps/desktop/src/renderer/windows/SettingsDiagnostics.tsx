import { useCallback, useEffect, useState } from "react"
import { FolderOpen } from "lucide-react"
import type { DoctorCheck } from "@kuroko/protocol"
import type { CaptureStage, CaptureState } from "@shared/capture"
import { t } from "@shared/i18n"
import type { CoreCallReply, DiagnosticsExportReply } from "@shared/ipc"
import type { CoreState, CoreStatus } from "@shared/types"
import { api, log } from "@/lib/api"
import { core, useCoreCall, useCoreStatus } from "@/lib/core"
import { captureStageInWords, channelCountsInWords, coreStateInWords, uptimeInWords } from "@/lib/diagnostics"
import { checkInWords, checksFailureInWords, exportInWords } from "@/lib/doctor"
import { plainError } from "@/lib/errors"
import { useEvent, useRefreshWhileVisible } from "@/lib/hooks"
import { cn } from "@/lib/utils"
import { Dot } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

/** How often a core that is running is asked how it is doing, while the window is in sight. */
const REFRESH_MS = 5_000
/** How often the counts of a capture that is under way are asked for again, while the window is in sight. */
const CAPTURE_REFRESH_MS = 1_000

const STATE_DOTS: Record<CoreState, string> = {
  starting: "bg-sky-400 motion-safe:animate-pulse",
  ready: "bg-emerald-400",
  restarting: "bg-amber-400 motion-safe:animate-pulse",
  failed: "bg-rose-400",
  stopped: "bg-white/40"
}

const CHECK_DOTS: Record<DoctorCheck["status"], string> = {
  ok: "bg-emerald-400",
  warn: "bg-amber-400",
  fail: "bg-rose-400",
  unknown: "bg-white/40"
}

/**
 * What the core is doing: its state in words and, while it runs, what it says of itself. Under it, the core's checks and
 * the shell's as a press last ran them, the diagnostics export and, while audio is captured, what the capture has passed on.
 */
export function SettingsDiagnostics() {
  const status = useCoreStatus()
  const revealLogs = (): void =>
    void api.invoke("logs:reveal").catch((err: unknown) => log("error", "settings", "log folder not shown", plainError(err)))

  return (
    <div className="space-y-8">
      <section aria-labelledby="diagnostics-core" className="space-y-4">
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1 space-y-1.5">
            <h2 id="diagnostics-core" className="text-ui font-medium text-fg-3">
              {t("Core")}
            </h2>
            {status && <StateLine status={status} />}
          </div>
          <Button variant="secondary" size="md" className="shrink-0" onClick={revealLogs}>
            <FolderOpen className="h-3.5 w-3.5" />
            {t("Open the log folder")}
          </Button>
        </div>
        {/* Mounted only while the core runs, so nothing a core said before it went is shown for the one after it. */}
        {status?.state === "ready" && <Health />}
      </section>
      <Checks />
      <Export />
      <Capture />
    </div>
  )
}

function StateLine({ status }: { status: CoreStatus }) {
  const { title, detail } = coreStateInWords(status)
  return (
    <div role="status" className="space-y-1">
      <p className="flex items-center gap-2 text-content font-medium text-fg">
        <Dot className={STATE_DOTS[status.state]} />
        {title}
      </p>
      {detail && <p className="selectable max-w-prose text-body text-fg-2">{detail}</p>}
    </div>
  )
}

/** What a running core says of itself, asked again every few seconds while the window is in sight. */
function Health() {
  const { data, error, reload } = useCoreCall("health", {})
  useRefreshWhileVisible(reload, REFRESH_MS)

  return (
    <>
      {error && (
        <p className="text-body text-amber-200">
          {t("The core did not answer ({code}). Kuroko will ask again in a few seconds.", { code: error.code })}
        </p>
      )}
      {data && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-8 gap-y-2.5 border-t border-white/[0.06] pt-4 text-body">
          <Fact name={t("Version")}>{data.coreVersion}</Fact>
          <Fact name={t("Uptime")}>{uptimeInWords(data.uptimeMs)}</Fact>
          <Fact name={t("Database schema")}>{t("Version {version}", { version: data.schemaVersion })}</Fact>
          <Fact name={t("Search by meaning")}>
            {data.vectorSearch ? t("Available") : t("Not available. Kuroko searches by keywords alone.")}
          </Fact>
          <Fact name={t("Event loop delay")}>
            {t("{p50} ms median, {p99} ms 99th percentile", {
              p50: data.eventLoopDelayMs.p50.toFixed(1),
              p99: data.eventLoopDelayMs.p99.toFixed(1)
            })}
          </Fact>
        </dl>
      )}
    </>
  )
}

/** What a press of the button came to: the core's reply, and the shell's checks, or null where the shell did not run them. */
interface ChecksRun {
  core: CoreCallReply<"doctor.run">
  shell: DoctorCheck[] | null
}

/**
 * The core's checks and the shell's, which a press of the button alone runs: the core's send the speech-to-text key to its
 * provider and each account's credential to its source, so neither showing the section nor a core started again may run them.
 */
function Checks() {
  // For the accounts' labels alone, by which the checks of the accounts are named.
  const sources = useCoreCall("sources.list", {})
  const [run, setRun] = useState<ChecksRun | "checking" | null>(null)
  const checking = run === "checking"
  const ran = checking ? null : run
  const runChecks = async (): Promise<void> => {
    if (checking) return
    setRun("checking")
    // The shell's checks ask no host and need no core, so they are listed after the core's whatever came of those.
    const [coreReply, shellChecks] = await Promise.all([
      core.call("doctor.run", {}),
      api.invoke("doctor:shell").catch((err: unknown): null => {
        log("error", "settings", "shell checks not run", plainError(err))
        return null
      })
    ])
    setRun({ core: coreReply, shell: shellChecks })
  }
  const accounts = new Map(sources.data?.accounts.map(({ accountId, label }): [string, string] => [accountId, label]))
  const failures = [
    ...(ran?.core.ok === false ? [checksFailureInWords(ran.core.error)] : []),
    ...(ran?.shell === null ? [t("The checks of this Mac could not run.")] : [])
  ]
  const checks = [...(ran?.core.ok ? ran.core.result.checks : []), ...(ran?.shell ?? [])]

  return (
    <section aria-labelledby="diagnostics-checks" className="space-y-4">
      <div className="flex items-center gap-4">
        <h2 id="diagnostics-checks" className="min-w-0 flex-1 text-ui font-medium text-fg-3">
          {t("Checks")}
        </h2>
        <Button variant="secondary" size="md" className="shrink-0" disabled={checking} onClick={() => void runChecks()}>
          {t("Run the checks")}
        </Button>
      </div>
      {/* Always there, and without room while empty: what is put into a live region that was there before is what gets announced. */}
      <p
        aria-live="polite"
        className={cn("max-w-prose text-body empty:!mt-0", failures.length > 0 ? "selectable text-amber-200" : "text-fg-3")}
      >
        {checking && t("Checking…")}
        {failures.join(" ")}
      </p>
      {checks.length > 0 && <CheckList checks={checks} accounts={accounts} />}
    </section>
  )
}

/** Each check of a run, the core's in its order and then the shell's: a dot by its status, what it checked, and what it found. */
function CheckList({ checks, accounts }: { checks: DoctorCheck[]; accounts: ReadonlyMap<string, string> }) {
  return (
    <ul className="space-y-2.5 border-t border-white/[0.06] pt-4 text-body">
      {checks.map((check) => {
        const { label, sentence } = checkInWords(check, accounts)
        return (
          <li key={check.id} className="flex items-start gap-3">
            <Dot className={cn("mt-1.5 shrink-0", CHECK_DOTS[check.status])} />
            <span className="w-36 shrink-0 text-fg-3">{label}</span>
            <span className="selectable min-w-0 flex-1 text-fg">{sentence}</span>
          </li>
        )
      })}
    </ul>
  )
}

/** The diagnostics export, which a press writes into the data folder and shows in Finder: nothing sends it anywhere. */
function Export() {
  const [exported, setExported] = useState<DiagnosticsExportReply | "writing" | null>(null)
  const writing = exported === "writing"
  const reply = writing ? null : exported
  const exportDiagnostics = async (): Promise<void> => {
    if (writing) return
    setExported("writing")
    setExported(
      await api.invoke("diagnostics:export").catch((err: unknown): DiagnosticsExportReply => {
        log("error", "settings", "diagnostics not exported", plainError(err))
        return { ok: false, message: t("Kuroko couldn't write the diagnostics zip. Try again.") }
      })
    )
  }

  return (
    <section aria-labelledby="diagnostics-export" className="space-y-4">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <h2 id="diagnostics-export" className="text-ui font-medium text-fg-3">
            {t("Export")}
          </h2>
          <p className="max-w-prose text-body text-fg-2">
            {t(
              "Writes a zip of facts about this Mac and Kuroko, and of both logs with keys, names and long texts taken out, into Kuroko's data folder, and shows it in Finder. It holds no meeting, answer, source text or key, and Kuroko sends it nowhere: read it before you share it."
            )}
          </p>
        </div>
        <Button variant="secondary" size="md" className="shrink-0" disabled={writing} onClick={() => void exportDiagnostics()}>
          {t("Export diagnostics")}
        </Button>
      </div>
      {/* Always there, and without room while empty: what is put into a live region that was there before is what gets announced. */}
      <p
        aria-live="polite"
        className={cn("selectable max-w-prose text-body empty:!mt-0", reply?.ok === false ? "text-amber-200" : "text-fg-3")}
      >
        {writing && t("Writing the zip…")}
        {reply && exportInWords(reply)}
      </p>
    </section>
  )
}

/** The audio capture, shown while one is under way. The shell says when it starts, changes and ends. */
function Capture() {
  const [state, setState] = useState<CaptureState | null>(null)
  const read = useCallback((): void => {
    void api.invoke("capture:state").then(setState, (err: unknown) => log("error", "settings", "capture state not read", plainError(err)))
  }, [])
  useEffect(read, [read])
  useEvent("capture:state", setState)

  if (!state || state.stage === "idle") return null
  return <CaptureCounts stage={state.stage} state={state} refresh={read} />
}

/** What each channel has passed on. A frame is counted and never announced, so the counts are asked for again and again. */
function CaptureCounts({ stage, state, refresh }: { stage: Exclude<CaptureStage, "idle">; state: CaptureState; refresh: () => void }) {
  useRefreshWhileVisible(refresh, CAPTURE_REFRESH_MS)

  return (
    <section aria-labelledby="diagnostics-capture" className="space-y-4">
      <h2 id="diagnostics-capture" className="text-ui font-medium text-fg-3">
        {t("Capture")}
      </h2>
      <dl className="grid grid-cols-[auto_1fr] gap-x-8 gap-y-2.5 text-body">
        <Fact name={t("State")}>{captureStageInWords(stage)}</Fact>
        <Fact name={t("Microphone")}>{channelCountsInWords(state.microphone)}</Fact>
        <Fact name={t("System audio")}>{channelCountsInWords(state.system)}</Fact>
        <Fact name={t("Window restarts")}>{state.restarts}</Fact>
      </dl>
    </section>
  )
}

function Fact({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-fg-3">{name}</dt>
      <dd className="selectable tabular-nums text-fg">{children}</dd>
    </>
  )
}
