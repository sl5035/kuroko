import type { LucideIcon } from "lucide-react"
import { t } from "@shared/i18n"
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

/** The settings window's sections, one entry each, with the one being shown marked. */
export function SettingsSidebar({ sections, current, onChoose }: SidebarProps) {
  return (
    <nav aria-label={t("Settings")} className="flex w-44 shrink-0 flex-col gap-0.5 border-r border-white/[0.06] bg-white/[0.03] p-2">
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
  )
}
