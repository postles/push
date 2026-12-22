import { performance } from "node:perf_hooks"

import { type Adapter, type AdapterFactory } from "./adapter"
import { createAdmAdapter } from "./adm/adapter"
import { createApnsAdapter } from "./apns/adapter"
import {
  ClientClosedError,
  InvalidMessageError,
  PayloadTooLargeError,
  TransportError,
} from "./errors"
import { createFcmAdapter } from "./fcm/adapter"
import { observe } from "./hooks"
import { type AdapterLease, leaseAdapter } from "./pool"
import { resolveTarget } from "./targets"
import {
  type CloseOptions,
  type ConnectionEvent,
  type DeliveryResult,
  type Platform,
  type PlatformConfigs,
  type PushClient,
  type PushClientConfig,
  type PushHooks,
  type PushInput,
  type PushMessage,
  type PushTarget,
  type SendOptions,
  type SendResult,
} from "./types"
import { createWebAdapter } from "./web/adapter"

export const DEFAULT_CONCURRENCY = 100

const factories: { [P in Platform]?: AdapterFactory<P> } = {
  apns: createApnsAdapter,
  fcm: createFcmAdapter,
  web: createWebAdapter,
  adm: createAdmAdapter,
}

const PLATFORMS = Object.keys(factories) as Platform[]

export interface ClientOptions {
  hooks?: PushHooks
}

export function createPushClient(config: PushClientConfig): PushClient {
  const leases = PLATFORMS.flatMap((platform) => {
    const lease = leasePlatform(platform, config, config)
    return lease ? [[platform, lease] as const] : []
  })
  const adapters = Object.fromEntries(
    leases.map(([platform, lease]) => [platform, lease.adapter]),
  )
  return createClient(adapters, config, async (options) => {
    await Promise.all(leases.map(([, lease]) => lease.release(options)))
  })
}

function leasePlatform<P extends Platform>(
  platform: P,
  configs: Partial<PlatformConfigs>,
  { hooks }: PushClientConfig,
): AdapterLease | undefined {
  const platformConfig: PlatformConfigs[P] | undefined = configs[platform]
  const factory: AdapterFactory<P> | undefined = factories[platform]
  if (!platformConfig || !factory) return undefined
  const onConnection = hooks?.onConnection
  const onEvent =
    onConnection &&
    ((event: ConnectionEvent) => void observe(() => onConnection(event)))
  const options = { onEvent }
  return leaseAdapter(
    platform,
    platformConfig,
    () => factory(platformConfig, options),
    options,
  )
}

export function createClient(
  adapters: Partial<Record<Platform, Adapter>>,
  { hooks = {} }: ClientOptions = {},
  onClose: (options?: CloseOptions) => Promise<void> = async (options) => {
    await Promise.all(
      Object.values(adapters).map((adapter) => adapter.close(options)),
    )
  },
): PushClient {
  const { onRequest, onResult } = hooks
  let closed = false

  const assertOpen = () => {
    if (closed) throw new ClientClosedError()
  }

  const sendOne = async (
    input: PushInput,
    message: PushMessage,
    signal?: AbortSignal,
  ): Promise<SendResult> => {
    signal?.throwIfAborted()
    const target = resolveTarget(input)
    if (input === "") {
      const result: SendResult = {
        status: "invalid_token",
        target,
        durationMs: 0,
      }
      if (onResult) await observe(() => onResult(result))
      return result
    }
    const adapter = adapters[target.platform]
    let result: SendResult
    if (adapter) {
      if (onRequest) await observe(() => onRequest({ target, message }))
      const started = performance.now()
      const sent = await sendWith(adapter, target, message, signal)
      result = { ...sent, durationMs: performance.now() - started }
    } else {
      const reason = "not_configured"
      result = { status: "rejected", reason, target, durationMs: 0 }
    }
    if (onResult) await observe(() => onResult(result))
    return result
  }

  const sendAll = (
    targets: AsyncIterable<PushInput> | Iterable<PushInput>,
    message: PushMessage,
    { signal, concurrency = DEFAULT_CONCURRENCY }: SendOptions,
  ) => {
    assertOpen()
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError("concurrency must be an integer of at least 1")
    }
    return run(targets, concurrency, (input) => sendOne(input, message, signal))
  }

  return {
    async send(targets, message, options = {}) {
      const results = new Array<SendResult>(targets.length)
      for await (const [index, result] of sendAll(targets, message, options)) {
        results[index] = result
      }
      return results
    },

    async *sendStream(targets, message, options = {}) {
      for await (const [, result] of sendAll(targets, message, options)) {
        yield result
      }
    },

    stats() {
      return Object.assign(
        {},
        ...Object.values(adapters).map((adapter) => adapter.stats?.()),
      )
    },

    async close(options) {
      if (closed) return
      closed = true
      await onClose(options)
    },
  }
}

async function* run(
  targets: AsyncIterable<PushInput> | Iterable<PushInput>,
  concurrency: number,
  send: (input: PushInput) => Promise<SendResult>,
): AsyncGenerator<[number, SendResult]> {
  const source = (async function* () {
    yield* targets
  })()
  const completed: Array<[number, SendResult]> = []
  let pull: Promise<IteratorResult<PushInput, void>> | undefined
  let failure: { error: unknown } | undefined
  let wake = () => {}
  let inFlight = 0
  let pulled = 0
  let exhausted = false

  const start = (input: PushInput) => {
    const index = pulled++
    inFlight++
    send(input)
      .then(
        (result) => {
          completed.push([index, result])
        },
        (error: unknown) => {
          failure ??= { error }
        },
      )
      .finally(() => {
        inFlight--
        wake()
      })
  }

  try {
    while (true) {
      if (failure) throw failure.error
      const entry = completed.shift()
      if (entry) {
        yield entry
        continue
      }
      if (!exhausted && inFlight < concurrency) pull ??= source.next()
      if (!pull && inFlight === 0) return

      const settled = new Promise<undefined>((resolve) => {
        wake = () => resolve(undefined)
      })
      const next = await Promise.race(pull ? [pull, settled] : [settled])
      if (!next) continue
      pull = undefined
      if (next.done) exhausted = true
      else start(next.value)
    }
  } finally {
    const closing = source.return(undefined)
    if (pull) {
      pull.catch(() => {})
      closing.catch(() => {})
    } else {
      await closing
    }
  }
}

async function sendWith(
  adapter: Adapter,
  target: PushTarget,
  message: PushMessage,
  signal?: AbortSignal,
): Promise<DeliveryResult> {
  try {
    return await adapter.send(target, message, { signal })
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof InvalidMessageError) {
      return {
        status: "rejected",
        reason:
          error instanceof PayloadTooLargeError
            ? "payload_too_large"
            : "invalid_message",
        detail: error.message,
        cause: error,
        target,
      }
    }
    if (!(error instanceof TransportError)) return unexpected(error, target)
    const { reason, retryAfterSeconds, written } = error
    return {
      status: written ? "uncertain" : "retryable",
      ...(reason && { reason }),
      ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
      target,
    }
  }
}

const INVALID_VALUE =
  /^ERR_(INVALID_CHAR|HTTP_INVALID_HEADER_VALUE|HTTP2_INVALID_HEADER_VALUE)$/

function unexpected(error: unknown, target: PushTarget): DeliveryResult {
  const cause = error instanceof Error ? error : new Error(String(error))
  if (INVALID_VALUE.test((cause as NodeJS.ErrnoException).code ?? "")) {
    const reason = "invalid_message"
    return { status: "rejected", reason, detail: cause.message, cause, target }
  }
  return { status: "uncertain", detail: cause.message, cause, target }
}
