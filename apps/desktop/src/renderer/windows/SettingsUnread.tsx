import { t } from "@shared/i18n"
import type { Unread } from "@/lib/unread"
import { Button } from "@/components/ui/button"

interface UnreadProps {
  /** What there is to say of the call the section made; null when there is nothing. */
  unread: Unread | null
  /** Makes the call again. Offered for a call that failed: one the core is away for is made again by itself. */
  retry: () => void
}

/** What a section says of what it asked the core for: that it is being read, that the core is not running, or what went wrong. */
export function SettingsUnread({ unread, retry }: UnreadProps) {
  if (unread === null) return null
  if (unread.kind === "loading") return <p className="text-body text-fg-3">{unread.words}</p>
  return (
    <div className="space-y-3">
      <p className="max-w-prose text-body text-amber-200">{unread.words}</p>
      {unread.kind === "failed" && (
        <Button variant="secondary" size="md" onClick={retry}>
          {t("Try again")}
        </Button>
      )}
    </div>
  )
}
