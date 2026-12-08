import type { MethodResult } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import { sourceKind } from "./sources"
import { failureInWords } from "./unread"

/** A person as the core lists them: what the accounts in use call them, and their identities there, first seen first. */
type Person = MethodResult<"people.list">["suggestions"][number]["person"]

/** A person as one source knows them. */
type Identity = Person["identities"][number]

/** A source by the name the window has for it, or as the core names it where the window has none. */
function sourceInWords(source: string): string {
  return sourceKind(source)?.name ?? source
}

/** An identity in words: what its source calls them, or else their login there, and the source. */
export function identityInWords({ name, handle, source }: Pick<Identity, "name" | "handle" | "source">): string {
  return t("{name} on {source}", { name: name ?? handle ?? t("someone with no name"), source: sourceInWords(source) })
}

/** A person in words: what they are called, and each source that knows them, once, in the order of their identities. */
export function personInWords({ name, identities }: Pick<Person, "name" | "identities">): string {
  const sources = [...new Set(identities.map(({ source }) => sourceInWords(source)))].join(", ")
  return t("{name} ({sources})", { name: name ?? t("Someone no source has named"), sources })
}

/**
 * What the section says of a merge or an undo the core refused. A person or a merge it does not find, or no longer finds
 * where the list put it, means the list was out of date: it is read again at once.
 */
export function changeFailureInWords(failure: CoreFailure): string {
  if (failure.code === "not_found" || failure.code === "conflict") {
    return t("These people changed since the list was read. It has been read again.")
  }
  return failureInWords(failure)
}
