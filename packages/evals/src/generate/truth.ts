import type { Happening } from "../world/timeline"

/** A value a field took, with the moment it began to hold; it held until the next one began. */
export interface Held {
  value: string
  from: string
}

/** A task as the timeline leaves it: every value each of its three fields has had, oldest first. */
export interface TaskTruth {
  key: string
  title: string
  assignee: Held[]
  dueDate: Held[]
  status: Held[]
}

/** One decision on a topic; a later one on the same topic replaces it. */
export interface Settled {
  value: string
  at: string
  statedIn: string
}

/** Applies what happened to the tasks, in order, and answers with each task's whole history, in the order they were made. */
export function tasksIn(timeline: readonly Happening[]): TaskTruth[] {
  const tasks = new Map<string, TaskTruth>()
  for (const happening of timeline) {
    if (happening.type === "task.created") {
      const { task, title, at } = happening
      const held = (value: string): Held[] => [{ value, from: at }]
      tasks.set(task, {
        key: task,
        title,
        assignee: held(happening.assignee),
        dueDate: held(happening.dueDate),
        status: held(happening.status)
      })
    }
    if (happening.type === "task.changed") {
      const task = tasks.get(happening.task)
      if (task === undefined) throw new Error(`the task ${happening.task} changes before it is made`)
      task[happening.field].push({ value: happening.to, from: happening.at })
    }
  }
  return [...tasks.values()]
}

/** What was settled on each topic, oldest first. */
export function decisionsIn(timeline: readonly Happening[]): Map<string, Settled[]> {
  const topics = new Map<string, Settled[]>()
  for (const happening of timeline) {
    if (happening.type !== "decision.made") continue
    const { topic, value, at, statedIn } = happening
    topics.set(topic, [...(topics.get(topic) ?? []), { value, at, statedIn }])
  }
  return topics
}

/**
 * Of the values a field or a topic has had, oldest first, those that held before the one the last replaced, each once
 * and where it first held; one that came back as the last value, or as the one it replaced, is not among them.
 */
export function heldEarlier(values: readonly string[]): string[] {
  const [last, replaced] = [values.at(-1), values.at(-2)]
  return [...new Set(values.slice(0, -2))].filter((value) => value !== last && value !== replaced)
}
