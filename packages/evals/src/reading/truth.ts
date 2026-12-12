import type { LookAlikeKind, Place, Spoken, Wording } from "../generate/team/plan"
import { headingOf } from "../generate/team/tell"
import type { TeamWorkspace } from "../generate/team/workspace"
import { emitWorkspace, type ObjectRef } from "../workspaces/emit"

/** How a statement words its value: the first statement, or a change in its words, in other words or by reference alone. */
export type StatementWording = "first" | Wording

/** A line the generator told that states a decision's value: the decision's first statement, or one of its changes. */
export interface TrueStatement {
  /** The decision's key, the project's slug and the topic's name. */
  decision: string
  value: string
  place: Place
  wording: StatementWording
  object: ObjectRef
  /** When it was said or written; in the document, the moment of the version that first holds it. */
  at: string
  /** False for a statement of the document that a later edit of it replaced: the core reads a document's last version alone. */
  inLastVersion: boolean
}

/** A later line about a decision that changes nothing: an echo of its old value, a proposal nobody takes up, or a narrower case. */
export interface TrueLookAlike {
  decision: string
  kind: LookAlikeKind
  place: Spoken
  object: ObjectRef
}

/** What the line a claim was read from was, by the generator's truth; undefined for a line that states no decision's value. */
export type ClaimOrigin = { statement: TrueStatement } | { lookAlike: TrueLookAlike } | undefined

/** Where a claim's words stand: in which version of which object, and from which character of its text. */
export interface ClaimPlace {
  source: string
  objectId: string
  occurredAt: string
  quoteStart: number
}

/** What a team workspace's generator knows of the lines that state its decisions and of those that only look as if they did. */
export interface ReadingTruth {
  statements: TrueStatement[]
  lookAlikes: TrueLookAlike[]
  originOf(claim: ClaimPlace): ClaimOrigin
}

const SOURCE_OF_PLACE = { chat: "slack", meeting: "meeting", document: "gdrive" } as const
const HEADING = "\n## "

/**
 * The truth a reading of a team workspace is measured against, from what its generator noted while it told each decision: a claim of a
 * message or a meeting's line is that line's, and one of the document is the statement of the section its quote starts in.
 */
export function readingTruth(team: TeamWorkspace): ReadingTruth {
  const emitted = emitWorkspace(team.world)
  const decisions = new Map(team.plans.flatMap((plan) => plan.decisions.map((decision) => [decision.key, decision])))
  const objectOf = (where: string, place: Place): ObjectRef => {
    const object = emitted.objects.get(where)
    if (object?.source !== SOURCE_OF_PLACE[place]) throw new Error(`the generator noted ${where} in ${place}, but its object is elsewhere`)
    return object
  }
  const statements: TrueStatement[] = []
  const lookAlikes: TrueLookAlike[] = []
  for (const note of team.notes) {
    const decision = decisions.get(note.subject)
    if (decision === undefined) throw new Error(`the generator noted a value of ${note.subject}, which no project decides`)
    if (note.role === "first" || note.role === "change") {
      const told = note.role === "first" ? { ...decision.first, wording: "first" as const } : changeOf(decision.changes, note)
      const { place } = told
      statements.push({
        decision: decision.key,
        value: note.value,
        place,
        wording: told.wording,
        object: objectOf(note.where, place),
        at: note.at,
        inLastVersion: true
      })
    } else if (note.role === "echo" || note.role === "proposal" || note.role === "narrower") {
      const place = decision.lookAlike?.place
      if (place === undefined) throw new Error(`the generator noted a later line of ${note.subject}, whose plan has none`)
      lookAlikes.push({ decision: decision.key, kind: note.role, place, object: objectOf(note.where, place) })
    }
  }
  statements.sort((one, other) => (one.at < other.at ? -1 : one.at > other.at ? 1 : 0))
  const written = statements.filter(({ place }) => place === "document")
  for (const statement of written) {
    statement.inLastVersion = !written.some((later) => later.decision === statement.decision && later.at > statement.at)
  }

  const lines = new Map<string, ClaimOrigin>()
  for (const statement of statements) if (statement.place !== "document") lines.set(keyOf(statement.object), { statement })
  for (const lookAlike of lookAlikes) lines.set(keyOf(lookAlike.object), { lookAlike })
  const texts = new Map(
    emitted.events.gdrive.flatMap((event) =>
      event.kind === "document" && event.payload !== null && "text" in event.payload
        ? [[`${event.objectId} ${event.occurredAt}`, event.payload.text]]
        : []
    )
  )
  const sections = new Map<string, string>()
  for (const plan of team.plans) {
    const document = team.places.get(plan.slug)?.document
    const object = document === undefined ? undefined : emitted.objects.get(document)
    if (object === undefined) throw new Error(`the project ${plan.slug} has no document`)
    for (const decision of plan.decisions) sections.set(`${object.objectId}\n${headingOf(decision.topic.name)}`, decision.key)
  }
  return {
    statements,
    lookAlikes,
    originOf(claim) {
      if (claim.source !== SOURCE_OF_PLACE.document) return lines.get(keyOf(claim))
      const text = texts.get(`${claim.objectId} ${claim.occurredAt}`)
      const heading = text === undefined ? undefined : headingAt(text, claim.quoteStart)
      const decision = heading === undefined ? undefined : sections.get(`${claim.objectId}\n${heading}`)
      // The section holds the value of the decision's latest statement in the document by that version.
      const held = written.findLast(
        (one) => one.decision === decision && one.object.objectId === claim.objectId && one.at <= claim.occurredAt
      )
      return held === undefined ? undefined : { statement: held }
    }
  }
}

/** The change a note states, by its value: no two values of one decision are the same. */
function changeOf(
  changes: readonly { place: Place; wording: Wording; value: string }[],
  note: { subject: string; value: string }
): { place: Place; wording: Wording } {
  const matching = changes.filter(({ value }) => value === note.value)
  const [change] = matching
  if (change === undefined || matching.length > 1) throw new Error(`the plan of ${note.subject} has no one change to ${note.value}`)
  return change
}

/** The heading of the section of a document's text that a character stands in; undefined before the first heading. */
function headingAt(text: string, at: number): string | undefined {
  const start = text.lastIndexOf(HEADING, at)
  if (start < 0) return undefined
  const end = text.indexOf("\n", start + HEADING.length)
  return text.slice(start + HEADING.length, end < 0 ? undefined : end)
}

function keyOf({ source, objectId }: { source: string; objectId: string }): string {
  return `${source} ${objectId}`
}
