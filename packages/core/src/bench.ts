/**
 * What the evaluation takes of the core's own parts, under the package's name: the store a benchmark fills, the embedding work
 * it runs, the searches it times, how far a search looks, the rule a command reads its keys from the environment by, and the
 * failure a test scripts a provider with. It only hands them on, and nothing inside the core imports it.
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
export { fullTable, insertAccount, openStore, vectorBytes, writeChunk, type ChunkRow, type Db, type VectorIndex } from "./store/index"
