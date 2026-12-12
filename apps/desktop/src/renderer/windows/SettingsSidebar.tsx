import { ListChecks, type LucideIcon } from "lucide-react"
import { t } from "@shared/i18n"
import { api, log } from "@/lib/api"
import { plainError } from "@/lib/errors"
import { Button } from "@/components/ui/button"

/** One section of the settings window: its entry in the sidebar, and what the window shows when it is chosen. */
export interface SettingsSection {
  id: string
  label: string
  icon: LucideIcon
  view: React.FC
}

interface SidebarProps {
  sections: SettingsSection[]
  /** The id of the section the window is showing. */
  current: string
  onChoose: (id: string) => void
}

/** The settings window's sections, one entry each, with the one being shown marked, and under them the way to the setup guide. */
export function SettingsSidebar({ sections, current, onChoose }: SidebarProps) {
  const openGuide = (): void =>
    void api.invoke("windows:show-setup").catch((err: unknown) => log("error", "settings", "setup guide not shown", plainError(err)))
  return (
    <div className="flex w-44 shrink-0 flex-col border-r border-white/[0.06] bg-white/[0.03] p-2">
      {/* Room for a button's focus ring, which a list that scrolls would cut off at its edge. */}
      <nav aria-label={t("Settings")} className="scroll -m-px flex min-h-0 flex-1 flex-col gap-0.5 p-px">
        {sections.map(({ id, label, icon: Icon }) => (
          <Button
            key={id}
            variant={id === current ? "secondary" : "ghost"}
            size="md"
            className="w-full justify-start gap-2 rounded-lg px-2.5"
            aria-current={id === current ? "page" : undefined}
            onClick={() => onChoose(id)}
          >
            <Icon className="h-4 w-4" />
            {label}
          </Button>
        ))}
      </nav>
      {/* No section of the window: the guide is a window of its own, which this opens or brings forward. */}
      <Button variant="ghost" size="md" className="mt-0.5 w-full shrink-0 justify-start gap-2 rounded-lg px-2.5" onClick={openGuide}>
        <ListChecks className="h-4 w-4" />
        {t("Setup guide…")}
      </Button>
    </div>
  )
}
