import { PRICE_LIST_SCHEMA, type ListedPrice, type PriceList } from "./priceList"
import generated from "./prices.generated.json"
import type { ProviderName } from "./types"

/** The price list the core is built with; a copy that does not fit PRICE_LIST_SCHEMA stops the core as it loads. */
export const PRICE_LIST: PriceList = PRICE_LIST_SCHEMA.parse(generated)

/** A model's prices in the price list, or undefined where the list has none for that provider's model of that name. */
export function listedPrice(provider: ProviderName, model: string): ListedPrice | undefined {
  const models = PRICE_LIST.models[provider]
  // A model is named by the settings, so the name can be one that every object has a member under.
  return Object.hasOwn(models, model) ? models[model] : undefined
}
