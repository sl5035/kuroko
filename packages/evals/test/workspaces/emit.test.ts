import { personRef, type SourceEvent, sourceEventSchema } from "@kuroko/core/events"
import { describe, expect, test } from "vitest"
import { emitWorkspace, type ObjectRef, PEOPLE_FILE, SOURCES, STREAM_FILES, workspaceFiles } from "../../src/workspaces/emit"
import { SMALL_WORLD } from "../../src/workspaces/small"
import type { Happening, MessagePosted } from "../../src/world/timeline"
import { PEOPLE_SOURCES, type PeopleSource, type Question, type World } from "../../src/world/world"
import { happenings, holds, only, searchableText } from "../support"

const EMITTED = emitWorkspace(SMALL_WORLD)
const FILES = workspaceFiles(SMALL_WORLD)
const ALL_EVENTS = SOURCES.flatMap((source) => EMITTED.events[source])
const ANSWERABLE = EMITTED.questions.filter((question) => question.answer !== null)

// The keyword index stems words, so "managing" would answer a search for "manager": no word may even begin like a term.
const UNANSWERABLE_ROOTS = ["budget", "account", "manag"]

/** The object a thing in the world became, by the id the world knows it by. */
function objectOf(worldId: string): ObjectRef {
  const ref = EMITTED.objects.get(worldId)
  if (ref === undefined) throw new Error(`nothing in the world is called ${worldId}`)
  return ref
}

/** Every version of an object, oldest first. */
function versionsOf(ref: ObjectRef): SourceEvent[] {
  return EMITTED.events[ref.source].filter((event) => event.objectId === ref.objectId)
}

function headOf(ref: ObjectRef): SourceEvent {
  return only(versionsOf(ref).slice(-1))
}

/** The payload of every version of an object that carries one, oldest first. */
function payloadsOf(ref: ObjectRef) {
  return versionsOf(ref).flatMap((event) => (event.op === "upsert" ? [event.payload] : []))
}

/** Whether a version says `value` is the case now: in its title or text, or as one of the fields it shows. */
function says(event: SourceEvent, value: string): boolean {
  if (event.op !== "upsert") return false
  return holds(searchableText(event), value) || ("fields" in event.payload && Object.values(event.payload.fields ?? {}).includes(value))
}

/** Whether a version says `earlier` was the case before `now`: in its title or text, or as a change it recorded from one to the other. */
function saysItWas(event: SourceEvent, earlier: string, now: string): boolean {
  if (event.op !== "upsert") return false
  if (holds(searchableText(event), earlier)) return true
  return "changes" in event.payload && event.payload.changes.some((change) => change.from === earlier && change.to === now)
}

function key(event: Pick<SourceEvent, "source" | "objectId">): string {
  return `${event.source} ${event.objectId}`
}

/** A person of the small world as a source names them. */
function refIn(source: PeopleSource, personId: string): string {
  const id = only(SMALL_WORLD.people.filter((person) => person.id === personId)).ids[source]
  if (id === undefined) throw new Error(`${source} has no id for ${personId}`)
  return personRef(source, id)
}

describe("the files of the small world", () => {
  test("are one stream for each source, one for the people, the workspace and its questions", () => {
    expect(Object.keys(FILES).sort()).toEqual([
      "docs.jsonl",
      "github.jsonl",
      "linear.jsonl",
      "meetings.jsonl",
      "people.jsonl",
      "questions.json",
      "slack.jsonl",
      "workspace.json"
    ])
  })

  test.each(SOURCES)("every line of the %s stream is one event that fits the event schema", (source) => {
    const lines = (FILES[STREAM_FILES[source]] ?? "").split("\n")

    expect(lines.pop()).toBe("")
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.map((line) => sourceEventSchema.parse(JSON.parse(line)))).toEqual(EMITTED.events[source])
    expect(EMITTED.events[source].filter((event) => event.source !== source)).toEqual([])
  })

  test("come out byte for byte the same when the world is emitted again", () => {
    const again = workspaceFiles(SMALL_WORLD)

    expect(Object.keys(again)).toEqual(Object.keys(FILES))
    for (const [name, text] of Object.entries(FILES)) expect(Buffer.from(again[name] ?? "").equals(Buffer.from(text)), name).toBe(true)
  })

  test("workspace.json says what the world is, when it runs and who is in it", () => {
    const workspace: unknown = JSON.parse(FILES["workspace.json"] ?? "")

    expect(workspace).toEqual({
      name: "small",
      description: SMALL_WORLD.description,
      start: "2026-10-01T00:00:00.000Z",
      end: "2026-11-06T23:59:59.999Z",
      people: SMALL_WORLD.people
    })
    expect(Object.keys(EMITTED.workspace)).toEqual(["name", "description", "start", "end", "people"])
    // GitHub knows two of them, each by a login of its own.
    expect(EMITTED.workspace.people.map((person) => Object.keys(person).join(" "))).toEqual([
      "id name aliases handle login email ids",
      "id name aliases handle login email ids",
      "id name aliases handle email ids",
      "id name aliases handle email ids",
      "id name aliases handle email ids"
    ])
  })

  test("questions.json holds every question, with its evidence named as objects of the streams", () => {
    const questions: unknown = JSON.parse(FILES["questions.json"] ?? "")

    expect(questions).toEqual(EMITTED.questions)
    expect(EMITTED.questions.map((question) => Object.keys(question))).toEqual(
      SMALL_WORLD.questions.map(() => [
        "id",
        "kind",
        "basis",
        "question",
        "answer",
        "previous",
        "earlier",
        "evidence",
        "previousEvidence",
        "terms"
      ])
    )
    expect(EMITTED.questions.map((question) => question.id)).toEqual(SMALL_WORLD.questions.map((question) => question.id))
  })

  test("the two JSON files are laid out as the formatter lays them out, so formatting the repository leaves them alone", () => {
    expect(FILES["workspace.json"]).toContain('\n      "aliases": ["Sam", "Whit"],\n      "handle": "sam",\n')
    expect(FILES["workspace.json"]).toContain('\n      "email": "sam@tallybrook.example",\n      "ids": {\n        "slack": "U03",\n')
    expect(FILES["questions.json"]).toContain('\n    "evidence": [],\n    "previousEvidence": [],\n    "terms": ["budget"]\n  },\n')
    expect(FILES["questions.json"]).toContain('\n      {\n        "source": "linear",\n        "objectId": "issue:ENG-102"\n      },\n')
    expect(FILES["workspace.json"]?.endsWith("\n  ]\n}\n")).toBe(true)
    expect(FILES["questions.json"]?.endsWith("\n  }\n]\n")).toBe(true)
  })
})

describe("the events of the small world", () => {
  test("number between 40 and 80", () => {
    expect(ALL_EVENTS.length).toBeGreaterThanOrEqual(40)
    expect(ALL_EVENTS.length).toBeLessThanOrEqual(80)
  })

  test("are one for each thing a source saw happen, and one for each line of a meeting", () => {
    const count = (...types: string[]): number => SMALL_WORLD.timeline.filter((happening) => types.includes(happening.type)).length
    const lines = happenings(SMALL_WORLD, "meeting.held").flatMap((meeting) => meeting.lines)

    expect(Object.fromEntries(SOURCES.map((source) => [source, EMITTED.events[source].length]))).toEqual({
      slack: count("message.posted", "message.edited", "message.deleted"),
      linear: count("project.created", "task.created", "task.changed"),
      github: count("pull_request.opened", "pull_request.reviewed", "pull_request.commented", "pull_request.merged"),
      gdrive: count("document.written", "document.edited"),
      meeting: lines.length
    })
  })

  test("name each object by an id that begins with its kind, but for the project, and never use one id for two kinds", () => {
    const otherwise = ALL_EVENTS.filter((event) => !event.objectId.startsWith(`${event.kind}:`))

    expect(otherwise.map((event) => `${event.kind} ${event.objectId}`)).toEqual(["document project:00000000-0000-4000-8000-000000000301"])
    for (const ref of EMITTED.objects.values()) expect(new Set(versionsOf(ref).map((event) => event.kind)).size, ref.objectId).toBe(1)
  })

  test("give every thing in the world an object of its own: within a source no two things share an id", () => {
    const things = [...EMITTED.objects.values()].map(key)

    expect(new Set(things).size).toBe(things.length)
    expect([...new Set(ALL_EVENTS.map(key))].sort()).toEqual([...things].sort())
  })

  test("never report one version of an object twice", () => {
    const versions = [...ALL_EVENTS, ...EMITTED.people].map((event) =>
      JSON.stringify([event.source, event.kind, event.objectId, event.sourceVersion])
    )

    expect(new Set(versions).size).toBe(versions.length)
  })

  test.each(SOURCES)("come in the order the %s source would deliver them", (source) => {
    const times = EMITTED.events[source].map((event) => event.occurredAt)

    expect(times).toEqual([...times].sort())
  })

  test("give each later version of an object a later time and a version that sorts after the one before", () => {
    for (const ref of EMITTED.objects.values()) {
      const times = versionsOf(ref).map((version) => version.occurredAt)
      const names = versionsOf(ref).map((version) => version.sourceVersion)

      expect(times.length, ref.objectId).toBeGreaterThan(0)
      // A list equals its sorted self without repeats only when every entry sorts after the one before.
      expect([times, names], ref.objectId).toEqual([[...new Set(times)].sort(), [...new Set(names)].sort()])
    }
  })

  test("are never dated outside the world's range: not when they happened, were created, or had a field changed", () => {
    const dates = ALL_EVENTS.flatMap((event) => {
      if (event.op !== "upsert") return [event.occurredAt]
      const changed = "changes" in event.payload ? event.payload.changes.map((change) => change.at) : []
      return [event.occurredAt, event.payload.createdAt, ...changed]
    })

    expect(dates.length).toBeGreaterThan(ALL_EVENTS.length)
    expect(dates.filter((date) => date === null || date < SMALL_WORLD.start || date > SMALL_WORLD.end)).toEqual([])
  })

  test("were all read in one backfill, and name whoever did a thing by the id their source has for a person of the world", () => {
    expect(ALL_EVENTS.filter((event) => event.via !== "backfill")).toEqual([])
    expect(PEOPLE_SOURCES).toHaveLength(4)
    for (const source of PEOPLE_SOURCES) {
      const known = SMALL_WORLD.people.flatMap((person) => (person.ids[source] === undefined ? [] : [refIn(source, person.id)]))

      expect(EMITTED.events[source].length, source).toBeGreaterThan(0)
      expect(
        EMITTED.events[source].filter((event) => event.actorRef === null || !known.includes(event.actorRef)),
        source
      ).toEqual([])
    }
  })

  test("name nobody in a meeting, whose channel is the speaker", () => {
    expect(EMITTED.events.meeting).toHaveLength(10)
    expect(EMITTED.events.meeting.filter((event) => event.actorRef !== null)).toEqual([])
  })
})

describe("the people of the small world", () => {
  test("are these fifteen events in this order: each person once for each source that knows them, then the one rename", () => {
    const start = "2026-10-01T00:00:00.000Z"
    const tracker = (digits: string) => `linear:user:00000000-0000-4000-8000-000000000${digits}`
    const said = EMITTED.people.map((event) =>
      event.op === "upsert" && "handle" in event.payload
        ? [
            event.source,
            event.objectId,
            event.occurredAt,
            event.payload.displayName,
            event.payload.handle,
            event.payload.email,
            event.payload.createdAt
          ]
        : undefined
    )

    // GitHub gives a login and nothing more: no full name, no address it vouches for, no day the person joined.
    expect(said).toEqual([
      ["slack", "slack:user:U01", start, "Maya Okafor", "maya", "maya@tallybrook.example", start],
      ["linear", tracker("101"), start, "Maya Okafor", "maya", "maya@tallybrook.example", start],
      ["github", "github:user:4101", start, "mokafor", "mokafor", null, null],
      ["gdrive", "gdrive:user:7001", start, "Maya Okafor", "maya", "maya@tallybrook.example", start],
      ["slack", "slack:user:U02", start, "Theo Brandt", "theo", "theo@tallybrook.example", start],
      ["linear", tracker("102"), start, "Theo Brandt", "theo", "theo@tallybrook.example", start],
      ["github", "github:user:4102", start, "tbrandt", "tbrandt", null, null],
      ["gdrive", "gdrive:user:7002", start, "Theo Brandt", "theo", "theo@tallybrook.example", start],
      ["slack", "slack:user:U03", start, "Sam Whitlock", "sam", "sam@tallybrook.example", start],
      ["linear", tracker("103"), start, "Sam Whitlock", "sam", "sam@tallybrook.example", start],
      ["slack", "slack:user:U04", start, "Ines Calder", "ines", "ines@tallybrook.example", start],
      ["linear", tracker("104"), start, "Ines Calder", "ines", "ines@tallybrook.example", start],
      ["slack", "slack:user:U05", start, "Jonas Reiter", "jonas", "jonas@tallybrook.example", start],
      ["linear", tracker("105"), start, "Jonas Reiter", "jonas", "jonas@tallybrook.example", start],
      ["linear", tracker("103"), "2026-10-26T09:00:00.000Z", "Sam Whitlock", "whit", "sam@tallybrook.example", start]
    ])
  })

  test("every line of their stream is one person's event that fits the event schema, and no other stream holds a person", () => {
    const lines = (FILES[PEOPLE_FILE] ?? "").split("\n")

    expect(lines.pop()).toBe("")
    expect(lines.map((line) => sourceEventSchema.parse(JSON.parse(line)))).toEqual(EMITTED.people)
    expect(ALL_EVENTS.filter((event) => event.kind === "person")).toEqual([])
  })

  test("a person's event is named by the id every other event names them by, is a version named by its time, and names no actor", () => {
    expect(EMITTED.people.filter((event) => event.objectId === refIn("linear", "maya"))).toEqual([
      {
        source: "linear",
        objectId: "linear:user:00000000-0000-4000-8000-000000000101",
        sourceVersion: "2026-10-01T00:00:00.000Z",
        via: "backfill",
        occurredAt: "2026-10-01T00:00:00.000Z",
        actorRef: null,
        visibility: "public",
        kind: "person",
        op: "upsert",
        payload: {
          url: null,
          createdAt: "2026-10-01T00:00:00.000Z",
          displayName: "Maya Okafor",
          handle: "maya",
          email: "maya@tallybrook.example",
          bot: false
        }
      }
    ])
    expect(EMITTED.people).toHaveLength(15)
    for (const event of EMITTED.people) {
      expect(event, `${event.objectId} at ${event.occurredAt}`).toMatchObject({
        sourceVersion: event.occurredAt,
        via: "backfill",
        actorRef: null,
        visibility: "public",
        kind: "person",
        op: "upsert",
        payload: { url: null, bot: false }
      })
    }
  })
})

describe("chat messages", () => {
  test("a message carries where it was posted, who wrote it and a link, under an id made of its channel and its time", () => {
    expect(versionsOf(objectOf("handover"))).toEqual([
      {
        source: "slack",
        objectId: "message:C01/1791626820.000000",
        sourceVersion: "2026-10-10T10:07:00.000Z",
        via: "backfill",
        occurredAt: "2026-10-10T10:07:00.000Z",
        actorRef: "slack:user:U01",
        visibility: "public",
        kind: "message",
        op: "upsert",
        payload: {
          url: "https://slack.example/archives/C01/p1791626820000000",
          createdAt: "2026-10-10T10:07:00.000Z",
          authorName: "Maya Okafor",
          containerId: "C01",
          containerName: "billing-migration",
          parentId: null,
          text: "Theo's got it from here"
        }
      }
    ])
  })

  test("a reply names the message that started its thread, and no other message names a parent", () => {
    for (const posted of happenings(SMALL_WORLD, "message.posted")) {
      const parents = payloadsOf(objectOf(posted.id)).map((payload) => ("parentId" in payload ? payload.parentId : undefined))

      expect(new Set(parents), posted.id).toEqual(new Set([posted.thread === undefined ? null : objectOf(posted.thread).objectId]))
    }
  })

  test("a message is as visible as its channel, and a direct conversation has no name", () => {
    const seen = ALL_EVENTS.flatMap((event) =>
      event.op === "upsert" && "containerName" in event.payload
        ? [`${event.payload.containerId} ${event.payload.containerName} ${event.visibility}`]
        : []
    )

    expect([...new Set(seen)].sort()).toEqual(["C01 billing-migration public", "C02 billing-team public", "D01 null dm"])
  })

  test("the edited message has two versions: what was posted first, then the edit under the same id", () => {
    const edit = only(happenings(SMALL_WORLD, "message.edited"))
    const posted = only(happenings(SMALL_WORLD, "message.posted").filter((message) => message.id === edit.message))
    const versions = versionsOf(objectOf(edit.message))

    expect(versions.map((version) => [version.op, version.occurredAt, version.sourceVersion, searchableText(version)])).toEqual([
      ["upsert", posted.at, posted.at, posted.text],
      ["upsert", edit.at, edit.at, edit.text]
    ])
    expect(versions.map((version) => version.actorRef)).toEqual([refIn("slack", posted.by), refIn("slack", edit.by)])
    expect(payloadsOf(objectOf(edit.message)).map((payload) => payload.createdAt)).toEqual([posted.at, posted.at])
  })

  test("the deleted message is posted and then ends in a tombstone, which carries nothing", () => {
    const deletion = only(happenings(SMALL_WORLD, "message.deleted"))
    const versions = versionsOf(objectOf(deletion.message))

    expect(versions.map((version) => [version.op, version.payload === null])).toEqual([
      ["upsert", false],
      ["tombstone", true]
    ])
    expect(headOf(objectOf(deletion.message))).toMatchObject({
      kind: "message",
      occurredAt: deletion.at,
      sourceVersion: deletion.at,
      actorRef: "slack:user:U03"
    })
  })

  test("nothing else is ever removed", () => {
    expect(ALL_EVENTS.filter((event) => event.op !== "upsert")).toHaveLength(1)
  })
})

describe("tasks", () => {
  test("each version of ENG-101 shows its fields as the tracker shows them, a person by name", () => {
    const fields = payloadsOf(objectOf("ENG-101")).map((payload) => ("fields" in payload ? payload.fields : undefined))

    expect(fields).toEqual([
      { status: "Todo", assignee: "Maya Okafor", dueDate: "2026-11-14" },
      { status: "Todo", assignee: "Theo Brandt", dueDate: "2026-11-14" },
      { status: "In Progress", assignee: "Theo Brandt", dueDate: "2026-11-14" },
      { status: "In Review", assignee: "Theo Brandt", dueDate: "2026-11-14" },
      { status: "In Review", assignee: "Theo Brandt", dueDate: "2026-11-21" }
    ])
  })

  test("each version of a task carries every change the tracker has recorded up to then, with the ids and categories of its two sides", () => {
    const changesOf = (task: string) => payloadsOf(objectOf(task)).map((payload) => ("changes" in payload ? payload.changes : undefined))
    const [maya, theo, sam, ines] = ["101", "102", "103", "104"].map((digits) => `linear:user:00000000-0000-4000-8000-000000000${digits}`)
    const [todo, inProgress, inReview, done] = ["201", "202", "203", "204"].map((digits) => `00000000-0000-4000-8000-000000000${digits}`)
    const started = { from: "Todo", to: "In Progress", fromRef: todo, toRef: inProgress, fromCategory: "todo", toCategory: "started" }
    const migration = [
      {
        field: "assignee",
        from: "Maya Okafor",
        to: "Theo Brandt",
        at: "2026-10-10T10:05:00.000Z",
        actorRef: maya,
        fromRef: maya,
        toRef: theo
      },
      { field: "status", ...started, at: "2026-10-12T09:20:00.000Z", actorRef: theo },
      {
        field: "status",
        from: "In Progress",
        to: "In Review",
        at: "2026-11-03T10:00:00.000Z",
        actorRef: theo,
        fromRef: inProgress,
        toRef: inReview,
        fromCategory: "started",
        toCategory: "started"
      },
      { field: "dueDate", from: "2026-11-14", to: "2026-11-21", at: "2026-11-05T09:10:00.000Z", actorRef: ines }
    ]
    const pdfExport = [
      { field: "status", ...started, at: "2026-10-06T09:15:00.000Z", actorRef: sam },
      {
        field: "status",
        from: "In Progress",
        to: "Done",
        at: "2026-10-30T16:00:00.000Z",
        actorRef: sam,
        fromRef: inProgress,
        toRef: done,
        fromCategory: "started",
        toCategory: "done"
      }
    ]

    expect(changesOf("ENG-101")).toEqual([0, 1, 2, 3, 4].map((count) => migration.slice(0, count)))
    expect(changesOf("ENG-102")).toEqual([0, 1, 2].map((count) => pdfExport.slice(0, count)))
  })

  test("each version of a task names its assignee and its state by the tracker's ids, and its state's category, beside its fields", () => {
    const beside = (task: string) =>
      payloadsOf(objectOf(task)).map((payload) => ("changes" in payload ? [payload.refs, payload.statusCategory] : undefined))
    const [maya, theo, sam] = ["101", "102", "103"].map((digits) => `linear:user:00000000-0000-4000-8000-000000000${digits}`)
    const [todo, inProgress, inReview, done] = ["201", "202", "203", "204"].map((digits) => `00000000-0000-4000-8000-000000000${digits}`)

    expect(beside("ENG-101")).toEqual([
      [{ assignee: [maya], status: todo }, "todo"],
      [{ assignee: [theo], status: todo }, "todo"],
      [{ assignee: [theo], status: inProgress }, "started"],
      [{ assignee: [theo], status: inReview }, "started"],
      [{ assignee: [theo], status: inReview }, "started"]
    ])
    // Its owner never changes, so no change names him: only `refs` says who he is.
    expect(beside("ENG-102")).toEqual([
      [{ assignee: [sam], status: todo }, "todo"],
      [{ assignee: [sam], status: inProgress }, "started"],
      [{ assignee: [sam], status: done }, "done"]
    ])
  })

  test("a change carries the ids of its two sides for an assignee or a status, their categories for a status alone, and its keys in one order", () => {
    const changes = ["ENG-101", "ENG-102"].flatMap((task) =>
      payloadsOf(objectOf(task)).flatMap((payload) => ("changes" in payload ? payload.changes : []))
    )

    expect([...new Set(changes.map((change) => `${change.field}: ${Object.keys(change).join(" ")}`))]).toEqual([
      "assignee: field from to at actorRef fromRef toRef",
      "status: field from to at actorRef fromRef toRef fromCategory toCategory",
      "dueDate: field from to at actorRef"
    ])
  })

  test("each version of a task names whoever created or changed it, by the tracker's id for them", () => {
    const made = (task: string) => versionsOf(objectOf(task)).map((version) => [version.occurredAt, version.actorRef])
    const [maya, theo, sam, ines, jonas] = ["101", "102", "103", "104", "105"].map(
      (digits) => `linear:user:00000000-0000-4000-8000-000000000${digits}`
    )

    expect(made("ENG-101")).toEqual([
      ["2026-10-01T09:30:00.000Z", jonas],
      ["2026-10-10T10:05:00.000Z", maya],
      ["2026-10-12T09:20:00.000Z", theo],
      ["2026-11-03T10:00:00.000Z", theo],
      ["2026-11-05T09:10:00.000Z", ines]
    ])
    expect(made("ENG-102")).toEqual([
      ["2026-10-02T10:00:00.000Z", ines],
      ["2026-10-06T09:15:00.000Z", sam],
      ["2026-10-30T16:00:00.000Z", sam]
    ])
  })

  test("a task keeps its key, title, author and link through every version", () => {
    const kept = payloadsOf(objectOf("ENG-102")).map((payload) => ({
      ...payload,
      fields: undefined,
      changes: undefined,
      refs: undefined,
      statusCategory: undefined
    }))

    expect(kept).toHaveLength(3)
    expect(new Set(kept.map((payload) => JSON.stringify(payload))).size).toBe(1)
    expect(kept[0]).toMatchObject({
      url: "https://linear.example/issue/ENG-102",
      createdAt: "2026-10-02T10:00:00.000Z",
      authorName: "Ines Calder",
      key: "ENG-102",
      title: "Invoice PDF export",
      containerId: null
    })
  })
})

describe("the project", () => {
  test("is a document of the tracker under an id that begins with project, with its state as its one field and that state's category", () => {
    expect(versionsOf(objectOf("billing-migration"))).toEqual([
      {
        source: "linear",
        objectId: "project:00000000-0000-4000-8000-000000000301",
        sourceVersion: "2026-10-01T09:00:00.000Z",
        via: "backfill",
        occurredAt: "2026-10-01T09:00:00.000Z",
        actorRef: "linear:user:00000000-0000-4000-8000-000000000105",
        visibility: "public",
        kind: "document",
        op: "upsert",
        payload: {
          url: "https://linear.example/project/billing-migration",
          createdAt: "2026-10-01T09:00:00.000Z",
          authorName: "Jonas Reiter",
          title: "Billing migration",
          text: "Invoice and payment writes move off the legacy tables and onto the ledger service. First every write goes to both, then the historical invoices are copied into the ledger, then reads switch over. It should not change anything a customer sees.",
          containerId: null,
          fields: { status: "Started" },
          statusCategory: "started"
        }
      }
    ])
  })

  test("says nothing a question asks about: it names no person and no day, and its state is none a task is ever in", () => {
    const project = objectOf("billing-migration")
    const said = searchableText(headOf(project))
    const names = SMALL_WORLD.people.flatMap((person) => [person.name, ...person.name.split(" "), ...person.aliases])
    const { status } = only(happenings(SMALL_WORLD, "project.created"))
    const leanedOn = EMITTED.questions.flatMap((question) => [...question.evidence, ...question.previousEvidence])

    expect(SMALL_WORLD.people).toHaveLength(5)
    expect(names.filter((name) => holds(said, name))).toEqual([])
    expect(said).not.toMatch(/\d/)
    expect(SMALL_WORLD.states).toHaveLength(4)
    expect(SMALL_WORLD.states.map((state) => state.name)).not.toContain(status)
    expect(leanedOn.map(key)).not.toContain(key(project))
  })

  test("is described in words the rest of the workspace holds, so that a search which found nothing before finds nothing now", () => {
    const wordsOf = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? []
    const project = objectOf("billing-migration")
    const page = headOf(project)
    // What was replaced or removed is in no chunk, so of every other thing only its newest version counts.
    const others = [...EMITTED.objects.values()].filter((ref) => key(ref) !== key(project))
    const elsewhere = new Set(others.flatMap((ref) => wordsOf(searchableText(headOf(ref)))))
    const described = page.op === "upsert" && "text" in page.payload ? wordsOf(page.payload.text) : []

    expect(described.length).toBeGreaterThan(30)
    expect(described.filter((word) => !elsewhere.has(word))).toEqual([])
  })
})

describe("the pull request", () => {
  test("is open with its reviewer named, and then merged with that change recorded: its state is called status, as an issue's is", () => {
    const versions = payloadsOf(objectOf("#214")).map((payload) =>
      "changes" in payload ? [payload.fields, payload.changes, payload.statusCategory] : undefined
    )
    const merged = { field: "status", from: "open", to: "merged", at: "2026-11-02T09:45:00.000Z", actorRef: "github:user:4102" }

    expect(versions).toEqual([
      [{ status: "open", reviewer: "Maya Okafor" }, [], "started"],
      [{ status: "merged", reviewer: "Maya Okafor" }, [{ ...merged, fromCategory: "started", toCategory: "done" }], "done"]
    ])
    // GitHub has no id for a state, and nobody is assigned: there is nothing for `refs` or a change's refs to hold.
    expect(JSON.stringify(versionsOf(objectOf("#214")))).not.toMatch(/"refs"|"fromRef"|"toRef"|"state"/)
    expect(versionsOf(objectOf("#214")).map((version) => [version.occurredAt, version.actorRef])).toEqual([
      ["2026-10-27T11:00:00.000Z", "github:user:4102"],
      ["2026-11-02T09:45:00.000Z", "github:user:4102"]
    ])
    expect(headOf(objectOf("#214"))).toMatchObject({
      objectId: "pull_request:tallybrook/ledger-service#214",
      payload: { key: "#214", containerId: "tallybrook/ledger-service", url: "https://github.example/tallybrook/ledger-service/pull/214" }
    })
  })

  test("every review and comment is a comment on it, by the person who wrote it", () => {
    const written = [...happenings(SMALL_WORLD, "pull_request.reviewed"), ...happenings(SMALL_WORLD, "pull_request.commented")]

    expect(written.length).toBeGreaterThan(0)
    for (const comment of written) {
      expect(versionsOf(objectOf(comment.id)), comment.id).toMatchObject([
        {
          objectId: `comment:${comment.id}`,
          kind: "comment",
          actorRef: refIn("github", comment.by),
          payload: { parentId: objectOf("#214").objectId, text: comment.text, createdAt: comment.at }
        }
      ])
    }
  })
})

describe("the document", () => {
  test("names its author on its first line and puts each section under a heading", () => {
    const [first, second] = payloadsOf(objectOf("billing-migration-design")).map((payload) =>
      "text" in payload ? payload.text : undefined
    )

    expect(first?.split("\n\n").filter((_block, index) => index % 2 === 1)).toEqual([
      "## Goal",
      "## Dual-write",
      "## Webhooks",
      "## Backfill",
      "## Cutover"
    ])
    expect(first?.startsWith("Author: Maya Okafor\n\n## Goal\n\nMove invoice and payment writes")).toBe(true)
    expect(second).toBe(first?.replace("one week", "two weeks"))
    expect(second).not.toBe(first)
  })

  test("keeps the author it was written by when someone else edits it", () => {
    const written = payloadsOf(objectOf("billing-migration-design")).map((payload) => [
      "authorName" in payload ? payload.authorName : undefined,
      payload.createdAt
    ])

    expect(versionsOf(objectOf("billing-migration-design")).map((version) => version.actorRef)).toEqual([
      "gdrive:user:7001",
      "gdrive:user:7002"
    ])
    expect(written).toEqual([
      ["Maya Okafor", "2026-10-05T14:00:00.000Z"],
      ["Maya Okafor", "2026-10-05T14:00:00.000Z"]
    ])
  })
})

describe("the transcript", () => {
  test("is one segment for each line, in order, final when the line has been said", () => {
    const meeting = only(happenings(SMALL_WORLD, "meeting.held"))
    const segments = EMITTED.events.meeting.map((event) => (event.op === "upsert" && "seq" in event.payload ? event.payload : undefined))

    expect(segments.map((segment) => [segment?.seq, segment?.startMs, segment?.endMs, segment?.text])).toEqual(
      meeting.lines.map((line, seq) => [seq, line.startMs, line.endMs, line.text])
    )
    expect(EMITTED.events.meeting[5]).toMatchObject({
      objectId: "transcript_segment:billing-sync-2026-11-04/5",
      occurredAt: "2026-11-04T15:00:46.500Z",
      visibility: "private",
      payload: { url: null, createdAt: "2026-11-04T15:00:46.500Z", meetingId: "billing-sync-2026-11-04", meetingTitle: "Billing sync" }
    })
  })

  test("puts the lines of whoever recorded the meeting on the microphone and everyone else's on the system channel", () => {
    const meeting = only(happenings(SMALL_WORLD, "meeting.held"))
    const channels = EMITTED.events.meeting.map((event) =>
      event.op === "upsert" && "channel" in event.payload ? event.payload.channel : ""
    )

    expect(channels).toEqual(meeting.lines.map((line) => (line.speaker === meeting.by ? "microphone" : "system")))
    expect(new Set(channels)).toEqual(new Set(["microphone", "system"]))
  })
})

describe("the questions of the small world", () => {
  test("every piece of evidence, for an answer and for what it replaced, is an object the streams hold", () => {
    for (const question of EMITTED.questions) {
      for (const ref of [...question.evidence, ...question.previousEvidence]) {
        expect(versionsOf(ref).length, `${question.id}: ${ref.objectId}`).toBeGreaterThan(0)
      }
    }
  })

  test("only a changed answer has evidence for what it replaced, and some of them have: none of it is evidence for the answer too", () => {
    const withEarlier = EMITTED.questions.filter((question) => question.previousEvidence.length > 0)

    expect(withEarlier.map((question) => question.kind)).toEqual(withEarlier.map(() => "changed"))
    expect(withEarlier.length).toBeGreaterThanOrEqual(3)
    for (const question of withEarlier) {
      expect(
        question.previousEvidence.filter((ref) => question.evidence.some((current) => key(current) === key(ref))),
        question.id
      ).toEqual([])
    }
  })

  test("the newest version of what is evidence only for a replaced value does not say the answer", () => {
    for (const question of EMITTED.questions) {
      const saying = question.previousEvidence.filter((ref) => says(headOf(ref), question.answer ?? ""))

      expect(saying, question.id).toEqual([])
    }
  })

  test("the newest version of some evidence says the answer, in its text or as a field it shows", () => {
    expect(ANSWERABLE.length).toBeGreaterThanOrEqual(8)
    for (const question of ANSWERABLE) {
      const saying = question.evidence.filter((ref) => says(headOf(ref), question.answer ?? ""))

      expect(saying.length, question.id).toBeGreaterThan(0)
    }
  })

  test("some version of the evidence of a changed answer says what it was before, in its text or as a change it recorded", () => {
    const changed = EMITTED.questions.filter((question) => question.kind === "changed")

    expect(changed.length).toBeGreaterThanOrEqual(4)
    for (const question of changed) {
      const versions = [...question.evidence, ...question.previousEvidence].flatMap(versionsOf)

      expect(
        versions.filter((version) => saysItWas(version, question.previous ?? "", question.answer ?? "")).length,
        question.id
      ).toBeGreaterThan(0)
    }
  })

  test("a fact a source keeps as a field is answered by that field, and what it replaced by the change the source recorded", () => {
    const fields = { owner: "assignee", "due-date": "dueDate", status: "status", "pdf-export-owner": "assignee", reviewer: "reviewer" }

    for (const [id, field] of Object.entries(fields)) {
      const question = only(EMITTED.questions.filter((asked) => asked.id === id))
      const newest = question.evidence.flatMap((ref) => payloadsOf(ref).slice(-1))
      const tracked = only(newest.flatMap((payload) => ("changes" in payload ? [payload] : [])))
      const replaced = tracked.changes.filter((change) => change.field === field).at(-1)?.from

      expect({ shown: tracked.fields[field], replaced: replaced ?? null }, id).toEqual({
        shown: question.answer,
        replaced: question.previous
      })
    }
  })

  test("the terms of an answerable question are all found, as whole words, in the newest version of one piece of its evidence", () => {
    for (const question of ANSWERABLE) {
      const matching = question.evidence.filter((ref) => question.terms.every((term) => holds(searchableText(headOf(ref)), term)))

      expect(question.terms.length, question.id).toBeGreaterThanOrEqual(2)
      expect(matching.length, question.id).toBeGreaterThan(0)
    }
  })

  test("no event holds a word that so much as begins like a term of an unanswerable question", () => {
    const unanswerable = EMITTED.questions.filter((question) => question.kind === "unanswerable")
    const everything = [...ALL_EVENTS, ...EMITTED.people].map((event) => JSON.stringify(event).toLowerCase()).join("\n")

    expect(unanswerable.map((question) => question.terms)).toEqual([["budget"], ["account", "manager"]])
    for (const term of unanswerable.flatMap((question) => question.terms)) {
      expect(
        UNANSWERABLE_ROOTS.filter((root) => term.startsWith(root)),
        term
      ).toHaveLength(1)
    }
    expect(UNANSWERABLE_ROOTS.filter((root) => everything.includes(root))).toEqual([])
    expect(everything).not.toContain("account manager")
  })

  test("every name a person is called by is used somewhere in the text", () => {
    const text = ALL_EVENTS.map(searchableText).join("\n")
    const names = SMALL_WORLD.people.flatMap((person) => person.aliases)

    expect(names.length).toBeGreaterThan(SMALL_WORLD.people.length)
    expect(names.filter((name) => !holds(text, name))).toEqual([])
  })
})

describe("emitting any world", () => {
  const HELLO: MessagePosted = {
    type: "message.posted",
    at: "2026-10-01T09:00:00.000Z",
    by: "ada",
    channel: "C09",
    id: "hello",
    text: "Hello, wombat."
  }
  const TINY: World = {
    name: "tiny",
    description: "One person and one channel.",
    start: "2026-10-01T00:00:00.000Z",
    end: "2026-10-01T23:59:59.999Z",
    // Her handle is not the world's id for her: a generator that wrote the one where the other belongs fails a test.
    people: [
      { id: "ada", name: "Ada Quill", aliases: [], handle: "adaq", email: "ada@quill.example", ids: { slack: "U09", linear: "L09" } }
    ],
    channels: [{ id: "C09", name: "general", visibility: "public" }],
    states: [
      { id: "made-up-todo", name: "Todo", category: "todo" },
      { id: "made-up-started", name: "In Progress", category: "started" }
    ],
    timeline: [HELLO],
    questions: []
  }

  test("gives a world of one message one event, its one person an event for each source that knows them, and every other stream empty", () => {
    const files = workspaceFiles(TINY)

    expect(emitWorkspace(TINY).events.slack).toHaveLength(1)
    expect(files["slack.jsonl"]?.split("\n")).toHaveLength(2)
    expect(emitWorkspace(TINY).people.map((event) => event.objectId)).toEqual(["slack:user:U09", "linear:user:L09"])
    expect(files["people.jsonl"]?.split("\n")).toHaveLength(3)
    expect({ ...files, "slack.jsonl": undefined, "people.jsonl": undefined, "workspace.json": undefined }).toEqual({
      "linear.jsonl": "",
      "github.jsonl": "",
      "docs.jsonl": "",
      "meetings.jsonl": "",
      "questions.json": "[]\n"
    })
  })

  test("says in workspace.json who is in the world as the world has them, each under their own handle and not the world's id for them", () => {
    const workspace: unknown = JSON.parse(workspaceFiles(TINY)["workspace.json"] ?? "")

    expect(workspace).toEqual({ name: "tiny", description: TINY.description, start: TINY.start, end: TINY.end, people: TINY.people })
  })

  const TASK: Happening = {
    type: "task.created",
    at: HELLO.at,
    by: "ada",
    task: "ENG-1",
    title: "Count the wombats",
    description: "A made-up task.",
    status: "Todo",
    assignee: "ada",
    dueDate: "2026-10-20"
  }
  const BROKEN: [what: string, happening: Happening, named: string][] = [
    ["a person", { ...HELLO, by: "nobody" }, 'the person "nobody"'],
    ["a channel", { ...HELLO, channel: "C00" }, 'the channel "C00"'],
    ["a thread", { ...HELLO, thread: "elsewhere" }, 'the message "elsewhere"'],
    [
      "a message to edit",
      { type: "message.edited", at: HELLO.at, by: "ada", message: "elsewhere", text: "Hi." },
      'the message "elsewhere"'
    ],
    ["a message to delete", { type: "message.deleted", at: HELLO.at, by: "ada", message: "elsewhere" }, 'the message "elsewhere"'],
    ["a task to change", { type: "task.changed", at: HELLO.at, by: "ada", task: "ENG-9", field: "status", to: "Done" }, 'the task "ENG-9"'],
    ["a state for a new task", { ...TASK, status: "Blocked" }, 'the state "Blocked"'],
    ["a pull request to merge", { type: "pull_request.merged", at: HELLO.at, by: "ada", number: 9 }, "the pull request 9"],
    ["a document to edit", { type: "document.edited", at: HELLO.at, by: "ada", document: "notes", sections: [] }, 'the document "notes"']
  ]

  test.each(BROKEN)("refuses a timeline that refers to %s the world does not have by then", (_what, happening, named) => {
    expect(() => emitWorkspace({ ...TINY, timeline: [happening] })).toThrow(
      `the world refers to ${named}, which does not exist at that point`
    )
  })

  test("refuses a timeline in which a person does a thing in a source that has no id for them", () => {
    const opened: Happening = {
      type: "pull_request.opened",
      at: HELLO.at,
      by: "ada",
      number: 9,
      repository: "made-up/wombats",
      title: "Count the wombats",
      description: "A made-up pull request.",
      reviewer: "ada"
    }

    expect(() => emitWorkspace({ ...TINY, timeline: [opened] })).toThrow(
      'the world refers to the person "ada" in github, which has no id for them'
    )
    expect(emitWorkspace(TINY).events.slack.map((event) => event.actorRef)).toEqual(["slack:user:U09"])
  })

  test("refuses a question whose evidence is nothing the world has", () => {
    const question: Omit<Question, "evidence"> = {
      id: "q",
      kind: "unchanged",
      basis: "conversation",
      question: "Who said hello?",
      answer: "Ada Quill",
      previous: null,
      earlier: [],
      previousEvidence: [],
      terms: ["hello"]
    }

    expect(() => emitWorkspace({ ...TINY, questions: [{ ...question, evidence: ["elsewhere"] }] })).toThrow('the evidence "elsewhere"')
    expect(() => emitWorkspace({ ...TINY, questions: [{ ...question, evidence: [], previousEvidence: ["elsewhere"] }] })).toThrow(
      'the evidence "elsewhere"'
    )
    expect(
      emitWorkspace({ ...TINY, questions: [{ ...question, evidence: ["hello"], previousEvidence: ["hello"] }] }).questions
    ).toMatchObject([
      {
        id: "q",
        evidence: [{ source: "slack", objectId: "message:C09/1790845200.000000" }],
        previousEvidence: [{ source: "slack", objectId: "message:C09/1790845200.000000" }]
      }
    ])
  })

  const BUDGET: MessagePosted = { ...HELLO, id: "budget", text: "The budget is forty thousand." }
  const LATER = "2026-10-01T10:00:00.000Z"
  const PROJECT: Happening = {
    type: "project.created",
    at: HELLO.at,
    by: "ada",
    id: "wombats",
    trackerId: "P1",
    name: "Wombats",
    description: "A made-up project.",
    status: "Started",
    statusCategory: "started"
  }
  const SAME_MOMENT: [what: string, timeline: Happening[], complaint: string][] = [
    [
      "two messages posted in one channel at one moment",
      [HELLO, BUDGET],
      'the things "hello" and "budget" of the world would be one object, slack message:C09/1790845200.000000'
    ],
    [
      "a task of which two fields change at one moment",
      [
        TASK,
        { type: "task.changed", at: LATER, by: "ada", task: "ENG-1", field: "status", to: "In Progress" },
        { type: "task.changed", at: LATER, by: "ada", task: "ENG-1", field: "dueDate", to: "2026-10-27" }
      ],
      `two events of the world are both the version ${LATER} of linear issue:ENG-1`
    ],
    [
      "a message that is posted and deleted at one moment",
      [HELLO, { type: "message.deleted", at: HELLO.at, by: "ada", message: "hello" }],
      `two events of the world are both the version ${HELLO.at} of slack message:C09/1790845200.000000`
    ],
    [
      "a message that is posted and edited at one moment",
      [HELLO, { type: "message.edited", at: HELLO.at, by: "ada", message: "hello", text: "Hello, numbat." }],
      `two events of the world are both the version ${HELLO.at} of slack message:C09/1790845200.000000`
    ],
    ["two things under one id", [TASK, { ...TASK, at: LATER }], 'the world has two things called "ENG-1"'],
    ["a message under the id of a task", [TASK, { ...HELLO, id: "ENG-1" }], 'the world has two things called "ENG-1"'],
    ["two projects under one id", [PROJECT, { ...PROJECT, at: LATER, trackerId: "P2" }], 'the world has two things called "wombats"'],
    [
      "two projects under one id of the tracker",
      [PROJECT, { ...PROJECT, at: LATER, id: "numbats" }],
      'the things "wombats" and "numbats" of the world would be one object, linear project:P1'
    ]
  ]

  test.each(SAME_MOMENT)("refuses %s: ingest would take the second for the first, and keep only one", (_what, timeline, complaint) => {
    expect(() => emitWorkspace({ ...TINY, timeline })).toThrow(complaint)
  })

  test("takes messages of one moment in two channels, and two changes to a task a moment apart", () => {
    const elsewhere: World = { ...TINY, channels: [...TINY.channels, { id: "C10", name: "random", visibility: "public" }] }
    const apart: Happening[] = [
      TASK,
      { type: "task.changed", at: LATER, by: "ada", task: "ENG-1", field: "status", to: "In Progress" },
      { type: "task.changed", at: "2026-10-01T10:00:00.001Z", by: "ada", task: "ENG-1", field: "dueDate", to: "2026-10-27" }
    ]

    expect(emitWorkspace({ ...elsewhere, timeline: [HELLO, { ...BUDGET, channel: "C10" }] }).events.slack).toHaveLength(2)
    expect(emitWorkspace({ ...TINY, timeline: apart }).events.linear).toHaveLength(3)
  })

  test("refuses a task moved to a state the tracker does not have", () => {
    const moved: Happening = { type: "task.changed", at: LATER, by: "ada", task: "ENG-1", field: "status", to: "Blocked" }

    expect(() => emitWorkspace({ ...TINY, timeline: [TASK, moved] })).toThrow(
      'the world refers to the state "Blocked", which does not exist at that point'
    )
  })

  test("refuses a task assigned to a person the tracker has no id for, when it is created and when it is handed over", () => {
    const bo = { id: "bo", name: "Bo Finch", aliases: [], handle: "bo", email: "bo@quill.example", ids: { slack: "U10" } }
    const handedOver: Happening = { type: "task.changed", at: LATER, by: "ada", task: "ENG-1", field: "assignee", to: "bo" }
    const complaint = 'the world refers to the person "bo" in linear, which has no id for them'

    expect(() => emitWorkspace({ ...TINY, people: [...TINY.people, bo], timeline: [{ ...TASK, assignee: "bo" }] })).toThrow(complaint)
    expect(() => emitWorkspace({ ...TINY, people: [...TINY.people, bo], timeline: [TASK, handedOver] })).toThrow(complaint)
  })

  test("records a hand-over or a moved due date from what the task held just before, whoever made it and whatever the task was created with", () => {
    const people = [
      ...TINY.people,
      { id: "bo", name: "Bo Finch", aliases: [], handle: "bo", email: "bo@quill.example", ids: { linear: "L10" } },
      { id: "cy", name: "Cy Marsh", aliases: [], handle: "cy", email: "cy@quill.example", ids: { linear: "L11" } }
    ]
    const [ada, bo, cy] = ["linear:user:L09", "linear:user:L10", "linear:user:L11"]
    const [second, third, fourth] = ["2026-10-01T11:00:00.000Z", "2026-10-01T12:00:00.000Z", "2026-10-01T13:00:00.000Z"]
    // Whoever hands the task over is on neither side of the hand-over, and each field changes twice: a wrong rule gives another value.
    const timeline: Happening[] = [
      TASK,
      { type: "task.changed", at: LATER, by: "bo", task: "ENG-1", field: "assignee", to: "cy" },
      { type: "task.changed", at: second, by: "ada", task: "ENG-1", field: "assignee", to: "bo" },
      { type: "task.changed", at: third, by: "cy", task: "ENG-1", field: "dueDate", to: "2026-10-27" },
      { type: "task.changed", at: fourth, by: "cy", task: "ENG-1", field: "dueDate", to: "2026-11-03" }
    ]
    const newest = emitWorkspace({ ...TINY, people, timeline }).events.linear.at(-1)

    expect(newest?.op === "upsert" && "changes" in newest.payload ? newest.payload.changes : undefined).toEqual([
      { field: "assignee", from: "Ada Quill", to: "Cy Marsh", at: LATER, actorRef: bo, fromRef: ada, toRef: cy },
      { field: "assignee", from: "Cy Marsh", to: "Bo Finch", at: second, actorRef: ada, fromRef: cy, toRef: bo },
      { field: "dueDate", from: "2026-10-20", to: "2026-10-27", at: third, actorRef: cy },
      { field: "dueDate", from: "2026-10-27", to: "2026-11-03", at: fourth, actorRef: cy }
    ])
  })

  test("names whoever merged a pull request as the actor of the merged version and of the change it records, and whoever opened it as its author", () => {
    const people = [
      { ...only(TINY.people), ids: { github: "9009" } },
      { id: "bo", name: "Bo Finch", aliases: [], handle: "bo", email: "bo@quill.example", ids: { github: "9010" } },
      { id: "cy", name: "Cy Marsh", aliases: [], handle: "cy", email: "cy@quill.example", ids: { github: "9011" } }
    ]
    // Whoever merges it neither opened it nor reviews it: a wrong rule names somebody else.
    const timeline: Happening[] = [
      {
        type: "pull_request.opened",
        at: HELLO.at,
        by: "ada",
        number: 9,
        repository: "made-up/wombats",
        title: "Count the wombats",
        description: "A made-up pull request.",
        reviewer: "bo"
      },
      { type: "pull_request.merged", at: LATER, by: "cy", number: 9 }
    ]
    const versions = emitWorkspace({ ...TINY, people, timeline }).events.github.map((version) =>
      version.op === "upsert" && "changes" in version.payload
        ? [version.actorRef, version.payload.authorName, version.payload.changes]
        : undefined
    )
    const merged = { field: "status", from: "open", to: "merged", at: LATER, actorRef: "github:user:9011" }

    expect(versions).toEqual([
      ["github:user:9009", "Ada Quill", []],
      ["github:user:9011", "Ada Quill", [{ ...merged, fromCategory: "started", toCategory: "done" }]]
    ])
  })

  test("gives a person a later version for each new handle, in the one source that renamed them", () => {
    const renamed = (at: string, handle: string): Happening => ({ type: "person.renamed", at, by: "ada", source: "slack", handle })
    const { people } = emitWorkspace({ ...TINY, timeline: [renamed("2026-10-01T09:00:00.000Z", "quill"), renamed(LATER, "aq")] })

    expect(
      people.map((event) => [
        event.objectId,
        event.sourceVersion,
        event.op === "upsert" && "handle" in event.payload && event.payload.handle
      ])
    ).toEqual([
      ["slack:user:U09", "2026-10-01T00:00:00.000Z", "adaq"],
      ["linear:user:L09", "2026-10-01T00:00:00.000Z", "adaq"],
      ["slack:user:U09", "2026-10-01T09:00:00.000Z", "quill"],
      ["slack:user:U09", LATER, "aq"]
    ])
  })

  test("refuses a rename at the world's first moment, where the person's first version stands, and one in a source that has no id for them", () => {
    const renamed = (at: string, source: PeopleSource): Happening => ({ type: "person.renamed", at, by: "ada", source, handle: "quill" })

    expect(() => emitWorkspace({ ...TINY, timeline: [renamed(TINY.start, "slack")] })).toThrow(
      "two events of the world are both the version 2026-10-01T00:00:00.000Z of slack slack:user:U09"
    )
    expect(() => emitWorkspace({ ...TINY, timeline: [renamed(LATER, "github")] })).toThrow(
      'the world refers to the person "ada" in github, which has no id for them'
    )
  })

  test("names a person on GitHub by a login alone: their own where the world gives one, else their handle, and a new one once GitHub renames them", () => {
    const ada = { ...only(TINY.people), ids: { slack: "U09", github: "9009" } }
    const renamed: Happening = { type: "person.renamed", at: LATER, by: "ada", source: "github", handle: "quill" }
    const said = (world: World) =>
      emitWorkspace(world).people.map((event) =>
        event.op === "upsert" && "handle" in event.payload
          ? [event.objectId, event.payload.displayName, event.payload.handle, event.payload.email, event.payload.createdAt]
          : []
      )

    expect(said({ ...TINY, people: [ada], timeline: [renamed] })).toEqual([
      ["slack:user:U09", "Ada Quill", "adaq", "ada@quill.example", TINY.start],
      ["github:user:9009", "adaq", "adaq", null, null],
      ["github:user:9009", "quill", "quill", null, null]
    ])
    expect(said({ ...TINY, people: [{ ...ada, login: "aquill" }], timeline: [] })).toEqual([
      ["slack:user:U09", "Ada Quill", "adaq", "ada@quill.example", TINY.start],
      ["github:user:9009", "aquill", "aquill", null, null]
    ])
  })

  test("refuses to emit an event the schema refuses, and names the event without repeating what it says", () => {
    const emit = (): unknown => emitWorkspace({ ...TINY, timeline: [{ ...HELLO, at: "2026-10-01" }] })

    expect(emit).toThrow(/^the message event of slack message:C09\/1790812800\.000000 at 2026-10-01 does not fit the event schema$/)
  })

  test("refuses to emit a person whose event the schema refuses, as it refuses any other event", () => {
    const emit = (): unknown => emitWorkspace({ ...TINY, people: [{ ...only(TINY.people), email: "" }] })

    expect(emit).toThrow(/^the person event of slack slack:user:U09 at 2026-10-01T00:00:00\.000Z does not fit the event schema$/)
  })
})
