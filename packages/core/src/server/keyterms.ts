import { SETTINGS } from "@kuroko/protocol"
import { chooseKeyterms, KEYTERM_LIMITS, type KeytermSource } from "../live/keyterms"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { Db } from "../store/database"
import { issuePrefixes, openProjectNames, peopleNamedSince, repositoryNames } from "../store/keyterms"
import { readSetting, readSettings } from "../store/settings"

/** How long ago an event may have named a person for their name still to be a key term: 30 days. */
export const KEYTERM_PEOPLE_MS = 30 * 24 * 60 * 60 * 1000

/**
 * What a meeting's streams are to listen for, read afresh from the settings and the store at each call: the user's own terms,
 * then the people the sources named of late, the open projects, the repositories and the issue prefixes. It throws while the
 * stored list of blocked terms cannot be read.
 */
export function createKeytermSource({ db, clock, logger }: { db: Db; clock: Clock; logger: Logger }): KeytermSource {
  return (provider) => {
    const settings = readSettings(db, logger)
    if (!settings["stt.keyterms"]) return []
    // Read by itself, and strictly: a stored list that no longer fits its schema would otherwise count as empty and block nothing.
    const blocked = readSetting(db, "stt.blockedTerms", SETTINGS["stt.blockedTerms"].schema) ?? []
    const limit = KEYTERM_LIMITS[provider]
    const since = new Date(clock.now() - KEYTERM_PEOPLE_MS).toISOString()
    return chooseKeyterms(
      [
        () => settings["stt.ownTerms"],
        () => peopleNamedSince(db, since, limit),
        () => openProjectNames(db, limit),
        () => repositoryNames(db, limit),
        () => issuePrefixes(db, limit)
      ],
      { limit, blocked }
    )
  }
}
