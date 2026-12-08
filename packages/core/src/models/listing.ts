import { MODEL_NAME_SCHEMA, MOST_LISTED_MODELS, type MethodResult } from "@kuroko/protocol"
import { CATALOG, priceOf } from "./catalog"
import { listedPrice } from "./prices"
import type { ListedModel, ModelKind, ProviderName } from "./types"

/** One model as `models.list` answers with it. */
export type ModelListing = MethodResult<"models.list">["models"][number]

// The longest name a window is shown; a longer one is cut there.
const LONGEST_NAME = 100

/**
 * The models a provider listed, as a window is shown them: each with what it serves (the provider's word, else the catalog's,
 * else the price list's mode, else other) and whether Kuroko can price it. A model whose id no setting could hold is left out,
 * and so is a second of the same id; at most MOST_LISTED_MODELS, in the provider's order.
 */
export function describeListed(provider: ProviderName, listed: readonly ListedModel[]): ModelListing[] {
  const described: ModelListing[] = []
  const seen = new Set<string>()
  for (const model of listed) {
    if (described.length === MOST_LISTED_MODELS) break
    const { id, deprecated } = model
    if (seen.has(id) || !MODEL_NAME_SCHEMA.safeParse(id).success) continue
    seen.add(id)
    const name = model.name.trim() || id
    described.push({
      id,
      name: name.slice(0, LONGEST_NAME),
      kind: kindOf(provider, model),
      deprecated,
      priced: priceOf(provider, id) !== undefined
    })
  }
  return described
}

/** What a model serves: as its provider says, else as the catalog uses it, else as the price list says, else other. */
function kindOf(provider: ProviderName, { id, kind }: ListedModel): ModelKind {
  if (kind !== null) return kind
  const { roles, backups, embedding } = CATALOG[provider]
  if (embedding?.model === id) return "embedding"
  if ([...Object.values(roles), ...Object.values(backups)].some(({ model }) => model === id)) return "answer"
  const mode = listedPrice(provider, id)?.mode
  if (mode === undefined) return "other"
  return mode === "embedding" ? "embedding" : "answer"
}
