import { cn } from "@/lib/utils"

/** Pulsing dot used for live indicators. */
export function Dot({ className }: { className?: string }) {
  return <span className={cn("inline-block h-2 w-2 rounded-full", className)} />
}
