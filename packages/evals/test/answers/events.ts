import type { WorkspaceVersion } from "../../src/answers/workspace"

/** What every made-up event carries but its object, its time and its payload. */
function envelope(source: string, objectId: string, at: string) {
  return {
    source,
    objectId,
    sourceVersion: at,
    via: "backfill",
    occurredAt: at,
    actorRef: null,
    visibility: "public",
    op: "upsert"
  } as const
}

/** A version of a made-up design document, saved at `at`. */
export function documentVersion(at: string, text: string, objectId = "document:design-notes"): WorkspaceVersion {
  const payload = {
    url: null,
    createdAt: "2026-08-11T10:57:00.000Z",
    authorName: "Aiko Eastman",
    title: "Design notes",
    text,
    containerId: null
  }
  return { ...envelope("gdrive", objectId, at), kind: "document", payload }
}

/** A made-up chat message, in reply to `parentId` where one is given. */
export function message(at: string, id: string, authorName: string, text: string, parentId: string | null = null): WorkspaceVersion {
  const payload = { url: null, createdAt: at, authorName, containerId: "C01", containerName: "onboarding", parentId, text }
  return { ...envelope("slack", `message:C01/${id}`, at), kind: "message", payload }
}

/** A made-up line said in a meeting. */
export function meetingLine(at: string, seq: number, authorName: string, text: string): WorkspaceVersion {
  const payload = {
    url: null,
    createdAt: at,
    authorName,
    meetingId: "sync-2026-09-15",
    meetingTitle: "Weekly sync",
    seq,
    channel: "system",
    startMs: seq * 5_000,
    endMs: seq * 5_000 + 4_000,
    text
  } as const
  return { ...envelope("meeting", `transcript_segment:sync-2026-09-15/${seq}`, at), kind: "transcript_segment", payload }
}

/** A version of a made-up issue, with the record of changes its tracker kept up to it. */
export function issueVersion(
  at: string,
  fields: Record<string, string>,
  changes: { field: string; from: string; to: string; at: string }[]
) {
  const payload = {
    url: null,
    createdAt: "2026-08-10T09:22:00.000Z",
    authorName: "Dario Novak",
    key: "GROW-742",
    title: "Invitation flow",
    text: "Lets a new customer invite their colleagues.",
    containerId: null,
    fields,
    changes: changes.map((change) => ({ ...change, actorRef: null }))
  }
  return { ...envelope("linear", "issue:GROW-742", at), kind: "issue", payload } satisfies WorkspaceVersion
}

/** A made-up person, as a source knows them. */
export function person(id: string, displayName: string): WorkspaceVersion {
  const payload = { url: null, createdAt: null, displayName, handle: null, email: null, bot: false }
  return { ...envelope("slack", `slack:user:${id}`, "2026-08-01T00:00:00.000Z"), kind: "person", payload }
}
