import https from "node:https"
import { type LookupFunction } from "node:net"
import { setTimeout as delay } from "node:timers/promises"

import { type AdapterOptions } from "./adapter"
import {
  DEFAULT_CLOSE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  type Http2Request,
  type Http2Response,
} from "./http2"
import { closedError, transportError } from "./http2-errors"
import { ResponseBody } from "./response-body"
import { type OriginStats } from "./types"

export const DEFAULT_MAX_SOCKETS = 100
export const DEFAULT_MAX_TOTAL_SOCKETS = 256
export const DEFAULT_MAX_FREE_SOCKETS = 8
export const FREE_SOCKET_TIMEOUT_MS = 30_000

export interface HttpsRequest extends Http2Request {
  lookup?: LookupFunction
}

interface InFlight {
  written: () => boolean
  fail: (error: unknown) => void
}

/** Keep-alive HTTPS/1.1 client for services that do not offer HTTP/2. */
export class HttpsClient {
  private readonly agent: https.Agent
  private readonly timeoutMs: number
  private readonly inFlight = new Set<InFlight>()
  private readonly pending = new Set<Promise<Http2Response>>()
  private closing = false

  constructor(options: AdapterOptions = {}) {
    this.agent = new https.Agent({
      ...options.connect,
      keepAlive: true,
      maxSockets: options.maxConnections ?? DEFAULT_MAX_SOCKETS,
      maxTotalSockets: DEFAULT_MAX_TOTAL_SOCKETS,
      maxFreeSockets: DEFAULT_MAX_FREE_SOCKETS,
      timeout: FREE_SOCKET_TIMEOUT_MS,
    })
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  request(url: string, options: HttpsRequest = {}): Promise<Http2Response> {
    if (options.signal?.aborted) return Promise.reject(options.signal.reason)
    if (this.closing) return Promise.reject(closedError())
    const pending = this.exchange(url, options)
    this.pending.add(pending)
    return pending.finally(() => this.pending.delete(pending))
  }

  stats(): OriginStats {
    const count = (sockets: NodeJS.Dict<unknown[]>) =>
      Object.values(sockets).reduce((sum, list) => sum + (list?.length ?? 0), 0)
    const waiting = count(this.agent.requests)
    return {
      sessions: count(this.agent.sockets) + count(this.agent.freeSockets),
      streams: this.inFlight.size - waiting,
      waiting,
    }
  }

  async close({ timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS } = {}): Promise<void> {
    this.closing = true
    const deadline = delay(timeoutMs, undefined, { ref: false })
    await Promise.race([Promise.allSettled(this.pending), deadline])
    for (const { written, fail } of this.inFlight) {
      fail(
        written()
          ? transportError("reset", "HTTPS client closed", undefined, true)
          : closedError(),
      )
    }
    this.agent.destroy()
  }

  private exchange(
    url: string,
    { method = "POST", headers, body, signal, timeoutMs, lookup }: HttpsRequest,
  ): Promise<Http2Response> {
    const { promise, resolve, reject } = Promise.withResolvers<Http2Response>()
    const agent = this.agent
    const request = https.request(url, { method, headers, agent, lookup })
    let written = false
    const fail = (error: unknown) => {
      reject(error)
      request.destroy()
    }
    const entry: InFlight = { written: () => written, fail }
    const onAbort = () => fail(signal?.reason)
    const timer = setTimeout(() => {
      const message = "HTTPS request timed out"
      fail(transportError("timeout", message, undefined, written))
    }, timeoutMs ?? this.timeoutMs)

    this.inFlight.add(entry)
    signal?.addEventListener("abort", onAbort, { once: true })
    request.on("finish", () => {
      written = true
    })
    request.on("error", (error) => reject(socketError(error, written)))
    request.on("response", (response) => {
      const received = new ResponseBody()
      response.on("data", (chunk: Buffer) => {
        if (!received.add(chunk)) fail(received.overflow)
      })
      response.on("error", (error) => reject(socketError(error, true)))
      response.on("end", () => {
        try {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: received.text(),
          })
        } catch (error) {
          reject(transportError("reset", String(error), error, true))
        }
      })
    })
    request.end(body)

    return promise.finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      this.inFlight.delete(entry)
    })
  }
}

function socketError(error: Error, written: boolean) {
  const reason = written ? "reset" : "connection_failed"
  return transportError(reason, error.message, error, written)
}
