import { validateHeaderValue } from "node:http"
import http2 from "node:http2"
import { afterEach, describe, expect, it, vi } from "vitest"

import { type Adapter } from "./adapter"
import { createApnsAdapter } from "./apns/adapter"
import { createClient, createPushClient } from "./client"
import { PayloadTooLargeError } from "./errors"
import { createFcmAdapter, type FcmAdapterOptions } from "./fcm/adapter"
import { observe } from "./hooks"
import { leaseAdapter } from "./pool"
import { apns, fcm, web } from "./targets"
import { serveJson, testKeys } from "./test/fixtures"
import { createTestClient } from "./testing"
import {
  type FakeHttp2Server,
  type StreamHandler,
  startFakeHttp2Server,
} from "./test/http2-server"
import { type PushMessage, type PushTarget } from "./types"

vi.mock("./hooks", { spy: true })

const fcmConfig = {
  projectId: "demo-project",
  clientEmail: "sender@demo-project.iam.gserviceaccount.com",
  privateKey: testKeys.rsa.escapedPem,
}

let server: FakeHttp2Server | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

const fcmAdapter = (
  { origin, ca }: FakeHttp2Server,
  options: Omit<FcmAdapterOptions, "connect" | "origin" | "tokenUrl"> = {},
) =>
  createFcmAdapter(fcmConfig, {
    ...options,
    connect: { ca },
    origin,
    tokenUrl: `${origin}/token`,
  })

const answerToken =
  (handle: StreamHandler): StreamHandler =>
  (stream, headers) => {
    if (headers[":path"] !== "/token") return handle(stream, headers)
    stream.respond({ ":status": 200 })
    stream.end(JSON.stringify({ access_token: "token", expires_in: 3600 }))
  }

const delayed = (ms: number): Adapter => ({
  async send(target) {
    await new Promise((resolve) => setTimeout(resolve, ms))
    return { status: "sent", target }
  },
  async close() {},
})

describe("createPushClient", () => {
  it("accepts a raw Web Push subscription", async () => {
    const client = createTestClient()
    const subscription = {
      endpoint: "https://push.example/1",
      keys: { p256dh: "p", auth: "a" },
    }

    const [result] = await client.send([subscription], {})

    expect(result?.target).toEqual(web(subscription))
    expect(client.sends[0]?.target).toEqual(web(subscription))
  })

  it("passes an explicit VoIP target through unchanged", async () => {
    const client = createTestClient()
    const target = apns("abc123", { pushType: "voip" })

    const [result] = await client.send([target], {})

    expect(result?.target).toBe(target)
    expect(client.sends[0]?.target).toBe(target)
  })

  it("returns mixed inputs in order with full target objects", async () => {
    const client = createTestClient()
    const explicit = fcm("deadbeef")

    const results = await client.send(["aabb", explicit, "device:token"], {})

    expect(results.map(({ target }) => target)).toEqual([
      apns("aabb"),
      explicit,
      fcm("device:token"),
    ])
    expect(
      results.every(({ target }) => typeof target.platform === "string"),
    ).toBe(true)
  })

  it("returns invalid_token for an empty string without sending", async () => {
    const onResult = vi.fn()
    const client = createTestClient({ hooks: { onResult } })

    const [result] = await client.send([""], {})

    expect(result).toMatchObject({ status: "invalid_token", target: fcm("") })
    expect(client.sends).toHaveLength(0)
    expect(onResult).toHaveBeenCalledWith(result)
  })

  it("rejects a detected APNs target when APNs is not configured", async () => {
    const client = createPushClient({})

    const [result] = await client.send(["aabb"], {})

    expect(result).toMatchObject({
      status: "rejected",
      reason: "not_configured",
      target: apns("aabb"),
    })
  })

  it("accepts an async iterable of plain tokens in sendStream", async () => {
    const client = createTestClient()
    async function* tokens() {
      yield "aabb"
      yield "device:token"
    }

    const results = []
    for await (const result of client.sendStream(
      tokens(),
      {},
      { concurrency: 1 },
    )) {
      results.push(result)
    }

    expect(results.map(({ target }) => target)).toEqual([
      apns("aabb"),
      fcm("device:token"),
    ])
  })

  it("passes resolved targets to onRequest", async () => {
    const onRequest = vi.fn()
    const client = createTestClient({ hooks: { onRequest } })

    await client.send(["aabb"], { title: "Hi" })

    expect(onRequest).toHaveBeenCalledWith({
      target: apns("aabb"),
      message: { title: "Hi" },
    })
  })

  it("returns one result per target in input order", async () => {
    const client = createClient({ apns: delayed(20), fcm: delayed(0) })
    const targets = [apns("a"), fcm("b"), apns("c"), fcm("d")]

    const results = await client.send(targets, { title: "Hi" })

    expect(results.map((result) => result.target)).toEqual(targets)
  })

  it("returns not_configured for an unconfigured platform", async () => {
    const client = createPushClient({})
    const target = web({
      endpoint: "https://push.example/1",
      keys: { p256dh: "p", auth: "a" },
    })

    await expect(client.send([target], { title: "Hi" })).resolves.toEqual([
      {
        status: "rejected",
        reason: "not_configured",
        target,
        durationMs: 0,
      },
    ])
  })

  it("resolves send() when an onResult hook throws", async () => {
    const client = createClient(
      { apns: delayed(0) },
      {
        hooks: {
          onResult: () => {
            throw new Error("logger down")
          },
        },
      },
    )

    const results = await client.send([apns("a")], { title: "Hi" })

    expect(results).toMatchObject([{ status: "sent", target: apns("a") }])
  })

  it("returns a result for every target when one has an invalid header value", async () => {
    const client = createClient({
      apns: {
        async send(target) {
          if (target.platform === "apns" && target.token === "bad") {
            validateHeaderValue("apns-id", "a\nb")
          }
          return { status: "sent", target }
        },
        async close() {},
      },
    })

    const results = await client.send([apns("a"), apns("bad"), apns("b")], {
      title: "Hi",
    })

    expect(results).toMatchObject([
      { status: "sent", target: apns("a") },
      { status: "rejected", reason: "invalid_message", target: apns("bad") },
      { status: "sent", target: apns("b") },
    ])
  })

  it("rejects send() when the signal is aborted", async () => {
    const client = createClient({ apns: delayed(0) })
    const controller = new AbortController()
    controller.abort()

    await expect(
      client.send([apns("a")], { title: "Hi" }, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" })
  })

  it("sendStream keeps at most `concurrency` sends in flight and pulls lazily", async () => {
    let inFlight = 0
    let maxInFlight = 0
    let pulled = 0
    const client = createClient({
      apns: {
        async send(target) {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise((resolve) => setTimeout(resolve, 5))
          inFlight--
          return { status: "sent", target }
        },
        async close() {},
      },
    })
    function* targets(): Generator<PushTarget> {
      for (let i = 0; i < 20; i++) {
        pulled++
        yield apns(String(i))
      }
    }

    const stream = client.sendStream(targets(), {}, { concurrency: 2 })
    for await (const result of stream) {
      expect(result.status).toBe("sent")
      break
    }

    expect(maxInFlight).toBe(2)
    expect(pulled).toBeLessThanOrEqual(4)
  })

  it("sendStream yields finished results while the source is idle", async () => {
    let resume = () => {}
    const idle = new Promise<void>((resolve) => {
      resume = resolve
    })
    async function* targets(): AsyncGenerator<PushTarget> {
      yield apns("a")
      await idle
      yield apns("b")
    }
    const client = createClient({ apns: delayed(0) })
    const stream = client.sendStream(targets(), {})[Symbol.asyncIterator]()

    const first = await stream.next()
    resume()
    await stream.return?.()

    expect(first.value).toMatchObject({ status: "sent", target: apns("a") })
  })

  it("does not call observe when no hooks are set", async () => {
    vi.mocked(observe).mockClear()
    const client = createClient({ apns: delayed(0) })

    await client.send([apns("a"), apns("b")], { title: "Hi" })

    expect(observe).not.toHaveBeenCalled()
  })

  it("reports uncertain for a timeout after the write and retryable for a refused stream", async () => {
    const handler = answerToken((stream) => {
      const chunks: Buffer[] = []
      stream.on("data", (chunk: Buffer) => chunks.push(chunk))
      stream.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8")
        if (body.includes("refused")) {
          stream.close(http2.constants.NGHTTP2_REFUSED_STREAM)
        }
      })
    })
    server = await startFakeHttp2Server(handler)
    const client = createClient({
      fcm: fcmAdapter(server, { timeoutMs: 500 }),
    })

    const results = await client.send([fcm("stalled"), fcm("refused")], {})
    await client.close()

    expect(results).toMatchObject([
      { status: "uncertain", reason: "timeout" },
      { status: "retryable", reason: "refused_stream" },
    ])
  })

  it("rejects only the iPhone when APNs refuses the message and still sends to Android", async () => {
    const json = await serveJson(({ path }) =>
      path === "/token"
        ? { status: 200, body: { access_token: "t", expires_in: 3600 } }
        : { status: 200, body: { name: "m" } },
    )
    server = json
    const apnsConfig = {
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      key: testKeys.ec.pem,
    }
    const oversized = { data: { blob: "x".repeat(4200) } }
    const longCollapseKey = { title: "Hi", collapseKey: "x".repeat(65) }
    const cases: Array<[string | undefined, PushMessage, string]> = [
      ["com.example.app", oversized, "payload_too_large"],
      ["com.example.app", longCollapseKey, "invalid_message"],
      [undefined, { title: "Hi" }, "invalid_message"],
    ]

    for (const [topic, message, reason] of cases) {
      const client = createClient({
        fcm: fcmAdapter(json),
        apns: createApnsAdapter(
          { ...apnsConfig, topic },
          { origin: json.origin, connect: { ca: json.ca } },
        ),
      })
      const targets = [fcm("android"), apns("abc123")]
      const results = await client.send(targets, message)
      await client.close()

      expect(results).toMatchObject([
        { status: "sent" },
        { status: "rejected", reason, detail: expect.any(String) },
      ])
      if (reason === "payload_too_large") {
        expect(results[1]?.cause).toBeInstanceOf(PayloadTooLargeError)
        expect(results[1]?.cause).toMatchObject({
          size: expect.any(Number),
          limit: 4096,
        })
      }
    }
    const sends = json.received.filter(({ path }) => path !== "/token")
    expect(sends).toHaveLength(3)
  })

  it("reports retryable with retryAfterSeconds when the FCM token endpoint answers 503", async () => {
    const json = await serveJson(() => ({
      status: 503,
      headers: { "retry-after": "7" },
    }))
    server = json
    const client = createClient({ fcm: fcmAdapter(json) })

    const [result] = await client.send([fcm("a")], {})
    await client.close()

    expect(result).toMatchObject({ status: "retryable", retryAfterSeconds: 7 })
  })

  it("close({ timeoutMs }) resolves waiting sends as retryable and in-flight ones as uncertain", async () => {
    let arrived = () => {}
    const inFlight = new Promise<void>((resolve) => (arrived = resolve))
    const handler = answerToken(() => arrived())
    server = await startFakeHttp2Server(handler, { maxConcurrentStreams: 1 })
    const client = createClient({
      fcm: fcmAdapter(server, { maxConnections: 1 }),
    })

    const sending = client.send([fcm("a"), fcm("b"), fcm("c")], {})
    await inFlight
    await client.close({ timeoutMs: 50 })

    expect(await sending).toMatchObject([
      { status: "uncertain" },
      { status: "retryable" },
      { status: "retryable" },
    ])
  })

  it("passes a 429's Retry-After through and sends the next push without waiting", async () => {
    let sends = 0
    const json = await serveJson(({ path }) => {
      if (path === "/token") {
        return { status: 200, body: { access_token: "t", expires_in: 3600 } }
      }
      sends++
      if (sends > 1) return { status: 200, body: { name: "m" } }
      return { status: 429, headers: { "retry-after": "2" } }
    })
    server = json
    const client = createClient({ fcm: fcmAdapter(json) })

    const [throttled] = await client.send([fcm("a")], {})
    const [next] = await client.send([fcm("b")], {})
    await client.close()

    expect(throttled).toMatchObject({
      status: "retryable",
      retryAfterSeconds: 2,
    })
    expect(next?.status).toBe("sent")
    expect(next?.durationMs).toBeLessThan(1_000)
  })

  it("keeps parallel sends from two clients on one shared adapter within the stream limit", async () => {
    let open = 0
    let maxOpen = 0
    const handler = answerToken((stream) => {
      open++
      maxOpen = Math.max(maxOpen, open)
      stream.on("close", () => open--)
      stream.resume()
      stream.on("end", () => {
        setTimeout(() => {
          if (stream.destroyed) return
          stream.respond({ ":status": 200 })
          stream.end("{}")
        }, 10)
      })
    })
    const shared = await startFakeHttp2Server(handler, {
      maxConcurrentStreams: 2,
    })
    server = shared
    const create = () => fcmAdapter(shared, { maxConnections: 2 })
    const leases = [1, 2].map(() => leaseAdapter("fcm", fcmConfig, create))
    const targets = Array.from({ length: 10 }, (_, i) => fcm(`device-${i}`))

    const results = await Promise.all(
      leases.map(({ adapter }) =>
        createClient({ fcm: adapter }).send(targets, {}),
      ),
    )
    for (const lease of leases) await lease.release()

    expect(leases[0]?.adapter).toBe(leases[1]?.adapter)
    expect(results.flat().map((result) => result.status)).toEqual(
      Array(20).fill("sent"),
    )
    expect(maxOpen).toBeLessThanOrEqual(2 * 2)
  })
})
