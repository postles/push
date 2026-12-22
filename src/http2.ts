import http2 from "node:http2"
import { setTimeout as delay } from "node:timers/promises"

import { TransportError } from "./errors"
import {
  aborted,
  closedError,
  connectionFailed,
  isOutOfStreams,
  streamError,
  transportError,
} from "./http2-errors"

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_CONNECTIONS = 4
export const DEFAULT_PING_INTERVAL_MS = 30_000
export const DEFAULT_PING_TIMEOUT_MS = 5_000
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000
export const DEFAULT_MAX_STREAMS_PER_CONNECTION = 2 ** 29
export const DEFAULT_CLOSE_TIMEOUT_MS = 10_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
export const MAX_RESPONSE_BYTES = 64 * 1024
const DEFAULT_MAX_CONCURRENT_STREAMS = 100

export interface Http2ClientOptions {
  /** TLS and HTTP/2 settings passed to `http2.connect`, e.g. `ca` for a test server. */
  connect?: http2.SecureClientSessionOptions
  /** Limit for the whole request, including the wait for a free stream. */
  timeoutMs?: number
  /** Time for a new session to receive the server's SETTINGS. */
  connectTimeoutMs?: number
  maxConnections?: number
  pingIntervalMs?: number
  pingTimeoutMs?: number
  /** Time without streams before a session is closed. */
  idleTimeoutMs?: number
  /** Streams after which a session is closed, well before it runs out of IDs. */
  maxStreamsPerConnection?: number
  onEvent?: (event: Http2Event) => void
}

export interface Http2Event {
  type: Http2EventType
  origin: string
  /** The GOAWAY error code. */
  code?: number
}

export type Http2EventType =
  "connect" | "goaway" | "ping_timeout" | "idle_close" | "rotate" | "close"

export interface Http2Request {
  method?: string
  headers?: http2.OutgoingHttpHeaders
  body?: string | Uint8Array
  timeoutMs?: number
  signal?: AbortSignal
}

export interface Http2Response {
  status: number
  headers: http2.IncomingHttpHeaders
  body: string
}

interface Origin {
  name: string
  connections: Connection[]
  waiting: PromiseWithResolvers<Connection>[]
}

interface Connection {
  origin: Origin
  session: http2.ClientHttp2Session
  connected: boolean
  inFlight: number
  opened: number
  lastStreamId: number
  error?: Error
  idle?: NodeJS.Timeout
  ping: NodeJS.Timeout
  handshake: NodeJS.Timeout
}

export class Http2Client {
  private readonly origins = new Map<string, Origin>()
  private readonly pending = new Set<Promise<Http2Response>>()
  private readonly options: Required<Omit<Http2ClientOptions, "onEvent">>
  private readonly onEvent?: (event: Http2Event) => void
  private closing = false

  constructor({ onEvent, ...options }: Http2ClientOptions = {}) {
    this.onEvent = onEvent
    this.options = {
      connect: options.connect ?? {},
      timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      maxConnections: options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
      pingIntervalMs: options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS,
      pingTimeoutMs: options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS,
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      maxStreamsPerConnection:
        options.maxStreamsPerConnection ?? DEFAULT_MAX_STREAMS_PER_CONNECTION,
    }
  }

  /** Sends one request, re-sending it once if the server refused it unprocessed. */
  async request(
    url: string | URL,
    request: Http2Request = {},
  ): Promise<Http2Response> {
    const { origin, pathname, search } = new URL(url)
    const headers = {
      ...request.headers,
      ":method": request.method ?? "POST",
      ":path": pathname + search,
    }
    const controller = new AbortController()
    const { signal } = controller
    const onAbort = () => controller.abort(request.signal?.reason)
    const timer = setTimeout(() => {
      const error = transportError("timeout", "HTTP/2 request timed out")
      controller.abort(error)
    }, request.timeoutMs ?? this.options.timeoutMs)
    if (request.signal?.aborted) onAbort()
    request.signal?.addEventListener("abort", onAbort, { once: true })

    const attempt = async () => {
      const connection = await this.acquire(origin, signal)
      return this.exchange(connection, headers, request.body, signal)
    }
    const pending = attempt().catch((error: unknown) => {
      if (
        error instanceof TransportError &&
        error.reason === "refused_stream"
      ) {
        return attempt()
      }
      throw error
    })
    this.pending.add(pending)
    try {
      return await pending
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener("abort", onAbort)
      this.pending.delete(pending)
    }
  }

  stats(): Record<string, Record<"sessions" | "streams" | "waiting", number>> {
    return Object.fromEntries(
      [...this.origins.values()].map(({ name, connections, waiting }) => {
        const streams = connections.reduce((sum, c) => sum + c.inFlight, 0)
        const counts = { sessions: connections.length, streams }
        return [name, { ...counts, waiting: waiting.length }]
      }),
    )
  }

  /** Stops new requests, lets in-flight ones finish, then destroys every session. */
  async close({ timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS } = {}): Promise<void> {
    this.closing = true
    const sessions: http2.ClientHttp2Session[] = []
    for (const { connections, waiting } of this.origins.values()) {
      for (const waiter of waiting.splice(0)) waiter.reject(closedError())
      for (const { session } of connections) sessions.push(session)
    }
    for (const session of sessions) session.close()
    const deadline = delay(timeoutMs, undefined, { ref: false })
    await Promise.race([Promise.allSettled(this.pending), deadline])
    for (const session of sessions) session.destroy()
  }

  private acquire(name: string, signal: AbortSignal): Promise<Connection> {
    if (signal.aborted) return Promise.reject(signal.reason)
    if (this.closing) return Promise.reject(closedError())
    const origin = this.origins.get(name) ?? {
      name,
      connections: [],
      waiting: [],
    }
    this.origins.set(name, origin)
    const waiter = Promise.withResolvers<Connection>()
    origin.waiting.push(waiter)
    const onAbort = () => {
      const index = origin.waiting.indexOf(waiter)
      if (index === -1) return
      origin.waiting.splice(index, 1)
      waiter.reject(signal.reason)
    }
    signal.addEventListener("abort", onAbort, { once: true })
    this.drain(origin)
    return waiter.promise
  }

  private drain(origin: Origin): void {
    while (origin.waiting.length > 0) {
      const connection = this.pick(origin)
      if (!connection) {
        const open = origin.connections.filter(isUsable).length
        if (open < this.options.maxConnections) this.connect(origin)
        return
      }
      connection.inFlight++
      connection.opened++
      clearTimeout(connection.idle)
      origin.waiting.shift()?.resolve(connection)
    }
  }

  private pick(origin: Origin): Connection | undefined {
    let best: Connection | undefined
    let bestFree = 0
    for (const connection of origin.connections) {
      const { session, connected, inFlight, opened } = connection
      if (!connected || !isUsable(connection)) continue
      if (opened >= this.options.maxStreamsPerConnection) continue
      const limit = session.remoteSettings.maxConcurrentStreams
      const free = (limit ?? DEFAULT_MAX_CONCURRENT_STREAMS) - inFlight
      if (free > bestFree) [best, bestFree] = [connection, free]
    }
    return best
  }

  private connect(origin: Origin): void {
    const { connect, pingIntervalMs, connectTimeoutMs } = this.options
    const session = http2.connect(origin.name, connect)
    const ping = setInterval(() => this.ping(connection), pingIntervalMs)
    const handshake = setTimeout(() => {
      connection.error ??= new Error("HTTP/2 connect timed out")
      session.destroy()
    }, connectTimeoutMs)
    const connection: Connection = {
      origin,
      session,
      connected: false,
      inFlight: 0,
      opened: 0,
      lastStreamId: Infinity,
      ping: ping.unref(),
      handshake: handshake.unref(),
    }
    origin.connections.push(connection)

    session.on("remoteSettings", () => {
      clearTimeout(handshake)
      if (!connection.connected) this.emit(connection, "connect")
      connection.connected = true
      this.drain(origin)
      if (connection.inFlight === 0) this.idle(connection)
    })
    session.on("goaway", (code: number, lastStreamId: number) => {
      connection.lastStreamId = lastStreamId
      this.emit(connection, "goaway", code)
      process.nextTick(() => this.release(connection, 0))
    })
    session.on("error", (error: Error) => (connection.error = error))
    session.on("close", () => {
      this.forget(connection)
      this.emit(connection, "close")
      if (connection.connected) return this.drain(origin)
      if (origin.connections.some(isUsable)) return
      const error = connectionFailed(connection.error)
      for (const waiter of origin.waiting.splice(0)) waiter.reject(error)
    })
  }

  private exchange(
    connection: Connection,
    headers: http2.OutgoingHttpHeaders,
    body: string | Uint8Array | undefined,
    signal: AbortSignal,
  ): Promise<Http2Response> {
    return new Promise((resolve, reject) => {
      let stream: http2.ClientHttp2Stream
      try {
        stream = connection.session.request(headers, { signal })
      } catch (error) {
        this.release(connection)
        const closed = transportError("refused_stream", "HTTP/2 session closed")
        return reject(isUsable(connection) ? error : closed)
      }
      const body = new ResponseBody()
      let response: http2.IncomingHttpHeaders | undefined
      let ended = false
      let failure: Error | undefined
      stream.on("response", (received) => (response = received))
      stream.on("data", (chunk: Buffer) => {
        if (!body.add(chunk)) stream.close(http2.constants.NGHTTP2_CANCEL)
      })
      stream.on("end", () => (ended = true))
      stream.on("error", (error) => (failure = error))
      stream.on("close", () => {
        this.release(connection)
        if (signal.aborted) return reject(aborted(signal.reason, stream))
        if (body.overflow) return reject(body.overflow)
        if (!response || !ended) {
          if (isOutOfStreams(failure)) this.rotate(connection)
          return reject(streamError(stream, failure, connection.lastStreamId))
        }
        try {
          const status = Number(response[":status"])
          resolve({ status, headers: response, body: body.text() })
        } catch (error) {
          reject(transportError("reset", String(error), error, true))
        }
      })
      stream.end(body)
    })
  }

  private release(connection: Connection, finished = 1): void {
    connection.inFlight -= finished
    const { opened } = connection
    if (opened >= this.options.maxStreamsPerConnection) this.rotate(connection)
    if (connection.inFlight === 0 && !isUsable(connection)) {
      this.forget(connection)
    } else if (connection.inFlight === 0 && finished > 0) {
      this.idle(connection)
    }
    this.drain(connection.origin)
  }

  private idle(connection: Connection): void {
    clearTimeout(connection.idle)
    connection.idle = setTimeout(() => {
      this.emit(connection, "idle_close")
      connection.session.close()
      this.forget(connection)
    }, this.options.idleTimeoutMs).unref()
  }

  private ping(connection: Connection): void {
    const { session } = connection
    if (!connection.connected || !isUsable(connection)) return
    const timer = setTimeout(() => {
      this.emit(connection, "ping_timeout")
      session.destroy()
    }, this.options.pingTimeoutMs).unref()
    session.ping(() => clearTimeout(timer))
  }

  private rotate(connection: Connection): void {
    if (!isUsable(connection)) return
    this.emit(connection, "rotate")
    connection.session.close()
  }

  private forget(connection: Connection): void {
    clearInterval(connection.ping)
    clearTimeout(connection.idle)
    clearTimeout(connection.handshake)
    const { origin } = connection
    const index = origin.connections.indexOf(connection)
    if (index !== -1) origin.connections.splice(index, 1)
    if (origin.connections.length === 0 && origin.waiting.length === 0) {
      this.origins.delete(origin.name)
    }
  }

  private emit(connection: Connection, type: Http2EventType, code?: number) {
    this.onEvent?.({ type, origin: connection.origin.name, code })
  }
}

function isUsable({ session }: Connection): boolean {
  return !session.closed && !session.destroyed
}

export class ResponseBody {
  private readonly chunks: Buffer[] = []
  private size = 0
  overflow?: TransportError

  add(chunk: Buffer): boolean {
    if (this.overflow) return false
    this.size += chunk.length
    if (this.size > MAX_RESPONSE_BYTES) {
      const message = `Response body is over ${MAX_RESPONSE_BYTES} bytes`
      this.overflow = transportError("reset", message, undefined, true)
      this.chunks.length = 0
      return false
    }
    this.chunks.push(chunk)
    return true
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8")
  }
}
