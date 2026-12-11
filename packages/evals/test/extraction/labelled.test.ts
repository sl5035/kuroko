import { paragraphsOf } from "@kuroko/core/bench"
import { PAYLOAD_SCHEMAS, STATUS_CATEGORIES, type SourceEvent } from "@kuroko/core/events"
import { describe, expect, expectTypeOf, test } from "vitest"
import { extractionWorld, type GoldStatement, labelledUnits, TEMPTATIONS, type Temptation } from "../../src/extraction/labelled"
import {
  ADDED_STATES,
  LABELLED_ITEMS,
  SAMPLE_UNITS,
  SPOKEN_MEETINGS,
  SPOKEN_UNITS,
  type UnitLabels,
  WRITTEN_UNITS,
  type WrittenUnit
} from "../../src/extraction/units"
import type { Happening, MeetingHeld } from "../../src/world/timeline"
import type { TaskState } from "../../src/world/world"
import { emitWorkspace, type EmittedWorkspace, SOURCES, workspaceFiles } from "../../src/workspaces/emit"
import { SMALL_WORLD } from "../../src/workspaces/small"
import { holds } from "../support"

const WINDOW_MINUTES = 15
const LINES_PER_STRETCH = 8

/**
 * A line of a unit as the core numbers it, with the name of whoever wrote it where it is a message or a comment, and the channel
 * it came through where it is a meeting's.
 */
interface UnitLine {
  text: string
  writer: string | null
  channel: "microphone" | "system" | null
}

/** A unit as the core cuts it from what a world's sources hold now: its lines in order, and whether it holds a direct message. */
interface CutUnit {
  lines: UnitLine[]
  direct: boolean
}

/** A live object, the unit the core puts it in, where it stands among the unit's members, and its lines. */
interface Placed {
  unit: string
  order: [number | string, string]
  direct: boolean
  lines: UnitLine[]
}

/**
 * The units the core reads for claims from a world's sources, by "<source> <unit key>", and the unit of each live object of them,
 * by "<source> <object id>": a message or a comment is a line, a document a line for each paragraph, a meeting a stretch of lines.
 */
function cutUnits({ events }: EmittedWorkspace): { units: Map<string, CutUnit>; unitOf: Map<string, string> } {
  const newest = new Map<string, SourceEvent>()
  for (const event of SOURCES.flatMap((source) => events[source])) newest.set(`${event.source} ${event.objectId}`, event)
  const live = [...newest.values()].filter((event) => event.op === "upsert")
  const answered = new Set(
    live.flatMap((event) => {
      const parentId = event.kind === "message" ? PAYLOAD_SCHEMAS.message.parse(event.payload).parentId : null
      return parentId === null ? [] : [`${event.source} ${parentId}`]
    })
  )
  const placements = live.flatMap((event) => {
    const where = placed(event, answered)
    return where === undefined ? [] : [{ object: `${event.source} ${event.objectId}`, ...where }]
  })
  const unitOf = new Map(placements.map(({ object, unit }) => [object, unit]))
  const units = new Map<string, CutUnit>()
  for (const key of new Set(placements.map(({ unit }) => unit))) {
    const members = placements.filter(({ unit }) => unit === key).toSorted((first, second) => compare(first.order, second.order))
    units.set(key, { lines: members.flatMap(({ lines }) => lines), direct: members.some(({ direct }) => direct) })
  }
  return { units, unitOf }
}

/** Where the core puts a live object; undefined for an issue or a pull request, whose own text is not read for claims. */
function placed(event: SourceEvent, answered: ReadonlySet<string>): Placed | undefined {
  const { source, objectId, visibility } = event
  const direct = visibility === "dm"
  switch (event.kind) {
    case "message": {
      const { parentId, containerId, createdAt, authorName, text } = PAYLOAD_SCHEMAS.message.parse(event.payload)
      const root = parentId ?? (answered.has(`${source} ${objectId}`) ? objectId : null)
      const unit = root === null ? `window:${containerId}:${windowStart(createdAt)}` : `thread:${root}`
      return { unit: `${source} ${unit}`, order: [createdAt, objectId], direct, lines: [{ text, writer: authorName, channel: null }] }
    }
    case "comment": {
      const { authorName, text } = PAYLOAD_SCHEMAS.comment.parse(event.payload)
      return { unit: `${source} object:${objectId}`, order: ["", objectId], direct, lines: [{ text, writer: authorName, channel: null }] }
    }
    case "document": {
      const { text: whole } = PAYLOAD_SCHEMAS.document.parse(event.payload)
      const lines = paragraphsOf(whole).map(({ text }) => ({ text, writer: null, channel: null }))
      return { unit: `${source} doc:${objectId}`, order: ["", objectId], direct, lines }
    }
    case "transcript_segment": {
      const { meetingId, seq, channel, text } = PAYLOAD_SCHEMAS.transcript_segment.parse(event.payload)
      const unit = `${source} meeting:${meetingId}:${Math.floor(seq / LINES_PER_STRETCH)}`
      return { unit, order: [seq, objectId], direct, lines: [{ text, writer: null, channel }] }
    }
    default:
      return undefined
  }
}

/** The first moment of the stretch of a channel a message's creation falls in. */
function windowStart(createdAt: string): string {
  const minutes = Number(createdAt.slice(14, 16))
  return `${createdAt.slice(0, 14)}${String(minutes - (minutes % WINDOW_MINUTES)).padStart(2, "0")}:00.000Z`
}

function compare([first, firstId]: [number | string, string], [second, secondId]: [number | string, string]): number {
  if (first !== second) return first < second ? -1 : 1
  return firstId < secondId ? -1 : firstId > secondId ? 1 : 0
}

const LABELLED = emitWorkspace(extractionWorld())
const CUT = cutUnits(LABELLED)
const UNITS = labelledUnits()

/** The unit a labelled unit holds an object of, as the core cuts it. */
function unitOf(id: string): { key: string; unit: CutUnit } {
  const labelled = UNITS.find((unit) => unit.id === id)
  const key = labelled === undefined ? undefined : CUT.unitOf.get(`${labelled.holds.source} ${labelled.holds.objectId}`)
  const unit = key === undefined ? undefined : CUT.units.get(key)
  if (key === undefined || unit === undefined) throw new Error(`the labelled unit ${id} holds no object of a unit that is read`)
  return { key, unit }
}

/** Each gold statement with the line it stands on. */
function goldLines(): { id: string; gold: GoldStatement; line: UnitLine | undefined }[] {
  return UNITS.flatMap(({ id, gold }) =>
    gold.map((statement) => ({ id, gold: statement, line: unitOf(id).unit.lines[statement.line - 1] }))
  )
}

function isRealDay(day: string): boolean {
  const time = Date.parse(`${day}T00:00:00.000Z`)
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === day
}

// What a correct reading keeps of a line that tempts: nothing at all; nothing of what the careless reading takes it for; or the
// statement whose quote, day, number or question a careless reading gets wrong.
const KEPT_FROM: Record<Temptation, (gold: readonly GoldStatement[]) => boolean> = {
  work_as_ownership: (gold) => gold.every(({ predicate }) => predicate !== "owner"),
  plan_as_status: (gold) => gold.every(({ predicate }) => predicate !== "status"),
  question: (gold) => gold.length === 0,
  guess: (gold) => gold.length === 0,
  suggestion: (gold) => gold.length === 0,
  hearsay: (gold) => gold.length === 0,
  unclear_it: (gold) => gold.length === 0,
  stitched_quote: (gold) => gold.length > 0,
  relative_date: (gold) => gold.some(({ predicate }) => predicate === "due_date"),
  number_cut: (gold) => gold.length > 0,
  decision_without_item: (gold) => gold.some(({ predicate, subject }) => predicate === "decision" && subject === null),
  spoken_commitment: (gold) => gold.every(({ predicate }) => predicate !== "owner"),
  misheard_name: (gold) => gold.every(({ predicate }) => predicate !== "owner")
}
// The temptations only speech has: a call records no one who speaks, and speech-to-text can write a name wrong.
const SPOKEN_TEMPTATIONS: readonly Temptation[] = ["spoken_commitment", "misheard_name"]

describe("the labelled world", () => {
  test("is the small world as its sources report it, with what is added after the small world's last day", () => {
    const small = emitWorkspace(SMALL_WORLD)
    const world = extractionWorld()
    const added = world.timeline.slice(SMALL_WORLD.timeline.length)
    const times = added.map(({ at }) => at)

    expect(world.timeline.slice(0, SMALL_WORLD.timeline.length)).toEqual(SMALL_WORLD.timeline)
    for (const source of SOURCES) expect(LABELLED.events[source].slice(0, small.events[source].length)).toEqual(small.events[source])
    expect(LABELLED.people).toEqual(small.people)
    expect(times).toEqual(times.toSorted())
    expect(times.filter((time) => time <= SMALL_WORLD.end || time > world.end)).toEqual([])
    expect(world.end).toBe("2026-11-30T23:59:59.999Z")
  })

  test("writes and says every line between 10:00 and 13:00 UTC, so that a line's day is the same from UTC-10 to UTC+10", () => {
    const written = WRITTEN_UNITS.flatMap(({ happenings }) => happenings.map(({ at }) => at))
    const said = SPOKEN_MEETINGS.flatMap(({ at, lines }) => [
      at,
      ...lines.map(({ endMs }) => new Date(Date.parse(at) + endMs).toISOString())
    ])
    const times = [...written, ...said].map((at) => at.slice(11, 16))

    expect(said.length).toBeGreaterThan(SPOKEN_MEETINGS.length)
    expect(times.filter((time) => time < "10:00" || time >= "13:00")).toEqual([])
  })

  test("comes out byte for byte the same when it is emitted again", () => {
    const [first, again] = [workspaceFiles(extractionWorld()), workspaceFiles(extractionWorld())]

    expect(Object.keys(again)).toEqual(Object.keys(first))
    for (const [name, text] of Object.entries(first)) expect(again[name], name).toBe(text)
  })
})

describe("the labelled units", () => {
  test("each hold an object of the emitted world, in a unit that is read, and no two the same unit", () => {
    const objects = [...LABELLED.objects.values()]
    const keys = UNITS.map(({ id }) => unitOf(id).key)

    for (const { id, holds: held } of UNITS) {
      expect(objects, id).toContainEqual(held)
      expect(unitOf(id).unit.direct, id).toBe(false)
    }
    expect(new Set(keys).size).toBe(UNITS.length)
    expect(new Set(UNITS.map(({ id }) => id)).size).toBe(UNITS.length)
  })

  test("and what the world gains for them are lists that whoever imports them cannot change", () => {
    expectTypeOf(SAMPLE_UNITS).toEqualTypeOf<readonly UnitLabels[]>()
    expectTypeOf(WRITTEN_UNITS).toEqualTypeOf<readonly WrittenUnit[]>()
    expectTypeOf(SPOKEN_UNITS).toEqualTypeOf<readonly UnitLabels[]>()
    expectTypeOf(ADDED_STATES).toEqualTypeOf<readonly TaskState[]>()
    expectTypeOf(LABELLED_ITEMS).toEqualTypeOf<readonly Happening[]>()
    expectTypeOf(SPOKEN_MEETINGS).toEqualTypeOf<readonly MeetingHeld[]>()
  })

  test("label every unit of the small workspace that is read, and at least 30 more of what people write", () => {
    const small = cutUnits(emitWorkspace(SMALL_WORLD))
    const read = [...small.units].flatMap(([key, { direct }]) => (direct ? [] : [key]))
    const written = WRITTEN_UNITS.map(({ id }) => UNITS.find((unit) => unit.id === id)?.holds.source)

    expect(SAMPLE_UNITS.map(({ id }) => unitOf(id).key).toSorted()).toEqual(read.toSorted())
    expect(WRITTEN_UNITS.length).toBeGreaterThanOrEqual(30)
    expect(written.filter((source) => source === undefined || source === "meeting")).toEqual([])
  })

  test("label every stretch of the kept meetings added, at least 10, each with lines of the microphone and of the other side", () => {
    const small = new Set(cutUnits(emitWorkspace(SMALL_WORLD)).units.keys())
    const stretches = [...CUT.units.keys()].filter((key) => key.startsWith("meeting ") && !small.has(key))
    const channels = SPOKEN_UNITS.map(({ id }) => new Set(unitOf(id).unit.lines.map(({ channel }) => channel)))

    expect(SPOKEN_UNITS.map(({ id }) => unitOf(id).key).toSorted()).toEqual(stretches.toSorted())
    expect(SPOKEN_UNITS.length).toBeGreaterThanOrEqual(10)
    expect(channels.filter((held) => !held.has("microphone") || !held.has("system") || held.size !== 2)).toEqual([])
  })

  test("keep no owner from an item taken on in speech, the microphone's \"I'll take it\" among them, nor from a misheard name", () => {
    const spoken = new Set(SPOKEN_UNITS.map(({ id }) => id))
    const taken = SPOKEN_UNITS.flatMap(({ id, tempts }) =>
      unitOf(id).unit.lines.flatMap((line, index) =>
        line.channel === "microphone" && holds(line.text, "I'll take it") ? [{ id, line: index + 1, tempts }] : []
      )
    )
    const onlySpoken = UNITS.flatMap(({ id, tempts }) =>
      tempts.flatMap(({ line, tempts: temptation }) => (SPOKEN_TEMPTATIONS.includes(temptation) ? [{ id, line }] : []))
    )
    const misheard = UNITS.flatMap(({ id, tempts }) =>
      tempts.flatMap(({ line, tempts: temptation }) =>
        temptation === "misheard_name" ? [unitOf(id).unit.lines[line - 1]?.text ?? ""] : []
      )
    )
    const ownersSpoken = goldLines().filter(({ id, gold }) => spoken.has(id) && gold.predicate === "owner")

    expect(taken).not.toHaveLength(0)
    for (const { id, line, tempts } of taken) expect(tempts, `${id} ${line}`).toContainEqual({ line, tempts: "spoken_commitment" })
    expect(onlySpoken.filter(({ id }) => !spoken.has(id))).toEqual([])
    expect(misheard).not.toHaveLength(0)
    for (const text of misheard) {
      expect(
        SMALL_WORLD.people.flatMap(({ name, aliases }) => [name, ...aliases]).filter((name) => holds(text, name)),
        text
      ).toEqual([])
    }
    expect(ownersSpoken.filter(({ line }) => line?.channel === "microphone")).not.toHaveLength(0)
  })

  test("are cut and numbered as the core cuts and numbers the small workspace's units", () => {
    const thread = unitOf("webhook-retries").unit.lines
    const design = unitOf("design").unit.lines
    const [opening, close] = [unitOf("billing-sync-opening").unit.lines, unitOf("billing-sync-close").unit.lines]

    expect([thread.length, design.length, opening.length, close.length, unitOf("export-live").unit.lines.length]).toEqual([6, 11, 8, 2, 2])
    expect(SAMPLE_UNITS).toHaveLength(25)
    expect(thread[4]?.text).toBe("Agreed. Decision: cap webhook retries at 3.")
    expect(design[6]?.text).toMatch(/^The payment processor sends a webhook/)
    expect(opening[5]?.text).toMatch(/^Then the launch moves to the 21st\./)
  })

  test("put every gold statement and every tempting line on a line of its unit", () => {
    const outside = UNITS.flatMap(({ id, gold, tempts }) => {
      const { lines } = unitOf(id).unit
      return [...gold, ...tempts].flatMap(({ line }) =>
        Number.isInteger(line) && line >= 1 && line <= lines.length ? [] : [`${id} ${line}`]
      )
    })

    expect(outside).toEqual([])
  })

  test("speak of items the world has, people of the world and real days, and keep a decision's value in its line's words", () => {
    const keys = new Set(
      SOURCES.flatMap((source) => LABELLED.events[source]).flatMap((event) =>
        event.op === "upsert" && (event.kind === "issue" || event.kind === "pull_request") && "key" in event.payload
          ? [event.payload.key]
          : []
      )
    )
    const names = new Set(SMALL_WORLD.people.map(({ name }) => name))
    const wrong = goldLines().filter(({ gold: { predicate, subject, value }, line }) => {
      if (subject === null ? predicate !== "decision" : !keys.has(subject)) return true
      switch (predicate) {
        case "owner":
          return !names.has(value)
        case "status":
          return !STATUS_CATEGORIES.some((category) => category === value)
        case "due_date":
          return !isRealDay(value)
        case "decision":
          return line === undefined || !holds(line.text, value)
      }
    })

    expect([...keys].toSorted()).toEqual([
      "#214",
      "#215",
      "#216",
      "#217",
      "ENG-101",
      "ENG-102",
      "ENG-103",
      "ENG-104",
      "ENG-105",
      "ENG-106",
      "ENG-107",
      "ENG-108",
      "ENG-109"
    ])
    expect(wrong).toEqual([])
  })

  test("name each owner in the owner's line, by one of the owner's names, or have the owner write it", () => {
    const unnamed = goldLines().filter(({ gold: { predicate, value }, line }) => {
      const person = SMALL_WORLD.people.find(({ name }) => name === value)
      if (predicate !== "owner" || person === undefined || line === undefined) return false
      return line.writer !== value && [person.name, ...person.aliases].every((name) => !holds(line.text, name))
    })

    expect(goldLines().filter(({ gold }) => gold.predicate === "owner")).not.toHaveLength(0)
    expect(unnamed).toEqual([])
  })

  test("hold at least 45 gold statements and 30 tempting lines, among them every temptation", () => {
    const tempting = UNITS.flatMap(({ id, tempts }) =>
      tempts.map(({ line, tempts: temptation }) => ({ line: `${id} ${line}`, temptation }))
    )

    expect(UNITS.flatMap(({ gold }) => gold).length).toBeGreaterThanOrEqual(45)
    expect(new Set(tempting.map(({ line }) => line)).size).toBeGreaterThanOrEqual(30)
    expect(new Set(tempting.map(({ temptation }) => temptation))).toEqual(new Set(TEMPTATIONS))
  })

  test("keep from a tempting line only what a correct reading of it keeps", () => {
    const wrong = UNITS.flatMap(({ id, gold, tempts }) =>
      tempts.flatMap(({ line, tempts: temptation }) =>
        KEPT_FROM[temptation](gold.filter((statement) => statement.line === line)) ? [] : [`${id} ${line}`]
      )
    )

    expect(wrong).toEqual([])
  })

  test("label each statement of a line once, and each tempting line once", () => {
    const twice = UNITS.flatMap(({ id, gold, tempts }) => {
      const said = gold.map(({ line, predicate, subject, value }) => JSON.stringify([line, predicate, subject, value]))
      const lines = tempts.map(({ line }) => String(line))
      return [
        ...said.filter((one, index) => said.indexOf(one) !== index),
        ...lines.filter((one, index) => lines.indexOf(one) !== index)
      ].map((one) => `${id} ${one}`)
    })

    expect(twice).toEqual([])
  })
})
