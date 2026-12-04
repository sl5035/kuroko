import { cn } from "@/lib/utils"

interface ToggleProps {
  checked: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
  label?: string
}

/** A switch small enough for the panel's header row. */
export function Toggle({ checked, onChange, disabled, label }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex shrink-0 items-center rounded-full border transition-colors disabled:opacity-40",
        "h-4 w-7",
        // Neutral when on: the accent is kept for what is live.
        checked ? "border-transparent bg-white/85" : "border-white/20 bg-white/10"
      )}
    >
      <span
        className={cn(
          "inline-block rounded-full shadow transition-transform",
          checked ? "bg-[#111215]" : "bg-white",
          checked ? "h-2.5 w-2.5 translate-x-3.5" : "h-2.5 w-2.5 translate-x-0.5"
        )}
      />
    </button>
  )
}
