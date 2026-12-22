import { createECDH, createPrivateKey, type KeyObject } from "node:crypto"

import { CredentialError } from "../errors"
import { signJwt } from "../jwt"
import { LruMap } from "../memo"
import { type IssuedToken, TokenCache } from "../tokens"
import { type WebConfig } from "./types"

const LIFETIME_SECONDS = 12 * 60 * 60
const REFRESH_BEFORE_SECONDS = 60 * 60
export const DEFAULT_VAPID_ORIGINS = 1_000

export interface VapidSigner {
  authorization(origin: string): string | Promise<string>
  readonly size: number
}

// https://www.rfc-editor.org/rfc/rfc8292
export function createVapidSigner(
  { vapid }: WebConfig,
  now: () => number,
  maxOrigins = DEFAULT_VAPID_ORIGINS,
): VapidSigner {
  const key = readVapidKey(vapid)
  if (!/^(mailto:|https:)/.test(vapid.subject)) {
    throw new CredentialError(
      "web",
      "vapid.subject",
      "needs a mailto: or https: URL",
    )
  }
  const byOrigin = new LruMap<string, TokenCache>(maxOrigins)

  const issue =
    (origin: string) =>
    (nowMs: number): IssuedToken => {
      const issuedAt = Math.floor(nowMs / 1000)
      const jwt = signJwt({
        algorithm: "ES256",
        key,
        claims: {
          aud: origin,
          exp: issuedAt + LIFETIME_SECONDS,
          sub: vapid.subject,
        },
      })
      return {
        token: `vapid t=${jwt}, k=${vapid.publicKey}`,
        refreshAtMs:
          (issuedAt + LIFETIME_SECONDS - REFRESH_BEFORE_SECONDS) * 1000,
      }
    }

  return {
    authorization(origin) {
      const create = () => new TokenCache(issue(origin), now)
      return byOrigin.get(origin, create).get()
    },
    get size() {
      return byOrigin.size
    },
  }
}

function readVapidKey({
  publicKey,
  privateKey,
}: WebConfig["vapid"]): KeyObject {
  const pub = Buffer.from(publicKey ?? "", "base64url")
  const priv = Buffer.from(privateKey ?? "", "base64url")
  if (pub.length !== 65 || pub[0] !== 0x04) {
    throw new CredentialError(
      "web",
      "vapid.publicKey",
      "needs a base64url uncompressed P-256 public key (65 bytes)",
    )
  }
  if (priv.length !== 32) {
    throw new CredentialError(
      "web",
      "vapid.privateKey",
      "needs a base64url P-256 private key (32 bytes)",
    )
  }
  let derived: Buffer
  try {
    const ecdh = createECDH("prime256v1")
    ecdh.setPrivateKey(priv)
    derived = ecdh.getPublicKey()
  } catch (error) {
    throw new CredentialError("web", "vapid.privateKey", "not a P-256 key", {
      cause: error,
    })
  }
  if (!derived.equals(pub)) {
    throw new CredentialError(
      "web",
      "vapid.publicKey",
      "does not match vapid.privateKey",
    )
  }
  return createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: priv.toString("base64url"),
      x: pub.subarray(1, 33).toString("base64url"),
      y: pub.subarray(33).toString("base64url"),
    },
  })
}
