import { dialog, type BaseWindow } from "electron"
import fs from "node:fs"
import path from "node:path"
import type { SourceName } from "@kuroko/protocol"
import { t } from "../../shared/i18n"
import type { SourceFolderReply } from "../../shared/ipc"
import type { SourceAccounts } from "./accounts"

/** The source that reads a folder on this Mac. Its account is made only for a folder chosen in the shell's own dialog. */
export const FOLDER_SOURCE: SourceName = "localfs"

/** The most UTF-16 units the core takes in an account's name. */
const MOST_LABEL_UNITS = 100

/**
 * What a folder's account is called when no name was typed: the folder's own name, cut to its first 100 units without splitting
 * a pair, or "A folder" for the disk's root, which has none.
 */
export function folderLabel(folder: string): string {
  const name = path.basename(folder)
  if (name === "") return t("A folder")
  const cut = name.slice(0, MOST_LABEL_UNITS)
  // The first half of a pair is no character by itself: the name ends before it.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}

/** The real path of what the dialog answered, or null where that is no folder, or nothing any more. */
function realFolder(chosen: string): string | null {
  try {
    const folder = fs.realpathSync.native(chosen)
    return fs.statSync(folder).isDirectory() ? folder : null
  } catch {
    // Gone or out of reach since it was chosen: as little a folder to add as a file is.
    return null
  }
}

/**
 * Has the user choose a folder in the shell's own dialog, over the window that asked, and connects it as an account with no
 * credential: a window never names a path. A dialog that is cancelled asks the core nothing.
 */
export async function connectChosenFolder(
  accounts: Pick<SourceAccounts, "connect">,
  window: BaseWindow,
  label: string | undefined
): Promise<SourceFolderReply> {
  const chosen = await dialog.showOpenDialog(window, { properties: ["openDirectory"], buttonLabel: t("Add") })
  if (chosen.canceled || chosen.filePaths.length === 0) return { ok: false, cancelled: true }
  const folder = realFolder(chosen.filePaths[0])
  if (folder === null) return { ok: false, error: { code: "invalid_params" } }
  return accounts.connect({ source: FOLDER_SOURCE, label: label ?? folderLabel(folder), secrets: {}, options: { path: folder } })
}
