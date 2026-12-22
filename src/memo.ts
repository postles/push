export class MessageCache<T> {
  private readonly entries = new WeakMap<object, Map<string, T>>()

  get(
    message: object,
    key: string,
    build: () => T,
    isFresh: (entry: T) => boolean = () => true,
  ): T {
    let byKey = this.entries.get(message)
    if (!byKey) this.entries.set(message, (byKey = new Map()))
    const cached = byKey.get(key)
    if (cached !== undefined && isFresh(cached)) return cached
    const entry = build()
    byKey.set(key, entry)
    return entry
  }
}

export class LruMap<K, V> {
  private readonly entries = new Map<K, V>()
  private readonly limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  get size(): number {
    return this.entries.size
  }

  get(key: K, build: () => V): V {
    let value = this.entries.get(key)
    if (value === undefined) value = build()
    else this.entries.delete(key)
    this.entries.set(key, value)
    if (this.entries.size > this.limit) {
      this.entries.delete(this.entries.keys().next().value as K)
    }
    return value
  }
}
