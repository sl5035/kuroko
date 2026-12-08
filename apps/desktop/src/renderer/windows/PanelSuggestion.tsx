import { X } from "lucide-react"
import { t } from "@shared/i18n"
import { Button } from "@/components/ui/button"

/**
 * A chip: what the other side was heard to ask, marked Heard, and that an answer is ready, never the answer. It opens on a click
 * alone, and is no live region: a screen reader would read it out over the meeting.
 */
export function PanelSuggestion({ heard, onOpen, onDismiss }: { heard: string; onOpen: () => void; onDismiss: () => void }) {
  return (
    <div className="mx-3 mt-2 flex animate-fade-in items-center gap-2 rounded-lg bg-white/[0.06] py-1 pl-3 pr-1 ring-1 ring-inset ring-white/[0.08]">
      <p className="line-clamp-2 min-w-0 flex-1 text-body text-fg">
        <span className="mr-1.5 text-meta font-medium text-fg-4">{t("Heard")}</span>
        {heard}
      </p>
      <span className="shrink-0 text-ui font-medium text-emerald-300">{t("Answer ready")}</span>
      <Button variant="secondary" size="sm" className="shrink-0" title={t("Show the answer prepared for this question")} onClick={onOpen}>
        {t("Open")}
      </Button>
      <Button variant="ghost" size="icon-sm" className="shrink-0 text-fg-3" title={t("Dismiss this suggestion")} onClick={onDismiss}>
        <X className="h-3.5 w-3.5" />
      </Button>
    </div>
  )
}
