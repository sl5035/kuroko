import { createQuestionWatch, type CandidateListener, type QuestionWatch } from "../live/questions/watch"
import type { Budget } from "../models/budget"
import type { ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import { resolveName } from "../store/aliases"
import type { Db } from "../store/database"
import { readSettings } from "../store/settings"

export interface QuestionWiring {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  runner: Pick<ModelRunner, "stream">
  listener: CandidateListener
  budget: Pick<Budget, "standing">
}

/** The watch for questions in a core's meetings: on while `meeting.suggestions` is `chips`, with names as the store resolves them. */
export function createCoreQuestionWatch({ db, logger, ...rest }: QuestionWiring): QuestionWatch {
  return createQuestionWatch({
    db,
    logger,
    ...rest,
    enabled: () => readSettings(db, logger)["meeting.suggestions"] === "chips",
    lookUp: (name) => resolveName(db, name)
  })
}
