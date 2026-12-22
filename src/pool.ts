import { createHash } from "node:crypto"

import { type Adapter, type AdapterOptions } from "./adapter"
import { normalizePem } from "./jwt"
import { type CloseOptions, type Platform } from "./types"

interface Closable {
  close(options?: CloseOptions): Promise<void>
}

interface PoolEntry {
  value: Closable
  refs: number
}

export interface Lease<T extends Closable> {
  value: T
  release(options?: CloseOptions): Promise<void>
}

export interface AdapterLease {
  adapter: Adapter
  release(options?: CloseOptions): Promise<void>
}

const pool = new Map<string, PoolEntry>()

export function share<T extends Closable>(
  key: string,
  create: () => T,
): Lease<T> {
  let entry = pool.get(key)
  if (!entry) {
    entry = { value: create(), refs: 0 }
    pool.set(key, entry)
  }
  entry.refs++

  const leased = entry
  let released = false
  return {
    value: leased.value as T,
    async release(options) {
      if (released) return
      released = true
      leased.refs--
      if (leased.refs > 0) return
      pool.delete(key)
      await leased.value.close(options)
    },
  }
}

export function leaseAdapter(
  platform: Platform,
  config: unknown,
  create: () => Adapter,
  options: AdapterOptions = {},
): AdapterLease {
  const key = `${platform}:${hash(config)}:${transportKey(options)}`
  const { value, release } = share(key, create)
  return { adapter: value, release }
}

export function transportKey({
  onEvent,
  now,
  ...transport
}: AdapterOptions): string {
  return hash(transport)
}

function hash(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex")
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (typeof value === "string" && value.includes("-----BEGIN")) {
    return JSON.stringify(normalizePem(value))
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  const fields = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
  return `{${fields.join(",")}}`
}
