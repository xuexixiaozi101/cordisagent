/**
 * Serialise mutations that target the same file. Reads stay concurrent; this
 * queue only protects `write` and `edit`, where two agents sharing a registry
 * could otherwise interleave read-modify-write cycles.
 *
 * @module @cordisjs/plugin-agent/file-mutation-queue
 */

/** Per-key promise chain used by the built-in file tools. */
export class FileMutationQueue {
  private readonly tails = new Map<string, Promise<unknown>>()

  /** Run `task` after every earlier task for `key` has settled. */
  run<T>(key: string, task: () => T | Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(task)
    this.tails.set(key, next)
    return next.finally(() => {
      if (this.tails.get(key) === next) this.tails.delete(key)
    })
  }
}

export default FileMutationQueue
