import { WORKER_TASKS } from "../../../src/connectors/localfs/tasks"
import { serveWorkerTasks } from "../../../src/platform/workers"

// The core's own tasks, served as the core's script serves them, from source the thread reads through tsx.
serveWorkerTasks(WORKER_TASKS)
