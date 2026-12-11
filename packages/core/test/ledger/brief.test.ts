import { describe, expect, expectTypeOf, test } from "vitest"
import {
  buildBrief,
  descriptionNames,
  LONGEST_BRIEF_TEXT,
  LONGEST_TITLE_NAME,
  MOST_BRIEF_LINKS,
  MOST_BRIEF_PEOPLE,
  MOST_TITLE_WORDS,
  type BriefLink,
  type BriefPerson,
  type MeetingBrief
} from "../../src/ledger/brief"
import type { SourceEvent } from "../../src/connectors/contract"
import { entityIdOf } from "../../src/ledger/ids"
import { addAlias, resolveName } from "../../src/store/aliases"
import type { CalendarAttendeeRow, StoredCalendarEvent } from "../../src/store/calendar"
import { insertClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { upsertEntity, type EntityType } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { subjectFacts } from "../../src/store/facts"
import { peopleWithAddress, readPrincipal } from "../../src/store/people"
import { foundTopic, keepQuestions } from "../../src/store/topics"
import { trackedBench, upToDateOn } from "../answer/support"
import { ACCOUNT, append, at, document, issue, numberFourteen, person, removal } from "../ingest/support"
import { sampleBench } from "../server/support"
import { said } from "./support"

// Made up: every event, person, address and title.

/** What the sample workspace calls its issues, its pull request, its project and its repository now. */
const ENG_101: BriefLink = { type: "issue", label: "ENG-101", title: "Migrate billing to the new ledger service" }
const ENG_102: BriefLink = { type: "issue", label: "ENG-102", title: "Invoice PDF export" }
const PULL_214: BriefLink = { type: "pull_request", label: "#214", title: "Add the ledger write path" }
const BILLING_MIGRATION: BriefLink = { type: "project", label: "Billing migration", title: null }
const LEDGER_SERVICE: BriefLink = { type: "repository", label: "tallybrook/ledger-service", title: null }
/** The sample workspace's design document, a live object. */
const DESIGN_DOCUMENT = { accountId: ACCOUNT, source: "gdrive", objectId: "document:billing-migration-design" }
/** The Google account whose calendar holds every meeting here. */
const CALENDAR_ACCOUNT = "made-up-calendar"

/** A meeting's row as the calendar's table keeps it: nobody invited and nothing said, unless given. */
function meeting(rest: Partial<StoredCalendarEvent> = {}): StoredCalendarEvent {
  return {
    accountId: CALENDAR_ACCOUNT,
    fetchedAt: "2026-12-07T14:55:00.000Z",
    eventId: "evt-sync",
    startsAt: "2026-12-07T15:00:00.000Z",
    endsAt: "2026-12-07T15:30:00.000Z",
    title: "",
    description: "",
    organizer: null,
    attendees: [],
    conferenceUrl: null,
    link: null,
    updatedAt: null,
    ...rest
  }
}

/** Someone invited who said yes, by an address in lower case as the calendar's rows hold it, and the name the invitation gives. */
function invited(email: string, name: string | null, rest: Partial<CalendarAttendeeRow> = {}): CalendarAttendeeRow {
  return { email, name, self: false, response: "accepted", optional: false, organizer: false, ...rest }
}

/** What the brief links to of a meeting with this title and description, on the sample workspace with these events too. */
async function linksOf(title: string, description = "", events: SourceEvent[] = []): Promise<BriefLink[]> {
  const bench = await sampleBench()
  append(bench, events)
  return buildBrief(bench.db, meeting({ title, description })).links
}

/** A project of the tracker with this title, as its own event. */
function project(id: string, title: string): SourceEvent {
  return document(`project:${id}`, { title }, { source: "linear" })
}

/** An issue of the tracker with this key, called by the key's own words. */
function keyed(key: string): SourceEvent {
  return issue(`issue-${key}`, { key, title: `The work of ${key}` })
}

/** The one person an address belongs to. */
function personWith(db: Db, address: string): string {
  const [found, ...more] = peopleWithAddress(db, address)
  if (found === undefined || more.length > 0) throw new Error(`${address} is not one person's address`)
  return found
}

/** Gives a thing of another type than the four a brief links to this name: a topic is no object, the others the sample's design. */
function nameAs(db: Db, type: EntityType, label: string): void {
  const id = `${type}-named`
  const object = type === "topic" ? { accountId: null, source: null, objectId: null } : DESIGN_DOCUMENT
  upsertEntity(db, { id, type, ...object, label, createdAt: at(0) })
  addAlias(db, { targetKind: "entity", targetId: id, alias: label, kind: "title" })
}

/** Founds a topic on a decision a model read from a message, with the question it was read with: the topic's one name. */
function decidedOn(db: Db, question: string): void {
  const topic = "topic-decided"
  foundTopic(db, { id: topic, createdAt: at(0) })
  const object = { accountId: ACCOUNT, source: "slack", objectId: "message:decided" }
  const claim = said({ value: "3", at: at(0), tier: 2, kind: "text", key: { subjectId: topic, predicate: "decision" }, object })
  insertClaim(db, claim)
  keepQuestions(db, [{ claimId: claim.id, question, names: true }])
}

/** Words of a title that name nothing, as many as asked. */
function filler(count: number): string[] {
  return Array.from({ length: count }, (_value, index) => `word${index}`)
}

describe("the people a brief names", () => {
  test("are those invited who did not decline, in order, each named as the key terms name the one person of the address", async () => {
    const { db } = await sampleBench()

    const brief = buildBrief(
      db,
      meeting({
        attendees: [
          invited("maya@tallybrook.example", "maya.okafor"),
          invited("pat@quill.example", "Pat Quill", { response: "needsAction" }),
          invited("theo@tallybrook.example", "Theo", { response: "declined" }),
          invited("room-less@quill.example", null, { response: "tentative" }),
          invited("ines@tallybrook.example", null)
        ]
      })
    )

    expect(brief.people).toEqual([
      { name: "Maya Okafor", self: false },
      { name: "Pat Quill", self: false },
      { name: "Ines Calder", self: false }
    ])
    expect(brief.others).toBe(1)
  })

  test("mark the user, whom the calendar says it is or whom the user said is them", async () => {
    const { db } = await sampleBench()
    db.run("UPDATE principal SET is_self = 1 WHERE id = ?", personWith(db, "theo@tallybrook.example"))

    const brief = buildBrief(
      db,
      meeting({
        attendees: [
          invited("pat@quill.example", "Pat Quill", { self: true }),
          invited("theo@tallybrook.example", null),
          invited("maya@tallybrook.example", null)
        ]
      })
    )

    expect(brief.people).toEqual<BriefPerson[]>([
      { name: "Pat Quill", self: true },
      { name: "Theo Brandt", self: true },
      { name: "Maya Okafor", self: false }
    ])
  })

  test("keep the invitation's name for a person only a login names, and count one the invitation names neither", async () => {
    const bench = await sampleBench()
    append(bench, [person("pquill", { displayName: "pquill", handle: "pquill", email: "pat@quill.example" })])

    const login = readPrincipal(bench.db, personWith(bench.db, "pat@quill.example"))?.displayName
    const named = buildBrief(bench.db, meeting({ attendees: [invited("pat@quill.example", "Pat Quill")] }))
    const unnamed = buildBrief(bench.db, meeting({ attendees: [invited("pat@quill.example", null)] }))

    expect(login).toBe("pquill")
    expect(named).toMatchObject({ people: [{ name: "Pat Quill", self: false }], others: 0 })
    expect(unnamed).toMatchObject({ people: [], others: 1 })
  })

  test.each([
    ["deleted", "tombstone"],
    ["out of sight", "absent"]
  ] as const)("keep the invitation's name for a person whose only identity's own entry is %s", async (_said, op) => {
    const bench = await sampleBench()
    const priya = person("priya", { displayName: "Priya Raman", handle: "priya", email: "priya@quill.example" })
    append(bench, [priya])
    const attendees = [invited("priya@quill.example", "P. Raman")]

    expect(buildBrief(bench.db, meeting({ attendees })).people).toEqual([{ name: "Priya Raman", self: false }])

    append(bench, [removal(op, priya, at(1))])

    expect(buildBrief(bench.db, meeting({ attendees })).people).toEqual([{ name: "P. Raman", self: false }])
  })

  test("keep the invitation's name for an address two people share", async () => {
    const bench = await sampleBench()
    append(bench, [
      person("pat-1", { displayName: "Pat Quill", handle: "pat", email: "team-pat@quill.example" }),
      person("pat-2", { displayName: "Patrick Quill", handle: "patrick", email: "patrick@quill.example" })
    ])
    // Ingest joins one address's identities into one person; the store can still hold two people under it.
    bench.db.run("UPDATE identity SET email_norm = 'team-pat@quill.example' WHERE email_norm = 'patrick@quill.example'")

    expect(peopleWithAddress(bench.db, "team-pat@quill.example")).toHaveLength(2)
    expect(buildBrief(bench.db, meeting({ attendees: [invited("team-pat@quill.example", "The Quills")] })).people).toEqual([
      { name: "The Quills", self: false }
    ])
  })

  test.each([
    [MOST_BRIEF_PEOPLE + 1, MOST_BRIEF_PEOPLE, 1],
    [MOST_BRIEF_PEOPLE, MOST_BRIEF_PEOPLE, 0]
  ])("are, of %i named, the first %i, and the rest counted: %i", async (count, named, others) => {
    const { db } = await sampleBench()
    const attendees = Array.from({ length: count }, (_value, index) => invited(`guest${index}@quill.example`, `Guest ${index}`))

    const brief = buildBrief(db, meeting({ attendees }))

    expect(MOST_BRIEF_PEOPLE).toBe(20)
    expect(brief.people.map(({ name }) => name)).toEqual(attendees.slice(0, named).map(({ name }) => name))
    expect(brief.others).toBe(others)
  })
})

describe("the things a brief links to", () => {
  test("are an issue, a project or a repository the title names, the issue with its title", async () => {
    expect(await linksOf("ENG-101 review")).toEqual([ENG_101])
    expect(await linksOf("Billing migration sync")).toEqual([BILLING_MIGRATION])
    expect(await linksOf("ledger-service standup")).toEqual([LEDGER_SERVICE])
  })

  test("are an issue a Linear address of the description holds and a pull request a GitHub address names", async () => {
    const linear = "Agenda: https://linear.app/tallybrook/issue/ENG-102/invoice-pdf-export"
    const github = "Review https://github.com/tallybrook/ledger-service/pull/214 first."

    expect(await linksOf("Sync", linear)).toEqual([ENG_102])
    expect(await linksOf("Sync", github)).toEqual([PULL_214])
    expect(await linksOf("ENG-101 review", `${github}\n${linear}`)).toEqual([ENG_101, ENG_102, PULL_214])
  })

  test("are each thing once, in the order the title, the description's keys and its addresses name them", async () => {
    const description = "https://github.com/tallybrook/ledger-service/pull/214 ENG-101 ENG-102 ENG-101"

    expect(await linksOf("ENG-101 and #214, ledger service", description)).toEqual([ENG_101, PULL_214, LEDGER_SERVICE, ENG_102])
  })

  test("are each given with the object it was read from, in their order, after the event's own: a repository's is the one its name makes", async () => {
    const bench = await sampleBench()
    const description = "https://github.com/tallybrook/ledger-service/pull/214 ENG-101 ENG-102"

    const brief = buildBrief(bench.db, meeting({ title: "ENG-101 and #214, ledger service", description }))

    expect(brief.links).toEqual([ENG_101, PULL_214, LEDGER_SERVICE, ENG_102])
    expect(brief.objects).toEqual([
      { accountId: CALENDAR_ACCOUNT, source: "google", objectId: "evt-sync" },
      { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-101" },
      { accountId: ACCOUNT, source: "github", objectId: "pull_request:tallybrook/ledger-service#214" },
      { accountId: ACCOUNT, source: "github", objectId: "repository:tallybrook/ledger-service" },
      { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-102" }
    ])
  })

  test("are none for a person, a word that names nothing, or a name two projects share", async () => {
    const twins = [project("cutover-1", "Ledger cutover"), project("cutover-2", "Ledger cutover")]

    expect(await linksOf("Maya sync")).toEqual([])
    expect(await linksOf("Ledger cutover", "", twins)).toEqual([])
  })

  test.each(["document", "channel", "topic"] as const)("are none for a %s the title names alone", async (type) => {
    const { db } = await sampleBench()
    nameAs(db, type, "Billing migration design")

    expect(resolveName(db, "Billing migration design")).toEqual([expect.objectContaining({ kind: "entity", type })])
    expect(buildBrief(db, meeting({ title: "Billing migration design review" })).links).toEqual([BILLING_MIGRATION])
  })

  test("are none for a topic a question of three words names alone", async () => {
    const { db } = await sampleBench()
    decidedOn(db, "Webhook retry cap?")

    expect(resolveName(db, "Webhook retry cap")).toEqual([{ kind: "entity", entityId: "topic-decided", type: "topic" }])
    expect(buildBrief(db, meeting({ title: "Webhook retry cap" })).links).toEqual([])
  })

  test("are none for a project whose title a topic's question names too: the name names two things", async () => {
    const { db } = await sampleBench()
    const before = buildBrief(db, meeting({ title: "Billing migration sync" })).links

    decidedOn(db, "Billing migration?")

    expect(before).toEqual([BILLING_MIGRATION])
    expect(resolveName(db, "Billing migration")).toHaveLength(2)
    expect(buildBrief(db, meeting({ title: "Billing migration sync" })).links).toEqual([])
  })

  test("are, of a key the description holds, an issue or a pull request alone", async () => {
    // A project's title can be written as a key would be; the description's keys are looked up for items only.
    expect(await linksOf("Sync", "ENG-777", [project("named-as-key", "ENG-777")])).toEqual([])
    expect(await linksOf("ENG-777 sync", "", [project("named-as-key", "ENG-777")])).toEqual([
      { type: "project", label: "ENG-777", title: null }
    ])
  })

  test.each([
    ["deleted", "tombstone"],
    ["out of sight", "absent"]
  ] as const)("are none for an issue that is %s, and none for a repository whose only item is", async (_said, op) => {
    const bench = await sampleBench()
    const gone = keyed("ENG-777")
    const fourteen = numberFourteen("pull_request", 0, { containerId: "tallybrook/web-portal" })
    append(bench, [gone, fourteen])
    const brief = (): BriefLink[] => buildBrief(bench.db, meeting({ title: "ENG-777 web-portal" })).links

    expect(brief()).toEqual([
      { type: "issue", label: "ENG-777", title: "The work of ENG-777" },
      { type: "repository", label: "tallybrook/web-portal", title: null }
    ])

    append(bench, [removal(op, gone, at(1)), removal(op, fourteen, at(1))])

    expect(brief()).toEqual([])
  })

  test.each([
    [MOST_BRIEF_LINKS, MOST_BRIEF_LINKS],
    [MOST_BRIEF_LINKS + 1, MOST_BRIEF_LINKS]
  ])("are, of %i the description names, the first %i", async (count, linked) => {
    const keys = Array.from({ length: count }, (_value, index) => `OPS-${index + 1}`)

    const links = await linksOf("Sync", keys.join(", "), keys.map(keyed))

    expect(MOST_BRIEF_LINKS).toBe(10)
    expect(links.map(({ label }) => label)).toEqual(keys.slice(0, linked))
  })

  test("are named by a run of at most four words of the title", async () => {
    const four = project("four", "Quarterly ledger audit plan")
    const five = project("five", "Northwind invoice export cleanup work")

    expect(LONGEST_TITLE_NAME).toBe(4)
    expect(await linksOf("Quarterly ledger audit plan review", "", [four])).toEqual([
      { type: "project", label: "Quarterly ledger audit plan", title: null }
    ])
    expect(await linksOf("Northwind invoice export cleanup work review", "", [five])).toEqual([])
  })

  test("are named, of the runs that start at the same word of the title, shortest first", async () => {
    const longer = project("northwind-invoice", "Northwind invoice")
    const shorter = project("northwind", "Northwind")

    expect(await linksOf("Northwind invoice sync", "", [longer, shorter])).toEqual([
      { type: "project", label: "Northwind", title: null },
      { type: "project", label: "Northwind invoice", title: null }
    ])
  })

  test("are named by the first thirty words of the title, as names are folded", async () => {
    const northwind = project("northwind", "Northwind")

    expect(MOST_TITLE_WORDS).toBe(30)
    expect(await linksOf([...filler(29), "Northwind"].join(" "), "", [northwind])).toEqual([
      { type: "project", label: "Northwind", title: null }
    ])
    expect(await linksOf([...filler(30), "Northwind"].join(" "), "", [northwind])).toEqual([])
    // Folded, "ENG-101" is two words.
    expect(await linksOf([...filler(28), "ENG-101"].join(" "))).toEqual([ENG_101])
    expect(await linksOf([...filler(29), "ENG-101"].join(" "))).toEqual([])
  })
})

describe("the keys and addresses a description names", () => {
  test("are a key of a prefix of one to ten capitals and digits and of one to seven digits", () => {
    expect(descriptionNames("A-1 ABCDEFGHIJ-1 ABCDEFGHIJK-1 ENG-1234567 ENG-12345678 eng-5 E2E-9").keys).toEqual([
      "A-1",
      "ABCDEFGHIJ-1",
      "ENG-1234567",
      "E2E-9"
    ])
  })

  test("are a GitHub issue or pull request of an owner of 1 to 39 characters, a name of 1 to 100 and 1 to 9 digits", () => {
    const address = (owner: string, name: string, number: string, kind = "pull"): string =>
      `https://github.com/${owner}/${name}/${kind}/${number}`

    expect(
      descriptionNames(
        [
          address("o".repeat(39), "ledger", "1"),
          address("o".repeat(40), "ledger", "2"),
          address("tallybrook", "n".repeat(100), "3", "issues"),
          address("tallybrook", "n".repeat(101), "4"),
          address("tallybrook", "ledger.service_2", "123456789"),
          address("tallybrook", "ledger", "1234567890")
        ].join("\n")
      ).githubItems
    ).toEqual([
      { repository: `${"o".repeat(39)}/ledger`, key: "#1" },
      { repository: `tallybrook/${"n".repeat(100)}`, key: "#3" },
      { repository: "tallybrook/ledger.service_2", key: "#123456789" }
    ])
  })

  test("are each once, in the order they first come, and a Linear address gives its key", () => {
    const names = descriptionNames(
      [
        "https://linear.app/tallybrook/issue/ENG-102/invoice-pdf-export",
        "ENG-101, then ENG-102 again and ENG-101.",
        "https://github.com/tallybrook/ledger-service/pull/214",
        "https://github.com/tallybrook/ledger-service/issues/88",
        "https://github.com/tallybrook/ledger-service/pull/214#discussion"
      ].join("\n")
    )

    expect(names).toEqual({
      keys: ["ENG-102", "ENG-101"],
      githubItems: [
        { repository: "tallybrook/ledger-service", key: "#214" },
        { repository: "tallybrook/ledger-service", key: "#88" }
      ]
    })
    expect(descriptionNames("")).toEqual({ keys: [], githubItems: [] })
  })
})

describe("the text a brief gives", () => {
  test("is the title on one line, cut to its longest in code points, and never splits a character", async () => {
    const { db } = await sampleBench()
    const titled = (title: string): string => buildBrief(db, meeting({ title })).title

    expect(LONGEST_BRIEF_TEXT).toBe(120)
    expect(titled("x".repeat(121))).toBe("x".repeat(120))
    expect(titled("x".repeat(120))).toBe("x".repeat(120))
    expect(titled(`${"x".repeat(119)}🙂🙂`)).toBe(`${"x".repeat(119)}🙂`)
    expect(titled(`${"x".repeat(120)}🙂`)).toBe("x".repeat(120))
    expect(titled("  Billing\n\tsync \r\n now  ")).toBe("Billing sync now")
    expect(titled("")).toBe("")
  })

  test("is each person's name and each thing's label and title on one line, cut the same", async () => {
    const bench = await sampleBench()
    append(bench, [
      issue("issue-long", { key: "OPS-1", title: `Spread\nover\tlines ${"y".repeat(130)}` }),
      project("long", `Cold\nstorage\tplan ${"w".repeat(130)}`)
    ])

    const brief = buildBrief(
      bench.db,
      meeting({
        title: `Cold storage plan ${"w".repeat(130)}`,
        description: "OPS-1",
        attendees: [invited("pat@quill.example", `Pat\n Quill ${"z".repeat(130)}`)]
      })
    )

    expect(brief.people).toEqual([{ name: `Pat Quill ${"z".repeat(110)}`, self: false }])
    expect(brief.links).toEqual([
      { type: "project", label: `Cold storage plan ${"w".repeat(102)}`, title: null },
      { type: "issue", label: "OPS-1", title: `Spread over lines ${"y".repeat(102)}` }
    ])
  })
})

describe("the brief", () => {
  test("holds an item's key and title and none of the values the timeline holds of it", async () => {
    const bench = await trackedBench()
    const subject = entityIdOf({ accountId: ACCOUNT, source: "linear", objectId: "issue-142" })
    upToDateOn(bench)(subject)
    const values = subjectFacts(bench.db, subject)
      .map(({ valueText }) => valueText)
      .filter((value) => value !== "")

    const brief = buildBrief(
      bench.db,
      meeting({
        title: "ENG-142 review",
        attendees: [invited("pat@quill.example", "Pat Quill"), invited("ines@quill.example", "Ines Calder")]
      })
    )

    expect(values).toEqual(expect.arrayContaining(["Theo Brandt", "Maya Okafor", "In Progress", "In Review", "2026-12-18"]))
    const said = JSON.stringify(brief)
    expect(said).toContain("ENG-142")
    expect(said).toContain("Rotate the signing keys")
    for (const value of values) expect(said).not.toContain(value)
  })

  test("is the title, the people named, how many more are invited, the links and the objects it was read from, and nothing else", () => {
    expectTypeOf<keyof MeetingBrief>().toEqualTypeOf<"title" | "people" | "others" | "links" | "objects">()
    expectTypeOf<MeetingBrief["objects"]>().toEqualTypeOf<ObjectRef[]>()
    expectTypeOf<BriefPerson>().toEqualTypeOf<{ name: string; self: boolean }>()
    expectTypeOf<BriefLink>().toEqualTypeOf<{
      type: "issue" | "pull_request" | "project" | "repository"
      label: string
      title: string | null
    }>()
  })
})
