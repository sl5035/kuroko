import { cn } from "@/lib/utils"

/** The look of a field that text is typed or a choice is made in: an input, a select or a text area. Its size is the field's own. */
export const FIELD_LOOK =
  "rounded-md border border-white/[0.12] bg-white/5 px-2.5 text-body text-white placeholder:text-fg-4 focus:border-accent/70 focus:outline-none"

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
