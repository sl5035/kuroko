import { describe, expect, test } from "vitest"
import { propertyLines, usersOf } from "../../../src/connectors/notion/properties"
import { pageSchema } from "../../../src/connectors/notion/schemas"
import { dashed, MAYA, personReply, PRIYA, richText, ROW, ROW_PROPERTIES, rowReply, TOMAS, UNNAMED } from "./support"

// Each value is written as Notion's reference writes a page's property: an id, the type, and the value under the type's name.

const NAMES = new Map([
  [MAYA, "Maya Okafor"],
  [PRIYA, "Priya Raman"],
  [TOMAS, "Tomás Okafor"]
])
/** A group of the workspace, which a people property may name beside its people. */
const PLATFORM_TEAM = "37727079ca0c4cb4b980f1e8add5afb2"

/** The lines a row's properties give, where Maya, Priya and Tomás have names and nobody else has one. */
function lines(properties: Record<string, unknown>): string[] {
  return propertyLines(properties, (id) => NAMES.get(id) ?? null)
}

/** A property as a page holds it. */
function property(type: string, value: unknown): Record<string, unknown> {
  return { id: `${type.slice(0, 3)}%3A`, type, [type]: value }
}

/** Someone a people property names by their id alone, as Notion names a person there. */
function person(id: string): Record<string, unknown> {
  return { object: "user", id }
}

/** The group a people property names, under the name Notion gives it. */
function group(name: string | null): Record<string, unknown> {
  return { object: "group", id: dashed(PLATFORM_TEAM), name }
}

describe("the lines a database row's properties give", () => {
  test("prints a row's properties one a line, by name, and leaves its title out", () => {
    const { properties } = pageSchema.parse(rowReply(ROW, "Ship the release notes", ROW_PROPERTIES))

    expect(lines(properties)).toEqual([
      "Done: no",
      "Due date: 2026-12-16 to 2026-12-18",
      "ID: ENG-42",
      "Owner: Priya Raman, Tomás Okafor",
      "Status: In progress"
    ])
  })

  test("prints a text, a number, a choice and several, a box, a link, an email and a phone number as Notion gives them", () => {
    const properties = {
      Summary: property("rich_text", [...richText("Launch "), ...richText("checklist")]),
      Estimate: property("number", 8),
      Share: property("number", 0.25),
      Blockers: property("number", 0),
      Priority: property("select", { id: "05c8eb44-4c34-49f2-bec4-861645ae8661", name: "High", color: "red" }),
      Tags: property("multi_select", [
        { id: "70ef6237-759d-4934-b482-933494a06a71", name: "Docs", color: "blue" },
        { id: "72d93992-52d1-4684-99aa-47814f68613b", name: "Release", color: "green" }
      ]),
      Done: property("checkbox", true),
      "Project link": property("url", "https://example.test/projects/notes"),
      "Contact email": property("email", "priya.raman@example.test"),
      "Contact phone": property("phone_number", "+1 415 555 0123")
    }

    expect(lines(properties)).toEqual([
      "Blockers: 0",
      "Contact email: priya.raman@example.test",
      "Contact phone: +1 415 555 0123",
      "Done: yes",
      "Estimate: 8",
      "Priority: High",
      "Project link: https://example.test/projects/notes",
      "Share: 0.25",
      "Summary: Launch checklist",
      "Tags: Docs, Release"
    ])
  })

  test("prints a date as its start, then its end after `to` where it has one, each as Notion writes it", () => {
    const properties = {
      "Due date": property("date", { start: "2026-12-16", end: "2026-12-18", time_zone: null }),
      Kickoff: property("date", { start: "2026-09-15T09:00:00.000-07:00", end: null, time_zone: null }),
      Review: property("date", { start: "2026-09-15T09:00:00", end: "2026-09-15T10:00:00", time_zone: "America/Los_Angeles" })
    }

    expect(lines(properties)).toEqual([
      "Due date: 2026-12-16 to 2026-12-18",
      "Kickoff: 2026-09-15T09:00:00.000-07:00",
      "Review: 2026-09-15T09:00:00 to 2026-09-15T10:00:00"
    ])
  })

  test("prints a page verified until its end, or verified for good, and nothing of one that is not verified", () => {
    const period = { start: "2026-09-01T09:00:00.000Z", end: "2026-10-01T09:00:00.000Z", time_zone: null }
    const properties = {
      Checked: property("verification", { state: "verified", date: period, verified_by: person(dashed(MAYA)) }),
      Kept: property("verification", { state: "verified", date: null, verified_by: person(dashed(MAYA)) }),
      Open: property("verification", { state: "verified", date: { ...period, end: null }, verified_by: person(dashed(MAYA)) }),
      Lapsed: property("verification", { state: "expired", date: period, verified_by: person(dashed(MAYA)) }),
      Unchecked: property("verification", { state: "unverified", date: null, verified_by: null }),
      Never: property("verification", null)
    }

    expect(lines(properties)).toEqual(["Checked: verified until 2026-10-01T09:00:00.000Z", "Kept: verified", "Open: verified"])
  })

  test("prints an id as its prefix, a hyphen and its number, or as its number alone", () => {
    const properties = {
      ID: property("unique_id", { number: 42, prefix: "ENG" }),
      Number: property("unique_id", { number: 7, prefix: null }),
      Plain: property("unique_id", { number: 9, prefix: "" }),
      Pending: property("unique_id", { number: null, prefix: "OPS" })
    }

    expect(lines(properties)).toEqual(["ID: ENG-42", "Number: 7", "Plain: 9"])
  })

  test("names each person by the name asked for by the id Kuroko keeps, a group by its own, and someone where there is none", () => {
    const asked: string[] = []
    const properties = {
      Owner: property("people", [person(dashed(PRIYA)), person(TOMAS.toUpperCase())]),
      // A person named whole, as Notion may name one, is still named by the name asked for, as a mention is.
      Approver: property("people", [personReply(MAYA, "M. Okafor", "maya.okafor@example.test")]),
      Reviewers: property("people", [person(dashed(UNNAMED)), group("Platform team"), group(" \n "), person("me")])
    }
    const printed = propertyLines(properties, (id) => {
      asked.push(id)
      return NAMES.get(id) ?? null
    })

    expect(printed).toEqual([
      "Approver: Maya Okafor",
      "Owner: Priya Raman, Tomás Okafor",
      "Reviewers: someone, Platform team, someone, someone"
    ])
    expect(asked).toEqual([MAYA, PRIYA, TOMAS, UNNAMED])
  })

  test("leaves out a value that says nothing, and a choice with no name, but not a box left empty", () => {
    const properties = {
      Summary: property("rich_text", []),
      Blank: property("rich_text", richText(" \n ")),
      Estimate: property("number", null),
      Priority: property("select", null),
      Status: property("status", null),
      Tags: property("multi_select", []),
      Unnamed: property("multi_select", [{ id: "f380e953-3377-46ed-ba33-40c92ac622f6", name: "", color: "default" }]),
      Areas: property("multi_select", [
        { id: "f380e953-3377-46ed-ba33-40c92ac622f6", name: " ", color: "default" },
        { id: "70ef6237-759d-4934-b482-933494a06a71", name: "Docs", color: "blue" }
      ]),
      "Due date": property("date", null),
      Owner: property("people", []),
      "Project link": property("url", null),
      "Contact email": property("email", ""),
      "Contact phone": property("phone_number", null),
      ID: property("unique_id", { number: null, prefix: null }),
      Verification: property("verification", null),
      Done: property("checkbox", false)
    }

    expect(lines(properties)).toEqual(["Areas: Docs", "Done: no"])
  })

  test("leaves out what Notion works out or keeps of the row itself, and a type it adds, throwing nothing", () => {
    const properties = {
      Name: property("title", richText("Ship the release notes")),
      Score: property("formula", { type: "number", number: 3 }),
      Total: property("rollup", { type: "number", number: 12, function: "sum" }),
      Projects: { ...property("relation", [{ id: dashed(ROW) }]), has_more: false },
      Attachments: property("files", [{ name: "plan.pdf", type: "external", external: { url: "https://example.test/plan.pdf" } }]),
      Notify: property("button", {}),
      Created: property("created_time", "2026-10-10T08:00:00.000Z"),
      Edited: property("last_edited_time", "2026-10-10T09:00:00.000Z"),
      Author: property("created_by", person(dashed(MAYA))),
      Editor: property("last_edited_by", person(dashed(PRIYA))),
      Office: property("place", { lat: 12.5, lon: 34.25, name: "Harbour office", address: null }),
      Mood: property("feeling", { name: "Calm" })
    }

    expect(lines(properties)).toEqual([])
    expect(usersOf(properties)).toEqual([])
  })

  test("leaves out a value that does not fit its type, throwing nothing", () => {
    const properties = {
      Estimate: property("number", "eight"),
      Priority: property("select", { id: "x", color: "red" }),
      Status: property("status", "Done"),
      Owner: property("people", "Priya Raman"),
      Reviewers: property("people", [{ id: dashed(PRIYA) }]),
      Done: property("checkbox", "yes"),
      "Due date": property("date", { end: "2026-12-18" }),
      Tags: property("multi_select", [
        { id: "70ef6237-759d-4934-b482-933494a06a71", name: "Docs", color: "blue" },
        { id: "x", color: "red" }
      ]),
      Labels: property("multi_select", [{ name: 3 }]),
      Summary: property("rich_text", [...richText("Launch"), { type: "text", text: { content: " checklist" } }]),
      ID: property("unique_id", { number: "42", prefix: "ENG" }),
      Checked: property("verification", { date: null }),
      Untyped: { id: "unty", number: 3 },
      Mislabelled: { id: "misl", type: "number", select: { name: "High" } },
      Bare: "In progress",
      Empty: null,
      Count: 42
    }

    expect(lines(properties)).toEqual([])
    expect(usersOf(properties)).toEqual([])
  })

  test("makes the line breaks of a value and of a name spaces, so that each property is one line", () => {
    const properties = {
      Notes: property("rich_text", richText("First line\nSecond line")),
      "Next\nstep": property("rich_text", richText("Write the notes")),
      Pasted: property("rich_text", richText("One\r\nTwo\rThree\u2028Four\u2029Five")),
      Priority: property("select", { id: "237e8f7c-a76e-49f6-ac6b-cf349ed862cb", name: "Very\n\nhigh ", color: "red" })
    }

    expect(lines(properties)).toEqual([
      "Next step: Write the notes",
      "Notes: First line Second line",
      "Pasted: One Two Three Four Five",
      "Priority: Very high"
    ])
  })

  test("orders the lines by the code points of the names, past the basic plane too", () => {
    const properties = {
      "\u{1F600} Mood": property("rich_text", richText("Calm")),
      "\u{FF3A}one": property("rich_text", richText("North")),
      Area: property("rich_text", richText("Docs"))
    }

    // Compared by their UTF-16 units, as `sort` compares texts, the face would come before the wide letter.
    expect(["\u{FF3A}one", "\u{1F600} Mood"].sort()).toEqual(["\u{1F600} Mood", "\u{FF3A}one"])
    expect(lines(properties)).toEqual(["Area: Docs", "\u{FF3A}one: North", "\u{1F600} Mood: Calm"])
  })
})

describe("the people a database row's properties name", () => {
  test("gives each person that people properties name once, by the id Kuroko keeps, in the order of the lines", () => {
    const properties = {
      Reviewers: property("people", [person(dashed(TOMAS)), person(MAYA)]),
      Owner: property("people", [person(dashed(PRIYA)), person(TOMAS.toUpperCase())])
    }

    expect(usersOf(properties)).toEqual([PRIYA, TOMAS, MAYA])
    expect(usersOf(ROW_PROPERTIES)).toEqual([PRIYA, TOMAS])
  })

  test("gives no id for a group or for one that is no id, nor any from a property that is not people", () => {
    const properties = {
      Reviewers: property("people", [group("Platform team"), person("me"), person(`{${dashed(MAYA)}}`), person(PRIYA.slice(1))]),
      Author: property("created_by", person(dashed(MAYA))),
      Verification: property("verification", { state: "verified", date: null, verified_by: person(dashed(MAYA)) }),
      Summary: property("rich_text", [
        { type: "mention", mention: { type: "user", user: person(dashed(PRIYA)) }, plain_text: "@Priya Raman", href: null }
      ])
    }

    expect(usersOf(properties)).toEqual([])
    expect(lines(properties)).toEqual([
      "Reviewers: Platform team, someone, someone, someone",
      "Summary: @Priya Raman",
      "Verification: verified"
    ])
  })
})
