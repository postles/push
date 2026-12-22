import { randomUUID, verify } from "node:crypto"
import { afterEach, describe, expect, it } from "vitest"

import { type Adapter } from "../adapter"
import { CredentialError } from "../errors"
import { apns } from "../targets"
import {
  type JsonServer,
  type ReceivedRequest,
  serveJson,
  testKeys,
} from "../test/fixtures"
import { createApnsAdapter } from "./adapter"
import { type ApnsConfig, type ApnsReason, type ApnsTarget } from "./types"

interface Reply {
  status: number
  reason?: string
  headers?: Record<string, string>
}

const config: ApnsConfig = {
  teamId: "TEAM123456",
  keyId: "KEY1234567",
  key: testKeys.ec.escapedPem,
  topic: "com.example.app",
}

const decode = (part = "") =>
  JSON.parse(Buffer.from(part, "base64url").toString("utf8"))

let server: JsonServer | undefined
const adapters: Array<Adapter<ApnsTarget>> = []

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()))
  await server?.close()
})

async function serve(reply: (request: ReceivedRequest) => Reply) {
  server = await serveJson((request) => {
    const { status, reason, headers } = reply(request)
    return {
      status,
      body: reason ? { reason } : undefined,
      headers: { "apns-id": randomUUID(), ...headers },
    }
  })
  return server.received
}

function adapter(overrides: Partial<ApnsConfig> = {}, now?: () => number) {
  const { origin, ca } = server!
  const created = createApnsAdapter(
    { ...config, ...overrides },
    { origin, connect: { ca }, now },
  )
  adapters.push(created)
  return created
}

describe("APNs adapter", () => {
  it("does not share a connection between adapters with different connect options", async () => {
    await serve(() => ({ status: 200 }))
    const { origin, ca } = server!
    const first = adapter()
    const second = createApnsAdapter(config, {
      origin,
      connect: { ca, servername: "localhost" },
    })
    adapters.push(second)

    await first.send(apns("a"), { title: "Hi" }, {})

    expect(second.stats?.()).toEqual({})
  })

  it("names the malformed credential field when the adapter is created", () => {
    const cases: Array<[Partial<ApnsConfig>, string]> = [
      [{ teamId: "team" }, "teamId"],
      [{ keyId: "" }, "keyId"],
      [{ key: "not a key" }, "key"],
      [{ key: testKeys.rsa.pem }, "key"],
    ]

    for (const [overrides, field] of cases) {
      let thrown: unknown
      try {
        createApnsAdapter({ ...config, ...overrides })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(CredentialError)
      expect(thrown).toMatchObject({ field })
    }
  })

  it("shares one session per team and environment and refreshes the provider token after 20 to 60 minutes", async () => {
    const received = await serve(() => ({ status: 200 }))
    let now = 1_700_000_000_000
    const push = adapter({}, () => now)

    for (const minutes of [0, 20, 60]) {
      now = 1_700_000_000_000 + minutes * 60_000
      await push.send(apns("a"), { title: "Hi" }, {})
    }

    await adapter({ topic: "com.example.other" }).send(
      apns("b"),
      { title: "Hi" },
      {},
    )

    const tokens = received.map(({ headers }) =>
      String(headers.authorization).replace("bearer ", ""),
    )
    const [header, claims, signature] = (tokens[0] ?? "").split(".")
    expect(server!.sessionCount()).toBe(1)
    expect(tokens[1]).toBe(tokens[0])
    expect(tokens[2]).not.toBe(tokens[0])
    expect(decode(header)).toEqual({
      alg: "ES256",
      typ: "JWT",
      kid: "KEY1234567",
    })
    expect(decode(claims)).toEqual({ iss: "TEAM123456", iat: 1_700_000_000 })
    expect(
      verify(
        "sha256",
        Buffer.from(`${header}.${claims}`),
        { key: testKeys.ec.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature ?? "", "base64url"),
      ),
    ).toBe(true)
  })

  it("refreshes an expired provider token once and retries the request", async () => {
    let expireNext = 1
    const received = await serve(() =>
      expireNext-- > 0
        ? { status: 403, reason: "ExpiredProviderToken" }
        : { status: 200 },
    )
    const push = adapter()

    const retried = await push.send(apns("a"), { title: "Hi" }, {})
    expireNext = Infinity
    const refused = await push.send(apns("b"), { title: "Hi" }, {})

    const [first, retry] = received
    expect(retried).toMatchObject({ status: "sent", target: apns("a") })
    expect(retry?.headers.authorization).not.toBe(first?.headers.authorization)
    expect(refused).toMatchObject({
      status: "auth_error",
      reason: "ExpiredProviderToken",
    })
    expect(received).toHaveLength(4)
  })

  it("maps every APNs status and reason to a typed result", async () => {
    const fixtures: Array<[ApnsReason, number, string]> = [
      ["BadCollapseId", 400, "rejected"],
      ["BadDeviceToken", 400, "invalid_token"],
      ["BadExpirationDate", 400, "rejected"],
      ["BadMessageId", 400, "rejected"],
      ["BadPriority", 400, "rejected"],
      ["BadTopic", 400, "rejected"],
      ["DeviceTokenNotForTopic", 400, "invalid_token"],
      ["DuplicateHeaders", 400, "rejected"],
      ["IdleTimeout", 400, "rejected"],
      ["InvalidPushType", 400, "rejected"],
      ["MissingDeviceToken", 400, "rejected"],
      ["MissingTopic", 400, "rejected"],
      ["PayloadEmpty", 400, "rejected"],
      ["TopicDisallowed", 400, "rejected"],
      ["BadCertificate", 403, "auth_error"],
      ["BadCertificateEnvironment", 403, "auth_error"],
      ["ExpiredProviderToken", 403, "auth_error"],
      ["Forbidden", 403, "auth_error"],
      ["InvalidProviderToken", 403, "auth_error"],
      ["MissingProviderToken", 403, "auth_error"],
      ["UnrelatedKeyIdInToken", 403, "auth_error"],
      ["BadEnvironmentKeyInToken", 403, "auth_error"],
      ["BadPath", 404, "rejected"],
      ["MethodNotAllowed", 405, "rejected"],
      ["ExpiredToken", 410, "invalid_token"],
      ["Unregistered", 410, "invalid_token"],
      ["PayloadTooLarge", 413, "rejected"],
      ["TooManyProviderTokenUpdates", 429, "auth_error"],
      ["TooManyRequests", 429, "retryable"],
      ["InternalServerError", 500, "retryable"],
      ["ServiceUnavailable", 503, "retryable"],
      ["Shutdown", 503, "retryable"],
    ]
    const replies = new Map<string, Reply>([
      ["ok", { status: 200 }],
      ["unknown", { status: 503, reason: "SomethingNew" }],
      [
        "slow",
        {
          status: 429,
          reason: "TooManyRequests",
          headers: { "retry-after": "30" },
        },
      ],
      ...fixtures.map(([reason, status]): [string, Reply] => [
        reason,
        { status, reason },
      ]),
    ])
    await serve(({ headers }) => {
      const token = String(headers[":path"]).split("/").pop() ?? ""
      return replies.get(token) ?? { status: 500 }
    })
    const push = adapter()
    const send = (token: string) => push.send(apns(token), { title: "Hi" }, {})

    for (const [reason, , status] of fixtures) {
      expect(await send(reason)).toMatchObject({ status, reason })
    }
    expect(await send("ok")).toEqual({
      status: "sent",
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      target: apns("ok"),
    })
    expect(await send("unknown")).not.toHaveProperty("reason")
    expect(await send("unknown")).toMatchObject({ status: "retryable" })
    expect(await send("crashed")).toMatchObject({ status: "uncertain" })
    expect(await send("slow")).toMatchObject({
      status: "retryable",
      retryAfterSeconds: 30,
    })
  })

  it("reads an HTTP-date Retry-After, and only on retryable results", async () => {
    const now = Date.parse("2026-01-01T00:00:00Z")
    const retryAfter = { "retry-after": "Thu, 01 Jan 2026 00:02:00 GMT" }
    await serve(({ path }) =>
      path.endsWith("/busy")
        ? { status: 503, reason: "ServiceUnavailable", headers: retryAfter }
        : { status: 400, reason: "BadTopic", headers: retryAfter },
    )
    const push = adapter({}, () => now)

    const busy = await push.send(apns("busy"), { title: "Hi" }, {})
    const bad = await push.send(apns("bad"), { title: "Hi" }, {})

    expect(busy).toMatchObject({ status: "retryable", retryAfterSeconds: 120 })
    expect(bad).toMatchObject({ status: "rejected", reason: "BadTopic" })
    expect(bad).not.toHaveProperty("retryAfterSeconds")
  })
})
