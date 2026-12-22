import { type Adapter, type AdapterOptions } from "../adapter"
import { CredentialError } from "../errors"
import { Http2Client } from "../http2"
import { readPrivateKey, signJwt } from "../jwt"
import { share, transportKey } from "../pool"
import { header, toSendResult } from "../response"
import { type IssuedToken, TokenCache } from "../tokens"
import { encodeRequest } from "./payload"
import { APNS_STATUS, APNS_STATUS_BY_HTTP, apnsReason } from "./statuses"
import { type ApnsConfig, type ApnsTarget } from "./types"

export const APNS_ORIGINS = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
}

const APPLE_MAX_TOKEN_AGE_SECONDS = 3600
const REFRESH_BEFORE_SECONDS = 600

const APPLE_ID = /^[A-Z0-9]{10}$/

export function createApnsAdapter(
  config: ApnsConfig,
  options: AdapterOptions = {},
): Adapter<ApnsTarget> {
  assertAppleId("teamId", config.teamId)
  assertAppleId("keyId", config.keyId)
  const key = readPrivateKey(config.key, {
    platform: "apns",
    field: "key",
    type: "ec",
    curve: "prime256v1",
  })
  const now = options.now ?? Date.now
  const origin =
    options.origin ??
    (config.production ? APNS_ORIGINS.production : APNS_ORIGINS.sandbox)
  const transport = transportKey(options)
  const connectionKey = `apns ${config.teamId} ${origin} ${transport}`
  const connection = share(connectionKey, () => new Http2Client(options))
  const http = connection.value
  const signToken = (nowMs: number): IssuedToken => {
    const issuedAt = Math.floor(nowMs / 1000)
    const expiresAt = issuedAt + APPLE_MAX_TOKEN_AGE_SECONDS
    return {
      token: signJwt({
        algorithm: "ES256",
        key,
        keyId: config.keyId,
        claims: { iss: config.teamId, iat: issuedAt },
      }),
      refreshAtMs: (expiresAt - REFRESH_BEFORE_SECONDS) * 1000,
    }
  }
  const tokens = new TokenCache(signToken, now)

  return {
    async send(target, message, { signal }) {
      const { body, headers } = encodeRequest(
        target,
        message,
        config.topic,
        now(),
      )
      const url = `${origin}/3/device/${encodeURIComponent(target.token)}`
      const post = (token: string) =>
        http.request(url, {
          headers: { ...headers, authorization: `bearer ${token}` },
          body,
          signal,
        })

      const token = await tokens.get()
      let response = await post(token)
      let reason = apnsReason(response)
      if (reason === "ExpiredProviderToken") {
        tokens.invalidate(token)
        response = await post(await tokens.get())
        reason = apnsReason(response)
      }
      return toSendResult(response, {
        target,
        nowMs: now(),
        id: header(response, "apns-id"),
        reason,
        statusByReason: APNS_STATUS,
        statusByHttp: APNS_STATUS_BY_HTTP,
      })
    },

    close: (closeOptions) => connection.release(closeOptions),
    stats: () => http.stats(),
  }
}

function assertAppleId(field: "teamId" | "keyId", value: string): void {
  if (!APPLE_ID.test(value)) {
    throw new CredentialError("apns", field, "needs a 10-character Apple ID")
  }
}
