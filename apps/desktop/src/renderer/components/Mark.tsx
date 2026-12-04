import { cn } from "@/lib/utils"

/** Kuroko's mark: a lowercase k whose leg is the accent. Round-capped strokes on a 24-unit grid. */
export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" strokeLinecap="round" strokeWidth={2.6} aria-hidden className={cn("shrink-0", className)}>
      <path d="M7 3.5v17M7 14.5l8.5-6.5" stroke="currentColor" />
      <path d="M10.6 11.8l5.4 8.7" className="stroke-accent" />
    </svg>
  )
}
