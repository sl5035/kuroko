import type { SetupLink } from "../../shared/setup"
import { errorLabel, type Logger } from "../services/logger"

/** Where Kuroko's own page about connecting each source is read. */
const SETUP_PAGES = "https://github.com/sl5035/kuroko/blob/main/docs/setup"
/** The pane of System Settings that lists what each app may do, by the anchor of one of its lists. */
const PRIVACY_PANE = "x-apple.systempreferences:com.apple.preference.security"

/**
 * The app a user creates at Slack for Kuroko: five scopes for their own user that only read, no bot, no event, and no token
 * rotation, which could not be turned off again and whose tokens Kuroko refuses.
 */
const SLACK_MANIFEST = {
  _metadata: { major_version: 1 },
  display_information: {
    name: "Kuroko (personal)",
    description: "Reads the conversations I choose into Kuroko on my own Mac. Read-only."
  },
  oauth_config: { scopes: { user: ["channels:history", "groups:history", "channels:read", "groups:read", "users:read"] } },
  settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false }
}

/** The address of each page the setup guide opens. The pages about a source are the ones its set-up page gives, which a test holds them to. */
export const SETUP_ADDRESSES: Readonly<Record<SetupLink, string>> = {
  "openai-keys": "https://platform.openai.com/api-keys",
  "anthropic-keys": "https://platform.claude.com/settings/keys",
  "assemblyai-keys": "https://www.assemblyai.com/dashboard/home",
  "deepgram-keys": "https://console.deepgram.com",
  // Slack's form for a new app, with the manifest filled in.
  "slack-app": `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(SLACK_MANIFEST))}`,
  // GitHub's form for a fine-grained token, with a name, a year to live and the three read-only permissions filled in.
  "github-token":
    "https://github.com/settings/personal-access-tokens/new?name=Kuroko&description=Read-only+access+for+Kuroko&expires_in=366&issues=read&pull_requests=read&metadata=read",
  "linear-keys": "https://linear.app/settings/account/security",
  "notion-tokens": "https://www.notion.so/developers/tokens",
  "notion-connections": "https://app.notion.com/developers/connections",
  "google-client": "https://console.cloud.google.com/auth/overview/personal?clientType=desktop&isAgent=true",
  "google-apis": "https://console.cloud.google.com/flows/enableapi?apiid=calendar-json.googleapis.com,calendarmcp.googleapis.com",
  "microphone-settings": `${PRIVACY_PANE}?Privacy_Microphone`,
  // System audio is allowed in the list of the apps that may record the screen and system audio.
  "audio-settings": `${PRIVACY_PANE}?Privacy_ScreenCapture`,
  "about-slack": `${SETUP_PAGES}/slack.md`,
  "about-github": `${SETUP_PAGES}/github.md`,
  "about-linear": `${SETUP_PAGES}/linear.md`,
  "about-notion": `${SETUP_PAGES}/notion.md`,
  "about-google": `${SETUP_PAGES}/google.md`,
  "about-folders": `${SETUP_PAGES}/folders.md`
}

export interface SetupLinkOpenerDeps {
  /** Opens an address in the system browser, or in the app macOS has for it. */
  openExternal(address: string): Promise<void>
  logger: Pick<Logger, "info" | "warn">
}

const SCOPE = "setup"

/**
 * Makes what opens a page of the setup guide, and answers whether it did. A window names the page and never an address:
 * only an address of the list above is opened.
 */
export function setupLinkOpener({ openExternal, logger }: SetupLinkOpenerDeps): (link: SetupLink) => Promise<boolean> {
  return async (link) => {
    try {
      await openExternal(SETUP_ADDRESSES[link])
    } catch (err) {
      logger.warn(SCOPE, "link_not_opened", { link, error: errorLabel(err) })
      return false
    }
    logger.info(SCOPE, "link_opened", { link })
    return true
  }
}
