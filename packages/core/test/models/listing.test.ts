import { describe, expect, test } from "vitest"
import { CATALOG } from "../../src/models/catalog"
import { describeListed } from "../../src/models/listing"
import { PRICE_LIST } from "../../src/models/prices"
import type { PricedMode } from "../../src/models/priceList"
import type { ListedModel } from "../../src/models/types"

/** A model as an adapter lists it: named by its id, of no kind its provider says and not retiring, unless the test says otherwise. */
function listed(id: string, changed: Partial<ListedModel> = {}): ListedModel {
  return { id, name: id, kind: null, deprecated: false, ...changed }
}

/** The first of OpenAI's models that the price list says serves this way and that the catalog names for nothing. */
function listedOnlyAs(mode: PricedMode): string {
  const { roles, backups, embedding } = CATALOG.openai
  const named = [...Object.values(roles), ...Object.values(backups), ...(embedding === null ? [] : [embedding])].map(({ model }) => model)
  const found = Object.entries(PRICE_LIST.models.openai).find(([id, price]) => price.mode === mode && !named.includes(id))
  if (found === undefined) throw new Error(`the price list holds no model of OpenAI's for ${mode} that the catalog does not name`)
  return found[0]
}

describe("describeListed", () => {
  test("takes what a model serves from its provider first: a model listed as answering answers, whatever the catalog and the price list say", () => {
    const [described] = describeListed("openai", [listed("text-embedding-3-small", { kind: "answer" })])

    expect(described?.kind).toBe("answer")
  })

  test("takes it from the catalog where the provider does not say, though the price list knows none of the models: the embedding model embeds, and a model a role or a backup starts with answers", () => {
    const models = [listed("text-embedding-3-small"), listed("gpt-6.2-sol"), listed("gpt-6-luna")]

    const described = describeListed("openai", models, () => undefined)

    expect(described.map(({ id, kind }) => [id, kind])).toEqual([
      ["text-embedding-3-small", "embedding"],
      ["gpt-6.2-sol", "answer"],
      ["gpt-6-luna", "answer"]
    ])
  })

  test("takes it from the price list where neither says: a model for vectors embeds, and one for replies through either API answers", () => {
    const models = [listedOnlyAs("embedding"), listedOnlyAs("responses"), listedOnlyAs("chat")]

    const described = describeListed(
      "openai",
      models.map((id) => listed(id))
    )

    expect(described.map(({ kind }) => kind)).toEqual(["embedding", "answer", "answer"])
  })

  test("calls a model that nothing says anything of other, which can still be chosen", () => {
    expect(describeListed("openai", [listed("made-up-wombat-9")])).toEqual([
      { id: "made-up-wombat-9", name: "made-up-wombat-9", kind: "other", deprecated: false, priced: false }
    ])
  })

  test("says that Kuroko can price a model of its own catalog and one of the price list alone, and not a model of neither", () => {
    const fromTheList = listedOnlyAs("responses")

    const described = describeListed("openai", [listed("gpt-6.2-sol"), listed(fromTheList), listed("made-up-wombat-9")])

    expect(described.map(({ id, priced }) => [id, priced])).toEqual([
      ["gpt-6.2-sol", true],
      [fromTheList, true],
      ["made-up-wombat-9", false]
    ])
  })

  test("reads the catalog and the price list of the provider asked about alone", () => {
    const described = describeListed("anthropic", [listed("gpt-6.2-sol"), listed("text-embedding-3-small")])

    expect(described.map(({ kind, priced }) => [kind, priced])).toEqual([
      ["other", false],
      ["other", false]
    ])
  })

  test("keeps whether the provider says it is retiring a model", () => {
    const described = describeListed("anthropic", [
      listed("made-up-potoroo-5", { kind: "answer", deprecated: true }),
      listed("made-up-bilby-6", { kind: "answer" })
    ])

    expect(described.map(({ deprecated }) => deprecated)).toEqual([true, false])
  })

  test("leaves out a model whose id no setting could hold: one with a space in it, and one of 101 characters", () => {
    const longest = `m${"1".repeat(99)}`

    const described = describeListed("openai", [listed("made up"), listed(`${longest}1`), listed(longest)])

    expect(described.map(({ id }) => id)).toEqual([longest])
  })

  test("lists a model once when the provider lists its id twice, as it first did", () => {
    const described = describeListed("anthropic", [
      listed("made-up-bilby-6", { name: "Made-up Bilby 6", kind: "answer" }),
      listed("made-up-bilby-6", { name: "Made-up Bilby 6 again", kind: "other", deprecated: true })
    ])

    expect(described).toEqual([{ id: "made-up-bilby-6", name: "Made-up Bilby 6", kind: "answer", deprecated: false, priced: false }])
  })

  test("answers with the first 1,000 of 1,001 models, in the order the provider listed them", () => {
    const ids = Array.from({ length: 1_001 }, (_, n) => `made-up-quoll-${1_001 - n}`)

    const described = describeListed(
      "openai",
      ids.map((id) => listed(id))
    )

    expect(described.map(({ id }) => id)).toEqual(ids.slice(0, 1_000))
  })

  test("names a model by its name trimmed, by its id where the name is blank, and by the first 100 characters of a longer name", () => {
    const described = describeListed("anthropic", [
      listed("made-up-bilby-6", { name: "  Made-up Bilby 6 " }),
      listed("made-up-bilby-5", { name: "   " }),
      listed("made-up-bilby-4", { name: `B${"i".repeat(100)}` })
    ])

    expect(described.map(({ name }) => name)).toEqual(["Made-up Bilby 6", "made-up-bilby-5", `B${"i".repeat(99)}`])
  })
})
