import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

/** The theme's own type sizes by name, the keys of fontSize in the Tailwind config: the two lists have to agree. */
export const TYPE_SIZES = ["meta", "ui", "body", "content"]

// tailwind-merge takes a size it is not told of for a text colour, and drops the earlier of the two where a size meets a colour.
const twMerge = extendTailwindMerge({ extend: { classGroups: { "font-size": [{ text: TYPE_SIZES }] } } })

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
