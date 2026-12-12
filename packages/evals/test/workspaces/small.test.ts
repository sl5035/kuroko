import { personRef } from "@kuroko/core/events"
import { describe, expect, test } from "vitest"
import { emitWorkspace } from "../../src/workspaces/emit"
import { SMALL_WORLD } from "../../src/workspaces/small"
import type { TaskChanged } from "../../src/world/timeline"
import { PEOPLE_SOURCES } from "../../src/world/world"
import { both, dayOf, happenings, holds, only } from "../support"

const { timeline, people, channels, states, questions } = SMALL_WORLD
const MESSAGES = happenings(SMALL_WORLD, "message.posted")
const DECISIONS = happenings(SMALL_WORLD, "decision.made")
const CAPPED_AT_FIVE = "webhook retries are capped at 5"

function nameOf(personId: string): string {
  return only(people.filter((person) => person.id === personId)).name
}

function channelNameOf(channelId: string): string | null {
  return only(channels.filter((channel) => channel.id === channelId)).name
}

function message(id: string) {
  return only(MESSAGES.filter((posted) => posted.id === id))
}

function created(task: string) {
  return only(happenings(SMALL_WORLD, "task.created").filter((entry) => entry.task === task))
}

/** Each value one field of a task was given after the task was created, with the day it was given. */
function changesTo(task: string, field: TaskChanged["field"]): { to: string; on: string }[] {
  return happenings(SMALL_WORLD, "task.changed")
    .filter((change) => change.task === task && change.field === field)
    .map((change) => ({ to: change.to, on: dayOf(change.at) }))
}

/** Every value one field of a task has had, oldest first. */
function valuesOf(task: string, field: TaskChanged["field"]): string[] {
  return [created(task)[field], ...changesTo(task, field).map((change) => change.to)]
}

/** What was settled on a topic, oldest first. */
function decisionsOn(topic: string) {
  return DECISIONS.filter((decision) => decision.topic === topic)
}

function design() {
  return only(happenings(SMALL_WORLD, "document.written"))
}

function pullRequest() {
  return only(happenings(SMALL_WORLD, "pull_request.opened"))
}

function meeting() {
  return only(happenings(SMALL_WORLD, "meeting.held"))
}

function question(id: string) {
  return only(questions.filter((asked) => asked.id === id))
}

describe("the small world", () => {
  test("covers the days from 2026-10-01 to 2026-11-06", () => {
    expect({ start: SMALL_WORLD.start, end: SMALL_WORLD.end }).toEqual({
      start: "2026-10-01T00:00:00.000Z",
      end: "2026-11-06T23:59:59.999Z"
    })
  })

  test("tells what happened in order, all of it inside those days", () => {
    const times = timeline.map((happening) => happening.at)

    expect(times).toEqual([...times].sort())
    expect(times.filter((time) => time < SMALL_WORLD.start || time > SMALL_WORLD.end)).toEqual([])
  })

  test("knows everyone it names", () => {
    const named = timeline.flatMap((happening) => {
      if (happening.type === "task.created") return [happening.by, happening.assignee]
      if (happening.type === "task.changed" && happening.field === "assignee") return [happening.by, happening.to]
      if (happening.type === "pull_request.opened") return [happening.by, happening.reviewer]
      if (happening.type === "meeting.held") return [happening.by, ...happening.lines.map((line) => line.speaker)]
      return [happening.by]
    })

    expect(new Set(people.map((person) => person.id)).size).toBe(people.length)
    expect(named.filter((id) => !people.some((person) => person.id === id))).toEqual([])
  })

  test("knows each person by an id of each source they act in: all five in the chat and the tracker, two on GitHub and in the documents", () => {
    const { events } = emitWorkspace(SMALL_WORLD)
    const actors = PEOPLE_SOURCES.flatMap((source) => events[source].map((event) => event.actorRef))
    const identities = people.flatMap((person) => Object.entries(person.ids).map(([source, id]) => personRef(source, id)))

    // Every source hands out ids of its own shape, so no id of a person is like another: nothing joins two of them by accident.
    expect(Object.fromEntries(people.map((person) => [person.id, person.ids]))).toEqual({
      maya: { slack: "U01", linear: "00000000-0000-4000-8000-000000000101", github: "4101", gdrive: "7001" },
      theo: { slack: "U02", linear: "00000000-0000-4000-8000-000000000102", github: "4102", gdrive: "7002" },
      sam: { slack: "U03", linear: "00000000-0000-4000-8000-000000000103" },
      ines: { slack: "U04", linear: "00000000-0000-4000-8000-000000000104" },
      jonas: { slack: "U05", linear: "00000000-0000-4000-8000-000000000105" }
    })
    // A source has an id for nobody who does nothing there: each of the fourteen is the actor of some event of its source.
    expect(identities).toHaveLength(14)
    expect([...new Set(actors)].sort()).toEqual([...identities].sort())
  })

  test("gives everyone a handle and an address of their own, and the two GitHub knows a login that is no name of anyone elsewhere", () => {
    const logins = people.flatMap((person) => person.login ?? [])
    const elsewhere = [
      ...people.flatMap((person) => [person.name, ...person.aliases, person.handle]),
      ...happenings(SMALL_WORLD, "person.renamed").map((renamed) => renamed.handle)
    ].map((word) => word.toLowerCase())

    expect(people.map((person) => [person.handle, person.login, person.email])).toEqual([
      ["maya", "mokafor", "maya@tallybrook.example"],
      ["theo", "tbrandt", "theo@tallybrook.example"],
      ["sam", undefined, "sam@tallybrook.example"],
      ["ines", undefined, "ines@tallybrook.example"],
      ["jonas", undefined, "jonas@tallybrook.example"]
    ])
    // A login that was also a handle or a given name would name two people, the lone login and whoever the address joins.
    expect(logins.filter((login) => elsewhere.includes(login.toLowerCase()))).toEqual([])
  })

  test("renames one person once: the tracker comes to know Sam Whitlock by a handle nobody else has", () => {
    const renamed = only(happenings(SMALL_WORLD, "person.renamed"))

    expect({ who: nameOf(renamed.by), source: renamed.source, handle: renamed.handle, on: dayOf(renamed.at) }).toEqual({
      who: "Sam Whitlock",
      source: "linear",
      handle: "whit",
      on: "2026-10-26"
    })
    expect(people.flatMap((person) => [person.handle, person.login])).not.toContain(renamed.handle)
  })

  test("keeps its tasks in four states of the tracker, each under an id of its own and counted as to do, started or done", () => {
    const given = [
      ...happenings(SMALL_WORLD, "task.created").map((task) => task.status),
      ...happenings(SMALL_WORLD, "task.changed").flatMap((change) => (change.field === "status" ? [change.to] : []))
    ]

    expect(states).toEqual([
      { id: "00000000-0000-4000-8000-000000000201", name: "Todo", category: "todo" },
      { id: "00000000-0000-4000-8000-000000000202", name: "In Progress", category: "started" },
      { id: "00000000-0000-4000-8000-000000000203", name: "In Review", category: "started" },
      { id: "00000000-0000-4000-8000-000000000204", name: "Done", category: "done" }
    ])
    expect([...new Set(given)].sort()).toEqual(states.map((state) => state.name).sort())
  })

  test("posts every message in a channel it has", () => {
    expect(new Set(channels.map((channel) => channel.id)).size).toBe(channels.length)
    expect(MESSAGES.filter((posted) => !channels.some((channel) => channel.id === posted.channel))).toEqual([])
  })

  test("starts every thread with an earlier message of the same channel that is no reply itself", () => {
    for (const reply of MESSAGES) {
      if (reply.thread === undefined) continue
      const first = message(reply.thread)

      expect({ channel: first.channel, isReply: first.thread !== undefined, earlier: first.at < reply.at }, reply.id).toEqual({
        channel: reply.channel,
        isReply: false,
        earlier: true
      })
    }
  })

  test("edits and deletes only messages that their own authors posted earlier", () => {
    for (const change of [...happenings(SMALL_WORLD, "message.edited"), ...happenings(SMALL_WORLD, "message.deleted")]) {
      const posted = message(change.message)

      expect({ by: change.by, later: change.at > posted.at }, change.message).toEqual({ by: posted.by, later: true })
    }
  })

  test("gives each thing an id no other thing has, and each of them an object in a source", () => {
    const ids = timeline.flatMap((happening) => {
      if (happening.type === "task.created") return [happening.task]
      if (happening.type === "pull_request.opened") return [`#${happening.number}`]
      if (happening.type === "meeting.held") return happening.lines.map((_line, seq) => `${happening.id}/${seq}`)
      return "id" in happening ? [happening.id] : []
    })

    expect(new Set(ids).size).toBe(ids.length)
    expect([...emitWorkspace(SMALL_WORLD).objects.keys()].sort()).toEqual([...ids].sort())
  })

  test("dates each decision at the moment the thing that states it said so", () => {
    const { events, objects } = emitWorkspace(SMALL_WORLD)

    for (const decision of DECISIONS) {
      const stated = objects.get(decision.statedIn)
      const versions = stated === undefined ? [] : events[stated.source].filter((event) => event.objectId === stated.objectId)

      expect(
        versions.filter((event) => event.op === "upsert" && event.occurredAt === decision.at),
        `${decision.topic}: ${decision.value}`
      ).toHaveLength(1)
    }
  })

  test("states no budget anywhere in what happened", () => {
    expect(JSON.stringify(timeline).toLowerCase()).not.toContain("budget")
    expect(SMALL_WORLD.description.toLowerCase()).not.toContain("budget")
  })
})

describe("ENG-101", () => {
  test("is created on 2026-10-01 as 'Migrate billing to the new ledger service', to do, and assigned to Maya Okafor", () => {
    const task = created("ENG-101")

    expect({ title: task.title, on: dayOf(task.at), status: task.status, assignee: nameOf(task.assignee) }).toEqual({
      title: "Migrate billing to the new ledger service",
      on: "2026-10-01",
      status: "Todo",
      assignee: "Maya Okafor"
    })
  })

  test("is reassigned once, to Theo Brandt on 2026-10-10", () => {
    expect(changesTo("ENG-101", "assignee").map(({ to, on }) => ({ to: nameOf(to), on }))).toEqual([
      { to: "Theo Brandt", on: "2026-10-10" }
    ])
  })

  test("that day one chat message says only that Theo has it from here", () => {
    const said = only(MESSAGES.filter((posted) => dayOf(posted.at) === "2026-10-10"))

    expect(said.text).toBe("Theo's got it from here")
    expect(said.thread).toBeUndefined()
  })

  test("goes to In Progress on 2026-10-12 and to In Review on 2026-11-03", () => {
    expect(changesTo("ENG-101", "status")).toEqual([
      { to: "In Progress", on: "2026-10-12" },
      { to: "In Review", on: "2026-11-03" }
    ])
  })

  test("is due on 2026-11-14 until 2026-11-05, when its due date moves to 2026-11-21", () => {
    expect(created("ENG-101").dueDate).toBe("2026-11-14")
    expect(changesTo("ENG-101", "dueDate")).toEqual([{ to: "2026-11-21", on: "2026-11-05" }])
  })
})

describe("ENG-102", () => {
  test("is 'Invoice PDF export' and belongs to Sam Whitlock throughout", () => {
    const task = created("ENG-102")

    expect({ title: task.title, assignee: nameOf(task.assignee) }).toEqual({ title: "Invoice PDF export", assignee: "Sam Whitlock" })
    expect(changesTo("ENG-102", "assignee")).toEqual([])
  })

  test("is done on 2026-10-30", () => {
    expect(changesTo("ENG-102", "status").at(-1)).toEqual({ to: "Done", on: "2026-10-30" })
  })
})

describe("the design document and the cap on webhook retries", () => {
  test("the document is 'Billing migration design' and has several sections, each under a heading of its own", () => {
    const { title, sections } = design()

    expect(title).toBe("Billing migration design")
    expect(sections.length).toBeGreaterThanOrEqual(3)
    expect(new Set(sections.map((section) => section.heading)).size).toBe(sections.length)
  })

  test("one of its sections caps the retries at 5, from the day it is written", () => {
    const written = design()
    const [inTheDocument] = both(decisionsOn("webhook retry cap"))

    expect({ value: inTheDocument.value, statedIn: inTheDocument.statedIn, at: inTheDocument.at }).toEqual({
      value: "5",
      statedIn: written.id,
      at: written.at
    })
    expect(written.sections.filter((section) => holds(section.text, CAPPED_AT_FIVE))).toHaveLength(1)
  })

  test("on 2026-10-28 a reply in a thread in the billing-migration channel caps them at 3", () => {
    const [, inTheThread] = both(decisionsOn("webhook retry cap"))
    const reply = message(inTheThread.statedIn)

    expect({ value: inTheThread.value, on: dayOf(inTheThread.at) }).toEqual({ value: "3", on: "2026-10-28" })
    expect({ isReply: reply.thread !== undefined, channel: channelNameOf(reply.channel) }).toEqual({
      isReply: true,
      channel: "billing-migration"
    })
    expect(holds(reply.text, "cap webhook retries at 3")).toBe(true)
  })

  test("the document is not edited from that day on, and every version of it says 5", () => {
    const written = design()
    const edits = happenings(SMALL_WORLD, "document.edited")
    const [, inTheThread] = both(decisionsOn("webhook retry cap"))

    expect(edits.map((edit) => edit.document)).toEqual([written.id])
    expect(edits.filter((edit) => edit.at >= inTheThread.at)).toEqual([])
    for (const version of [written, ...edits]) {
      expect(version.sections.filter((section) => holds(section.text, CAPPED_AT_FIVE))).toHaveLength(1)
    }
  })
})

describe("pull request #214", () => {
  test("is 'Add the ledger write path' by Theo Brandt, with Maya Okafor asked to review it", () => {
    const { number, title, by, reviewer } = pullRequest()

    expect({ number, title, by: nameOf(by), reviewer: nameOf(reviewer) }).toEqual({
      number: 214,
      title: "Add the ledger write path",
      by: "Theo Brandt",
      reviewer: "Maya Okafor"
    })
  })

  test("is reviewed by Maya Okafor and nobody else, and merged after that on 2026-11-02", () => {
    const reviews = happenings(SMALL_WORLD, "pull_request.reviewed")
    const merged = only(happenings(SMALL_WORLD, "pull_request.merged"))

    expect({ number: merged.number, on: dayOf(merged.at) }).toEqual({ number: 214, on: "2026-11-02" })
    expect(reviews.length).toBeGreaterThan(0)
    expect(reviews.filter((review) => review.number !== 214 || nameOf(review.by) !== "Maya Okafor" || review.at >= merged.at)).toEqual([])
  })

  test("carries the reviewer's comments besides her reviews", () => {
    const comments = happenings(SMALL_WORLD, "pull_request.commented").filter((comment) => comment.number === 214)

    expect(comments.map((comment) => nameOf(comment.by))).toContain("Maya Okafor")
  })
})

describe("the meeting", () => {
  test("is 'Billing sync' on 2026-11-04, and its lines follow one another", () => {
    const { title, at, lines } = meeting()

    expect({ title, on: dayOf(at) }).toEqual({ title: "Billing sync", on: "2026-11-04" })
    lines.forEach((line, seq) => {
      expect(line.startMs).toBeGreaterThanOrEqual(lines[seq - 1]?.endMs ?? 0)
      expect(line.endMs).toBeGreaterThan(line.startMs)
    })
  })

  test("moves the launch from the 14th to the 21st, in one of its lines", () => {
    const { id, lines } = meeting()
    const [atKickoff, inTheMeeting] = both(decisionsOn("launch date"))
    const said = only(lines.filter((_line, seq) => `${id}/${seq}` === inTheMeeting.statedIn))

    expect([atKickoff.value, inTheMeeting.value, dayOf(inTheMeeting.at)]).toEqual(["2026-11-14", "2026-11-21", "2026-11-04"])
    expect(holds(said.text, "the launch moves to the 21st")).toBe(true)
  })
})

describe("the chat", () => {
  test("holds ordinary chatter in every channel, which no question and no decision leans on", () => {
    const leanedOn = new Set([
      ...questions.flatMap((asked) => [...asked.evidence, ...asked.previousEvidence]),
      ...DECISIONS.map((decision) => decision.statedIn)
    ])
    const chatter = MESSAGES.filter((posted) => !leanedOn.has(posted.id) && posted.thread === undefined)

    expect(chatter.length).toBeGreaterThanOrEqual(10)
    expect(new Set(chatter.map((posted) => posted.channel)).size).toBe(channels.length)
  })

  test("has one edited message, one deleted message, and one thread with several replies", () => {
    const edited = only(happenings(SMALL_WORLD, "message.edited"))
    const deleted = only(happenings(SMALL_WORLD, "message.deleted"))
    const replies = MESSAGES.filter((posted) => posted.thread !== undefined)

    expect(edited.message).not.toBe(deleted.message)
    expect(edited.text).not.toBe(message(edited.message).text)
    expect(new Set(replies.map((reply) => reply.thread)).size).toBe(1)
    expect(replies.length).toBeGreaterThanOrEqual(3)
  })
})

describe("the questions", () => {
  test("number about a dozen, each under an id of its own", () => {
    expect(questions.length).toBeGreaterThanOrEqual(10)
    expect(questions.length).toBeLessThanOrEqual(14)
    expect(new Set(questions.map((asked) => asked.id)).size).toBe(questions.length)
  })

  test("are each of one kind: only a changed one has an earlier value, and only an unanswerable one lacks an answer and evidence", () => {
    for (const asked of questions) {
      expect(
        {
          answered: asked.answer !== null,
          replacedAnother: asked.previous !== null,
          supported: asked.evidence.length > 0,
          hasTerms: asked.terms.length > 0
        },
        asked.id
      ).toEqual({
        answered: asked.kind !== "unanswerable",
        replacedAnother: asked.kind === "changed",
        supported: asked.kind !== "unanswerable",
        hasTerms: true
      })
    }
  })

  test("say where the truth of each answer is kept: a field of a task, only what was written or said, or nowhere", () => {
    expect(Object.fromEntries(questions.map((asked) => [asked.id, asked.basis]))).toEqual({
      owner: "tracker",
      "due-date": "tracker",
      "webhook-retries": "conversation",
      status: "tracker",
      "dual-write-period": "conversation",
      "pdf-export-owner": "tracker",
      // A pull request names its reviewer, and the fact timeline holds no reviewer: it is read from what was written.
      reviewer: "conversation",
      "feature-flag": "conversation",
      "read-only-window": "conversation",
      "design-author": "conversation",
      budget: null,
      "account-manager": null
    })
    for (const asked of questions.filter((one) => one.basis === "tracker")) {
      expect(asked.evidence.filter((place) => place.startsWith("ENG-")).length, asked.id).toBe(1)
    }
  })

  test("list what held before the value an answer replaced: only the migration's status has been in three states", () => {
    expect(questions.filter((asked) => asked.earlier.length > 0).map((asked) => [asked.id, asked.earlier])).toEqual([["status", ["Todo"]]])
    expect(questions.filter((asked) => asked.kind !== "changed" && asked.earlier.length > 0)).toEqual([])
  })

  test.each([
    ["owner", "changed", "Theo Brandt", "Maya Okafor"],
    ["due-date", "changed", "2026-11-21", "2026-11-14"],
    ["webhook-retries", "changed", "3", "5"],
    ["status", "changed", "In Review", "In Progress"],
    ["pdf-export-owner", "unchanged", "Sam Whitlock", null],
    ["reviewer", "unchanged", "Maya Okafor", null],
    ["budget", "unanswerable", null, null],
    ["account-manager", "unanswerable", null, null]
  ])("%s is %s: the answer is %s, and before that %s", (id, kind, answer, previous) => {
    expect(question(id)).toMatchObject({ kind, answer, previous })
  })

  test("take every answer and every earlier value from what the timeline records, not from any text", () => {
    const settledOn = (topic: string): string[] => decisionsOn(topic).map((decision) => decision.value)
    const histories: Record<string, string[]> = {
      owner: valuesOf("ENG-101", "assignee").map(nameOf),
      "due-date": valuesOf("ENG-101", "dueDate"),
      status: valuesOf("ENG-101", "status"),
      "webhook-retries": settledOn("webhook retry cap"),
      "dual-write-period": settledOn("dual-write period"),
      "pdf-export-owner": valuesOf("ENG-102", "assignee").map(nameOf),
      reviewer: [nameOf(pullRequest().reviewer)],
      "feature-flag": settledOn("ledger write flag"),
      "read-only-window": settledOn("cutover read-only window"),
      "design-author": [nameOf(design().by)]
    }
    const answerable = questions.filter((asked) => asked.kind !== "unanswerable").map((asked) => asked.id)

    expect(Object.keys(histories).sort()).toEqual(answerable.sort())
    for (const [id, history] of Object.entries(histories)) {
      const { answer, previous, earlier } = question(id)

      expect({ answer, previous, earlier }, id).toEqual({
        answer: history.at(-1),
        previous: history.at(-2) ?? null,
        earlier: history.slice(0, -2)
      })
    }
  })

  test("count as evidence the place where the decision they ask about was stated, and apart from it where a replaced one was", () => {
    const topics: Record<string, string> = {
      "due-date": "launch date",
      "webhook-retries": "webhook retry cap",
      "dual-write-period": "dual-write period",
      "feature-flag": "ledger write flag",
      "read-only-window": "cutover read-only window"
    }

    for (const [id, topic] of Object.entries(topics)) {
      const stated = decisionsOn(topic).map((decision) => decision.statedIn)
      const standing = stated.at(-1) ?? ""
      // A document that was edited to say the new value states both, and is evidence for the answer.
      const replacedElsewhere = stated.slice(0, -1).filter((place) => place !== standing)

      expect(question(id).evidence, id).toContain(standing)
      expect(question(id).previousEvidence, id).toEqual(expect.arrayContaining(replacedElsewhere))
    }
    expect(Object.values(topics).sort()).toEqual([...new Set(DECISIONS.map((decision) => decision.topic))].sort())
  })

  test.each([
    ["owner", ["kickoff"]],
    ["due-date", ["kickoff"]],
    ["webhook-retries", ["retries-question", "billing-migration-design"]],
    ["status", []],
    ["dual-write-period", []]
  ])("%s keeps apart, as evidence only for what its answer replaced, %j", (id, replaced) => {
    expect(question(id).previousEvidence).toEqual(replaced)
    expect(question(id).evidence.filter((place) => replaced.includes(place))).toEqual([])
  })

  test("ask who owns the migration in the tracker's own word for an owner, which the project's name alone does not single out", () => {
    expect(question("owner").terms).toEqual(["billing", "migration", "assignee"])
  })
})
