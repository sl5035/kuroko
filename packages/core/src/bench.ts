/**
 * What the evaluation takes of the core's own parts, under the package's name: a benchmark's store, embedding work and searches, how far
 * a search looks, the reader of the environment's keys, a provider's failure and how long a role's calls took. It only hands them on;
 * nothing in the core imports it.
 */
export { searchKeyword, STOP_WORD_COUNT } from "./index/keyword"
export { createRetriever, LEG_DEPTH, searchDepths } from "./index/retrieval"
export { searchVectors } from "./index/vectors"
export { embedBatch, queueAllUnembedded, vectorIndexInUse } from "./ingest/embed"
export { ProviderError, type LlmEvent, type ModelRunner } from "./models/types"
export { KurokoError } from "./platform/errors"
export type { Logger } from "./platform/logger"
export { homePaths, prepareHome } from "./platform/paths"
export { seededRandom, type Random } from "./platform/random"
export { secretsFromEnv } from "./platform/secrets"
export {
  callTimes,
  fullTable,
  insertAccount,
  openStore,
  vectorBytes,
  writeChunk,
  type CallTime,
  type ChunkRow,
  type Db,
  type VectorIndex
} from "./store/index"
