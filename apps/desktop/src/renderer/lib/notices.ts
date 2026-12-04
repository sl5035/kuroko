/**
 * One capture notice per source, so clearing one never hides another's. Shows lost system audio first:
 * without it nothing the other side says is heard.
 */
export class SourceNotices {
  private readonly notices: Partial<Record<"microphone" | "system", string>> = {}

  constructor(private readonly show: (message: string | null) => void) {}

  set(kind: "microphone" | "system", message: string | null): void {
    if (message) this.notices[kind] = message
    else delete this.notices[kind]
    this.show(this.notices.system ?? this.notices.microphone ?? null)
  }
}
