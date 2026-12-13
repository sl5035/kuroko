import { useEffect, useRef, useState } from "react"
import { ExternalLink } from "lucide-react"
import { t } from "@shared/i18n"
import type { SetupStep } from "@shared/setup"
import { api, log } from "@/lib/api"
import { plainError } from "@/lib/errors"
import type { GuideLink } from "@/lib/setup"
import type { SetupState } from "@/lib/setupState"
import { Button, type ButtonProps } from "@/components/ui/button"

/** What every page of the guide is given. */
export interface SetupStepProps {
  setup: SetupState
  /** Shows another step. */
  go: (step: SetupStep) => void
  /** Records that the guide was finished or skipped, which closes it. */
  finish: () => void
}

interface OpenPageProps extends Pick<ButtonProps, "variant" | "size"> {
  open: GuideLink
  /** Called once the page was opened. */
  onOpened?: () => void
}

/**
 * A button that opens a page outside the app. It names the page, and the shell holds the address. In a row that wraps,
 * what went wrong takes a line of its own under the row.
 */
export function OpenPage({ open, variant = "secondary", size = "md", onOpened }: OpenPageProps) {
  const [failed, setFailed] = useState(false)
  const press = async (): Promise<void> => {
    setFailed(false)
    const opened = await api.invoke("setup:open", open.link).catch((err: unknown): boolean => {
      log("error", "setup", "page not opened", plainError(err))
      return false
    })
    setFailed(!opened)
    if (opened) onOpened?.()
  }
  return (
    <>
      <Button variant={variant} size={size} onClick={() => void press()}>
        {open.label}
        <ExternalLink aria-hidden className="h-3.5 w-3.5 opacity-70" />
      </Button>
      {failed && (
        <p role="alert" className="selectable basis-full text-body text-amber-200">
          {t("Kuroko couldn't open that page. Try again.")}
        </p>
      )}
    </>
  )
}

interface StepPageProps {
  title: string
  /** What the page says first, a paragraph each. */
  intro: readonly string[]
  children?: React.ReactNode
}

/** A page of the guide: its title, which takes the focus as the page is shown so that a screen reader says it, and what it says first. */
export function StepPage({ title, intro, children }: StepPageProps) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus()
  }, [])
  return (
    <div className="animate-fade-in space-y-5">
      <header className="space-y-2">
        <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold tracking-tight text-white outline-none">
          {title}
        </h1>
        {intro.map((words) => (
          <p key={words} className="max-w-prose text-body text-fg-2">
            {words}
          </p>
        ))}
      </header>
      {children}
    </div>
  )
}

/** A word beside a heading that says the thing under it can wait. */
export function OptionalTag() {
  return <span className="rounded-full border border-white/[0.12] px-2 py-px text-meta font-medium text-fg-3">{t("Optional")}</span>
}
