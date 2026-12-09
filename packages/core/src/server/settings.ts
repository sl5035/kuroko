import type { MethodResult, SettingChanges } from "@kuroko/protocol"
import type { Logger } from "../platform/logger"
import type { Db } from "../store/database"
import { readSettings, writeSettings } from "../store/settings"
import type { CallContext, ServiceHandlers } from "./rpc"

type SettingsHandlers = Pick<ServiceHandlers, "settings.get" | "settings.update" | "settings.set">

export interface SettingsDependencies {
  db: Db
  logger: Logger
  /** Told once a setting has changed: the models the core uses are settings, so they may then be others than before. */
  configurationMayHaveChanged(): void
}

/** The methods that read and change the product settings, which the core keeps in its database. */
export function settingsHandlers({ db, logger, configurationMayHaveChanged }: SettingsDependencies): SettingsHandlers {
  function change(changes: SettingChanges, { afterResponse, publish }: CallContext): MethodResult<"settings.set"> {
    const keys = writeSettings(db, changes, logger)
    if (keys.length > 0) {
      configurationMayHaveChanged()
      // Said once whoever asked has the answer, and only of a change that changed something.
      afterResponse(() => publish("settings.changed", { keys }))
    }
    return { settings: readSettings(db, logger) }
  }

  return {
    "settings.get": () => ({ settings: readSettings(db, logger) }),
    // The schema of each of the two has refused every key its caller may not change before the call comes here.
    "settings.update": ({ changes }, context) => change(changes, context),
    "settings.set": ({ changes }, context) => change(changes, context)
  }
}
