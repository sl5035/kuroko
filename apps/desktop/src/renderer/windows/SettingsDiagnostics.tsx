import { FolderOpen } from "lucide-react"
import { t } from "@shared/i18n"
import type { CoreState, CoreStatus } from "@shared/types"
import { api, log } from "@/lib/api"
import { useCoreCall, useCoreStatus } from "@/lib/core"
import { coreStateInWords, uptimeInWords } from "@/lib/diagnostics"
import { plainError } from "@/lib/errors"
import { useRefreshWhileVisible } from "@/lib/hooks"
import { Dot } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

/** How often a core that is running is asked how it is doing, while the window is in sight. */
const REFRESH_MS = 5_000

const STATE_DOTS: Record<CoreState, string> = {
  starting: "bg-sky-400 motion-safe:animate-pulse",
  ready: "bg-emerald-400",
  restarting: "bg-amber-400 motion-safe:animate-pulse",
  failed: "bg-rose-400",
  stopped: "bg-white/40"
}

/** What the core is doing: its state in words and, while it runs, what it says of itself. */
export function SettingsDiagnostics() {
  const status = useCoreStatus()
  const revealLogs = (): void =>
    void api.invoke("logs:reveal").catch((err: unknown) => log("error", "settings", "log folder not shown", plainError(err)))

  return (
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

function Fact({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-fg-3">{name}</dt>
      <dd className="selectable tabular-nums text-fg">{children}</dd>
    </>
  )
}
