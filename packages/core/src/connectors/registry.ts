import { describeIssues, isSourceName, RpcError, type SourceName, type SourceSecretSlot } from "@kuroko/protocol"
import { z } from "zod"
import type { Clock } from "../platform/clock"
import type { Files } from "../platform/files"
import type { AllowList, Http, RateProfile } from "../platform/http"
import type { Logger } from "../platform/logger"
import type { WebSockets } from "../platform/websockets"
import type { Workers } from "../platform/workers"
import { isoTimeSchema, type Connector } from "./contract"
import { createFixtureConnector, fixtureOptionsSchema } from "./fixture/index"
import { GITHUB_HOSTS, GITHUB_RATE_PROFILE } from "./github/client"
import { createGithubConnector, githubOptionsSchema } from "./github/index"
import { createGoogleConnector, googleCredential, googleOptionsSchema } from "./google/index"
import { GOOGLE_HOSTS, GOOGLE_RATE_PROFILE } from "./google/token"
import { LINEAR_HOSTS, LINEAR_RATE_PROFILE } from "./linear/client"
import { createLinearConnector, linearOptionsSchema } from "./linear/index"
import { createLocalFolderConnector, localfsOptionsSchema } from "./localfs/index"
import { NOTION_HOSTS, NOTION_RATE_PROFILE } from "./notion/client"
import { createNotionConnector, notionOptionsSchema } from "./notion/index"
import { SLACK_HOSTS, SLACK_RATE_PROFILE } from "./slack/client"
import { HISTORY_MS } from "./slack/cursor"
import { createSlackConnector, slackOptionsSchema } from "./slack/index"

/** What an account is set to read. Every source takes an empty list of containers, which is "nothing chosen yet". */
export const accountConfigSchema = z.strictObject({
  /** The ids of the containers to read, each one the last check of the credential offered. */
  containers: z.array(z.string().min(1)),
  /** Nothing older than this is read; null reads everything. */
  since: isoTimeSchema.nullable(),
  /** The source's own options, by the schema its connector declares. */
  options: z.unknown()
})
export type AccountConfig = z.output<typeof accountConfigSchema>

/** What a connector is built from. */
export interface ConnectorOptions<S extends SourceName = SourceName> {
  /** The account's configuration as it was stored or sent: it is checked here, its options against the source's own schema. */
  config: unknown
  /** Opens the folder a source's options name, as the platform's `files` does. */
  files(root: string): Files
  http: Http
  sockets: WebSockets
  /** Runs a task in a thread of its own, as the platform's `workers` does: where a source parses what a stranger wrote. */
  workers: Workers
  clock: Clock
  logger: Logger
  /** One of the account's secrets, by its slot. Rejects with SecretNotHeldError while the core holds none. */
  secret(slot: SourceSecretSlot<S>): Promise<string>
  /** Where the source's requests go in place of its own address; its own address when omitted. */
  baseUrl?: string
}

/** The options a connector's builder is handed: the account's configuration has been checked. */
export type BuildOptions<S extends SourceName = SourceName> = Omit<ConnectorOptions<S>, "config"> & { config: AccountConfig }

/** What is declared beside a source's connector. */
export interface ConnectorEntry<S extends SourceName = SourceName> {
  /** Every host of the source's own address. They are on the allow-list only while an account of the source holds a credential. */
  hosts: readonly string[]
  /** How the source's responses tell of its rate limit; null for a source that makes no request. */
  rateProfile: RateProfile | null
  /** The schema of the `options` in an account's configuration. */
  optionsSchema: z.ZodType
  /** How far back before its own time a read reaches at most, in milliseconds, whatever `since` says; none for no bound. */
  historyMs?: number
  /** Builds the connector. `options.config.options` has passed `optionsSchema`. */
  build(options: BuildOptions<S>): Connector
}

/** An entry for every source the protocol names: the compiler refuses a source without one, and one without a source. */
export type ConnectorRegistry = { readonly [S in SourceName]: ConnectorEntry<S> }

/** Every source a connector exists for, with what is declared beside it. */
export const CONNECTORS: ConnectorRegistry = {
  fixture: {
    hosts: [],
    rateProfile: null,
    optionsSchema: fixtureOptionsSchema,
    build({ files, config }) {
      const { path, batchSize } = fixtureOptionsSchema.parse(config.options)
      return createFixtureConnector({ files: files(path), batchSize, containers: config.containers })
    }
  },
  linear: {
    hosts: LINEAR_HOSTS,
    rateProfile: LINEAR_RATE_PROFILE,
    optionsSchema: linearOptionsSchema,
    build({ http, clock, logger, secret, config, baseUrl }) {
      const { pageSize } = linearOptionsSchema.parse(config.options)
      return createLinearConnector({
        http,
        clock,
        logger,
        apiKey: () => secret("apiKey"),
        teams: config.containers,
        since: config.since,
        pageSize,
        baseUrl
      })
    }
  },
  github: {
    hosts: GITHUB_HOSTS,
    rateProfile: GITHUB_RATE_PROFILE,
    optionsSchema: githubOptionsSchema,
    build({ http, clock, logger, secret, config, baseUrl }) {
      const { pageSize } = githubOptionsSchema.parse(config.options)
      return createGithubConnector({
        http,
        clock,
        logger,
        token: () => secret("token"),
        repositories: config.containers,
        since: config.since,
        pageSize,
        baseUrl
      })
    }
  },
  slack: {
    hosts: SLACK_HOSTS,
    rateProfile: SLACK_RATE_PROFILE,
    optionsSchema: slackOptionsSchema,
    historyMs: HISTORY_MS,
    build({ http, clock, logger, secret, config, baseUrl }) {
      const { directMessages = false, pageSize } = slackOptionsSchema.parse(config.options)
      return createSlackConnector({
        http,
        clock,
        logger,
        userToken: () => secret("userToken"),
        conversations: config.containers,
        since: config.since,
        directMessages,
        pageSize,
        baseUrl
      })
    }
  },
  google: {
    hosts: GOOGLE_HOSTS,
    rateProfile: GOOGLE_RATE_PROFILE,
    optionsSchema: googleOptionsSchema,
    build({ http, clock, secret, baseUrl }) {
      return createGoogleConnector({ http, clock, credential: () => googleCredential(secret), baseUrl })
    }
  },
  notion: {
    hosts: NOTION_HOSTS,
    rateProfile: NOTION_RATE_PROFILE,
    optionsSchema: notionOptionsSchema,
    build({ http, clock, logger, secret, config, baseUrl }) {
      const { pageSize } = notionOptionsSchema.parse(config.options)
      return createNotionConnector({
        http,
        clock,
        logger,
        token: () => secret("token"),
        pages: config.containers,
        since: config.since,
        pageSize,
        baseUrl
      })
    }
  },
  localfs: {
    hosts: [],
    rateProfile: null,
    optionsSchema: localfsOptionsSchema,
    build({ files, workers, clock, logger, config }) {
      // A folder is read whole: an earlier since would clear the manifest, and with it the ids of moved and saved files.
      if (config.since !== null) throw new RpcError("invalid_params", "a folder is read whole: its since must be null")
      const { path, batchSize } = localfsOptionsSchema.parse(config.options)
      return createLocalFolderConnector({
        folder: path,
        files: files(path),
        workers,
        clock,
        logger,
        containers: config.containers,
        batchSize
      })
    }
  }
}

/** Where a source is reached. */
export interface SourceReach {
  /** The address to hand the source's connector as `baseUrl`; undefined for the source's own. */
  baseUrl: string | undefined
  /** The hosts to allow for the source, each with the source's rate profile. */
  hosts: readonly string[]
}

/**
 * Where a source is reached now: at its own hosts or, when the settings give an address in their place, at that
 * address's host alone. `endpoint` is what the setting `sources.endpoints` holds for the source.
 */
export function sourceReach(entry: Pick<ConnectorEntry, "hosts">, endpoint: string | undefined): SourceReach {
  if (endpoint === undefined) return { baseUrl: undefined, hosts: entry.hosts }
  return { baseUrl: endpoint, hosts: [new URL(endpoint).host] }
}

/**
 * Allows the hosts a source is reached at now, each with the source's rate profile, and answers where that is: the way to allow a source's
 * host. It revokes none: its caller revokes the hosts it was answered, before it allows again and when the source's last credential goes.
 */
export function allowSource(
  allowList: AllowList,
  entry: Pick<ConnectorEntry, "hosts" | "rateProfile">,
  endpoint: string | undefined
): SourceReach {
  const reach = sourceReach(entry, endpoint)
  for (const host of reach.hosts) allowList.allow(host, entry.rateProfile)
  return reach
}

/** Builds a source's connector, or throws RpcError: `not_found` for a source that has none, `invalid_params` for a bad config. */
export function createConnector(registry: ConnectorRegistry, source: string, options: ConnectorOptions): Connector {
  if (!isSourceName(source)) {
    // The name may be a client's own text, so the message lists the sources there are instead of repeating it.
    throw new RpcError("not_found", `no connector exists for that source; the sources are: ${Object.keys(registry).join(", ")}`)
  }
  const entry: ConnectorEntry = registry[source]
  const parsed = accountConfigSchema.extend({ options: entry.optionsSchema }).safeParse(options.config)
  if (!parsed.success) throw new RpcError("invalid_params", `the ${source} connector's config is invalid: ${describeIssues(parsed.error)}`)
  return entry.build({ ...options, config: parsed.data })
}
