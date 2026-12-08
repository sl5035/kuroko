/** The user scopes the app is made with: to read the channels' history and names, and who people are. */
export const CHANNEL_SCOPES = ["channels:history", "groups:history", "channels:read", "groups:read", "users:read"] as const
/** What reading direct messages and group direct messages adds to them. */
export const DIRECT_MESSAGE_SCOPES = ["im:history", "mpim:history", "im:read", "mpim:read"] as const

/** The manifest a user creates their own Slack app from: user scopes only, no bot, no socket, a token that never rotates. */
export function slackManifest({ directMessages }: { directMessages: boolean }): {
  _metadata: { major_version: 1 }
  display_information: { name: string; description: string }
  oauth_config: { scopes: { user: string[] } }
  settings: { org_deploy_enabled: false; socket_mode_enabled: false; token_rotation_enabled: false }
} {
  return {
    _metadata: { major_version: 1 },
    display_information: {
      name: "Kuroko (personal)",
      description: "Reads the conversations I choose into Kuroko on my own Mac. Read-only."
    },
    oauth_config: { scopes: { user: [...CHANNEL_SCOPES, ...(directMessages ? DIRECT_MESSAGE_SCOPES : [])] } },
    settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false }
  }
}
