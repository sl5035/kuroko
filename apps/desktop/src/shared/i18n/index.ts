import { CATALOGS } from "./catalogs"

/** The interface language. Another one is a locales/<code>.json that scripts/i18n.mjs builds into the catalogs. */
export const LOCALE = "en"

/**
 * Interface text. The English text is the key, with `{name}` placeholders for values, and is what shows when
 * the catalogs hold no translation. Prompts sent to the model are never translated.
 */
export function t(text: string, vars?: Record<string, string | number>): string {
  const translated = CATALOGS[LOCALE]?.[text] || text
  if (!vars) return translated
  return translated.replace(/\{(\w+)\}/g, (match, key: string) => (key in vars ? String(vars[key]) : match))
}
