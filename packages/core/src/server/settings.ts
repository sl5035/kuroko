import type { MethodResult, SettingChanges } from "@kuroko/protocol"
import type { Logger } from "../platform/logger"
import type { Db } from "../store/database"
import { readSettings, writeSettings } from "../store/settings"
import type { CallContext, ServiceHandlers } from "./rpc"

type SettingsHandlers = Pick<ServiceHandlers, "settings.get" | "settings.update" | "settings.set">

/** The methods that read and change the product settings, which the core keeps in its database. */
export function settingsHandlers({ db, logger }: { db: Db; logger: Logger }): SettingsHandlers {
  function change(changes: SettingChanges, { afterResponse, publish }: CallContext): MethodResult<"settings.set"> {
    const keys = writeSettings(db, changes, logger)
    // Said once whoever asked has the answer, and only of a change that changed something.
    if (keys.length > 0) afterResponse(() => publish("settings.changed", { keys }))
    return { settings: readSettings(db, logger) }
  }

  return {
    "settings.get": () => ({ settings: readSettings(db, logger) }),
    // The schema of each of the two has refused every key its caller may not change before the call comes here.
    "settings.update": ({ changes }, context) => change(changes, context),
    "settings.set": ({ changes }, context) => change(changes, context)
  }
}
