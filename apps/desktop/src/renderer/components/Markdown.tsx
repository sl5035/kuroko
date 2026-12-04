import { useMemo, useRef } from "react"
import { markdownBlocks, renderMarkdown } from "@/lib/markdown"
import { cn } from "@/lib/utils"

export function Markdown({ text, className }: { text: string; className?: string }) {
  // Finished parts of a streaming reply come from the cache; only the part still growing is rendered again.
  const cache = useRef(new Map<string, string>())
  const html = useMemo(() => {
    const next = new Map<string, string>()
    const parts = markdownBlocks(text).map((block) => {
      const rendered = cache.current.get(block) ?? renderMarkdown(block)
      next.set(block, rendered)
      return rendered
    })
    cache.current = next
    return parts.join("")
  }, [text])
  return <div className={cn("md selectable text-content text-fg", className)} dangerouslySetInnerHTML={{ __html: html }} />
}
