import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { personRef, type SourceEvent } from "../../src/connectors/contract"
import { identityIdOf, principalIdOf } from "../../src/ledger/ids"
import type { TestCore } from "../../src/testing/index"
import { at, person } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { clockAfter, greetedPeer, ownTestCore } from "./support"

// The folder's name, which names the account a seed of it makes and so every id of its people.
const FOLDER = "people"
const ACCOUNT_ID = `fixture-${FOLDER}`
// After every event of the folder: the core's clock stands a millisecond later, and a merge is dated by it.
const END = at(3)
const NOW = new Date(Date.parse(END) + 1).toISOString()

/** An identity of the folder's account as the people methods show it. */
function shown(source: string, id: string, name: string, handle: string) {
  return { identityId: identityIdOf(ACCOUNT_ID, source, personRef(source, id)), source, name, handle }
}

/** The id of the person made for an identity when it was first seen. */
function personOf({ identityId }: { identityId: string }): string {
  return principalIdOf(identityId)
}

const INES_OF_THE_TRACKER = shown("linear", "ines", "Ines Calder", "ines")
const INES_OF_THE_CHAT = shown("slack", "ines", "Ines Calder", "ines")
const INEZ_OF_THE_DOCUMENTS = shown("gdrive", "inez", "Inez Calder", "inez")
const MAYA_OF_THE_TRACKER = shown("linear", "maya", "Maya Okafor", "maya")
const MAYA_OF_THE_CHAT = shown("slack", "maya", "Maya Okafor", "maya")
const LOGIN = shown("github", "4101", "mokafor", "mokafor")

// Ines's two identities are one person by their address, and so are Maya's; GitHub knows a login alone, as it knows everybody.
const INES = { personId: personOf(INES_OF_THE_TRACKER), name: "Ines Calder", identities: [INES_OF_THE_TRACKER, INES_OF_THE_CHAT] }
const INEZ = { personId: personOf(INEZ_OF_THE_DOCUMENTS), name: "Inez Calder", identities: [INEZ_OF_THE_DOCUMENTS] }
const MAYA = { personId: personOf(MAYA_OF_THE_TRACKER), name: "Maya Okafor", identities: [MAYA_OF_THE_TRACKER, MAYA_OF_THE_CHAT] }
const MOKAFOR = { personId: personOf(LOGIN), name: "mokafor", identities: [LOGIN] }

// Inez's name shares 10 of the 14 letter triples either name has with Ines's, Sean Whitlock's only 10 of 17 with Sam's, and the
// login is Maya's first initial and surname. Inez is seen last, so her pair comes first; one identity moves into two in each.
const SUGGESTED = [
  { person: INEZ, into: INES },
  { person: MOKAFOR, into: MAYA }
]
const AT_FIRST = { suggestions: SUGGESTED, merges: [] }

// What the folder's sources say of each, in the order its stream gives them.
const PEOPLE: SourceEvent[] = [
  person("ines", { displayName: "Ines Calder", handle: "ines", email: "ines@example.test" }, { source: "linear", occurredAt: at(0) }),
  person("maya", { displayName: "Maya Okafor", handle: "maya", email: "maya@example.test" }, { source: "linear", occurredAt: at(0) }),
  person("4101", { displayName: "mokafor", handle: "mokafor", email: null }, { source: "github", occurredAt: at(0) }),
  person("sam", { displayName: "Sam Whitlock", handle: "sam", email: "sam@example.test" }, { source: "linear", occurredAt: at(0) }),
  person("sean", { displayName: "Sean Whitlock", handle: "sean", email: "sean@other.example" }, { source: "gdrive", occurredAt: at(0) }),
  person("ines", { displayName: "Ines Calder", handle: "ines", email: "ines@example.test" }, { source: "slack", occurredAt: at(1) }),
  person("maya", { displayName: "Maya Okafor", handle: "maya", email: "maya@example.test" }, { source: "slack", occurredAt: at(1) }),
  person("inez", { displayName: "Inez Calder", handle: "inez", email: "inez@elsewhere.example" }, { source: "gdrive", occurredAt: at(2) })
]

// What the people's events say, none of which a log record may hold. "Ines" alone is no sample: a migration's name holds it.
const NAMES = ["Inez", "Calder", "Whitlock", "Okafor", "mokafor", "example.test", "elsewhere.example", "other.example"]

/** A whole core that serves the development methods and has loaded a folder of the test's own, which holds the people above. */
async function seeded(): Promise<TestCore> {
  const folder = path.join(ownTempHome().home, FOLDER)
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "workspace.json"), JSON.stringify({ end: END }))
  fs.writeFileSync(path.join(folder, "people.jsonl"), PEOPLE.map((event) => `${JSON.stringify(event)}\n`).join(""))
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(folder) })
  await testCore.client.call("dev.seed", { path: folder })
  return testCore
}

/** What the core logged of people, and every record of an error. */
function logged({ platform }: TestCore): { people: unknown[]; errors: unknown[] } {
  const { records } = platform.logger
  return { people: records.filter(({ scope }) => scope === "people"), errors: records.filter(({ level }) => level === "error") }
}

describe("people.list", () => {
  test("gives each pair who may be one person once, the one who moves first, each with their identities first seen first, and no merge before the user makes one", async () => {
    const testCore = await seeded()

    expect(await testCore.client.call("people.list", {})).toEqual(AT_FIRST)
    expect(logged(testCore)).toEqual({ people: [], errors: [] })
    testCore.platform.logger.assertNoContent(NAMES)
  })
})

describe("people.merge and people.undo", () => {
  test("merge the person a suggestion moves into the other, which the list then gives as a merge, and undo it by its number, after which the list is as it was", async () => {
    const testCore = await seeded()
    const { client } = testCore

    expect(await client.call("people.merge", { personId: INEZ.personId, intoPersonId: INES.personId })).toEqual({})
    const merged = await client.call("people.list", {})
    expect(await client.call("people.undo", { decision: 1 })).toEqual({})

    // The merged person is called by the identity seen first, and holds the moved one last.
    const joined = { ...INES, identities: [INES_OF_THE_TRACKER, INES_OF_THE_CHAT, INEZ_OF_THE_DOCUMENTS] }
    expect(merged).toEqual({
      suggestions: [{ person: MOKAFOR, into: MAYA }],
      merges: [{ decision: 1, at: NOW, identity: INEZ_OF_THE_DOCUMENTS, into: joined }]
    })
    expect(await client.call("people.list", {})).toEqual(AT_FIRST)
    // How many identities moved and which merge was undone, never whose.
    expect(logged(testCore)).toEqual({
      people: [
        { level: "info", scope: "people", event: "merged", fields: { identities: 1 } },
        { level: "info", scope: "people", event: "merge_undone", fields: { decision: 1 } }
      ],
      errors: []
    })
    testCore.platform.logger.assertNoContent(NAMES)
  })

  test("refuse an undo the list does not give as conflict, a number no decision has as not_found, and a person no account knows as not_found, and change nothing", async () => {
    const testCore = await seeded()
    const { client } = testCore
    await client.call("people.merge", { personId: INEZ.personId, intoPersonId: INES.personId })
    await client.call("people.undo", { decision: 1 })
    const madeUp = "made-up-person"

    // The second row is the undo's own: neither it nor the merge it took back is a merge in force.
    await expect(client.call("people.undo", { decision: 1 })).rejects.toMatchObject({
      code: "conflict",
      message: "decision 1 is no merge an undo can take back now, as people.list gives them"
    })
    await expect(client.call("people.undo", { decision: 2 })).rejects.toMatchObject({ code: "conflict" })
    await expect(client.call("people.undo", { decision: 999 })).rejects.toMatchObject({
      code: "not_found",
      message: "no decision numbered 999 is about an identity of an account in use"
    })
    await expect(client.call("people.merge", { personId: madeUp, intoPersonId: INES.personId })).rejects.toMatchObject({
      code: "not_found",
      message: `person ${madeUp} or person ${INES.personId} has no identity in an account in use`
    })
    await expect(client.call("people.merge", { personId: INEZ.personId, intoPersonId: madeUp })).rejects.toMatchObject({
      code: "not_found"
    })

    expect(await client.call("people.list", {})).toEqual(AT_FIRST)
    expect(logged(testCore).people).toHaveLength(2)
    expect(logged(testCore).errors).toEqual([])
    testCore.platform.logger.assertNoContent(NAMES)
  })

  test("refuse a person merged into themselves as invalid params, which the core checks for itself whatever a client sends", async () => {
    const testCore = await seeded()
    const peer = await greetedPeer(testCore.core.socketPath)

    const refusal = await peer.request(1, "people.merge", { personId: INEZ.personId, intoPersonId: INEZ.personId })

    expect(refusal).toMatchObject({ id: 1, error: { data: { code: "invalid_params" } } })
    expect(await testCore.client.call("people.list", {})).toEqual(AT_FIRST)
    expect(logged(testCore)).toEqual({ people: [], errors: [] })
  })
})
