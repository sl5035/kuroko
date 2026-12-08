/** The user scopes the app is made with: to read the channels' history and names, and who people are. */
export const CHANNEL_SCOPES = ["channels:history", "groups:history", "channels:read", "groups:read", "users:read"] as const
/** What reading direct messages and group direct messages adds to them. */
export const DIRECT_MESSAGE_SCOPES = ["im:history", "mpim:history", "im:read", "mpim:read"] as const
