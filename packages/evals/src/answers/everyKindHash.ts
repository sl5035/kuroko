import { createHash } from "node:crypto"
import { withinBudget } from "./budget"
import type { Excerpt } from "./evidence"
import { PROMPTED_VERSION_NAMES, VERSIONS, type Version } from "./line"
import { firstWrittenDays, showLineDays, showWide, wideHits, withLineDays } from "./lineDays"
import { showPack, type EvidencePack } from "./pack"
import { answerRequest, SAMPLE, SAMPLE_EXCERPTS, showEvidence, type Shown } from "./prompt"
import { showWorkspace } from "./readAll"
import { personNames, showSameLayout } from "./statements"
import type { WorkspaceVersion } from "./workspace"

const AT = "2000-01-01T00:00:00.000Z"
const LATER = "2000-01-02T00:00:00.000Z"
const QUESTION = "What is the cap on retries?"
const BY = { url: null, createdAt: AT, authorName: "Ada Quill" }
const ISSUE = { ...BY, key: "KEY-1", title: "title", text: "text", containerId: null }
const CHANGE = { field: "status", from: "one", to: "other", at: LATER, actorRef: null }
const SAMPLE_VERSIONS: WorkspaceVersion[] = [
  {
    source: "source",
    objectId: "document",
    occurredAt: AT,
    op: "upsert",
    kind: "document",
    payload: { ...BY, title: "title", text: "The cap on retries is 5.", containerId: null }
  },
  {
    source: "source",
    objectId: "document",
    occurredAt: LATER,
    op: "upsert",
    kind: "document",
    payload: { ...BY, title: "title", text: "The cap on retries is 3.", containerId: null }
  },
  {
    source: "source",
    objectId: "message",
    occurredAt: AT,
    op: "upsert",
    kind: "message",
    payload: { ...BY, containerId: "C1", containerName: "channel", parentId: null, text: "Let's make it 4." }
  },
  {
    source: "meeting",
    objectId: "segment",
    occurredAt: LATER,
    op: "upsert",
    kind: "transcript_segment",
    payload: {
      ...BY,
      meetingId: "meeting",
      meetingTitle: "meeting",
      seq: 0,
      channel: "system",
      startMs: 0,
      endMs: 1,
      text: "Retries stay capped at 4."
    }
  },
  {
    source: "source",
    objectId: "issue:KEY-1",
    occurredAt: AT,
    op: "upsert",
    kind: "issue",
    payload: { ...ISSUE, fields: { status: "one" }, changes: [] }
  },
  {
    source: "source",
    objectId: "issue:KEY-1",
    occurredAt: LATER,
    op: "upsert",
    kind: "issue",
    payload: { ...ISSUE, fields: { status: "other" }, changes: [CHANGE] }
  },
  {
    source: "source",
    objectId: "source:user:1",
    occurredAt: AT,
    op: "upsert",
    kind: "person",
    payload: { url: null, createdAt: null, displayName: "Ada Quill", handle: null, email: null, bot: false }
  }
]
const SAMPLE_DOCUMENT: Excerpt = {
  chunkId: "chunk-3",
  source: "source",
  title: "title › cap",
  ts: LATER,
  text: "The cap on retries is 3.",
  objectIds: ["document"]
}
const SAMPLE_CONVERSATION: Excerpt = {
  chunkId: "chunk-4",
  source: "source",
  title: "#channel: Let's make it 4.",
  ts: AT,
  text: "Ada Quill (2000-01-01 00:00): What cap on retries?\nAda Quill (2000-01-01 00:00): Let's make it 4.",
  objectIds: ["message"]
}
const SAMPLE_PACK: EvidencePack = {
  excerpts: [
    {
      n: 1,
      kind: "hit",
      chunkId: "chunk-1",
      label: "source: source · title: title",
      marks: " · superseded: status of KEY-1 on 2000-01-02",
      text: "text",
      cut: false
    },
    {
      n: 2,
      kind: "item_record",
      chunkId: "chunk-2",
      label: "source: source · record of the issue: KEY-1 title · visibility: public",
      marks: "",
      text: "status: other, from 2000-01-02, holds today",
      cut: false
    },
    {
      n: 3,
      kind: "topic_record",
      chunkId: "chunk-1",
      label: "record of a decision · visibility: public",
      marks: "",
      text: "decision (source), written 2000-01-01, the latest read: cap retries at 3\nproposal (meeting), decided aloud in a meeting on 2000-01-02, not written down yet: let's make it 4",
      cut: false
    }
  ],
  evidence: "",
  dropped: []
}

/** The block a version is shown of the samples, by the renderer of its evidence. */
function sampleBlock(version: Version): Shown {
  const days = firstWrittenDays(SAMPLE_VERSIONS)
  const excerpts = [...SAMPLE_EXCERPTS, SAMPLE_DOCUMENT]
  switch (version.evidence) {
    case "hits":
      return showEvidence(excerpts, [], version)
    case "line-days":
      return showLineDays(excerpts, days)
    case "wide-line-days":
      return showWide(SAMPLE_EXCERPTS, [SAMPLE_DOCUMENT], days)
    case "statements":
      return showSameLayout({
        question: QUESTION,
        excerpts,
        hits: [SAMPLE_DOCUMENT, SAMPLE_CONVERSATION],
        days,
        names: personNames(SAMPLE_VERSIONS)
      })
    case "workspace":
      return showWorkspace(SAMPLE_VERSIONS)
    case "pack":
      return showPack(excerpts, SAMPLE_PACK, [])
    case "wide-pack":
      return showPack(withLineDays(wideHits(SAMPLE_EXCERPTS, [SAMPLE_DOCUMENT]), days), SAMPLE_PACK, [])
    case "deep":
    case "picked":
      return showLineDays(withinBudget(excerpts, days), days)
  }
}

/**
 * A hash of everything the prompts of the versions told every kind of evidence are made of but the evidence and the question
 * themselves: their instructions, the reply format, the caps, each version's row of the table, and how each writes out a sample of
 * every kind of evidence. Beside the hash of the first seven versions' prompts, which it leaves as it was.
 */
export const EVERY_KIND_PROMPT_HASH = createHash("sha256")
  .update(
    JSON.stringify(
      PROMPTED_VERSION_NAMES.filter((version) => VERSIONS[version].instructions === "every-kind").map((version) => {
        const { block } = sampleBlock(VERSIONS[version])
        const cached = VERSIONS[version].evidence === "workspace"
        return [version, VERSIONS[version], answerRequest({ ...SAMPLE, block, instructions: "every-kind", cached })]
      })
    )
  )
  .digest("hex")
