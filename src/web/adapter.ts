import { ECDH } from "node:crypto"
import dns, { type LookupAddress } from "node:dns"
import { BlockList, type LookupFunction } from "node:net"

import { type Adapter, type AdapterOptions } from "../adapter"
import { transportError } from "../http2-errors"
import { HttpsClient } from "../https"
import { header, toSendResult } from "../response"
import { encrypt, type SubscriberKeys } from "./encrypt"
import { encodePush } from "./payload"
import { WEB_STATUS, webReason } from "./statuses"
import {
  type WebConfig,
  type WebPushSubscription,
  type WebTarget,
} from "./types"
import { createVapidSigner } from "./vapid"

export function createWebAdapter(
  config: WebConfig,
  options: AdapterOptions = {},
): Adapter<WebTarget> {
  const now = options.now ?? Date.now
  const vapid = createVapidSigner(config, now)
  const http = new HttpsClient(options)

  return {
    async send(target, message, { signal }) {
      const subscriber = readSubscription(target.subscription)
      if (!subscriber) return { status: "invalid_token", target }
      let lookup: LookupFunction | undefined
      if (!options.allowPrivateEndpoints) {
        lookup = await publicLookup(subscriber.endpoint.hostname)
        if (!lookup) return { status: "invalid_token", target }
      }
      const { plaintext, headers } = encodePush(message)
      const body = encrypt(plaintext, subscriber.keys)
      const response = await http.request(subscriber.endpoint.href, {
        headers: {
          ...headers,
          "content-length": body.length,
          authorization: await vapid.authorization(subscriber.endpoint.origin),
        },
        body,
        signal,
        lookup,
      })
      return toSendResult(response, {
        target,
        nowMs: now(),
        id: header(response, "location"),
        reason: webReason(response),
        statusByReason: WEB_STATUS,
      })
    },

    close: (closeOptions) => http.close(closeOptions),
    stats: () => ({ web: http.stats() }),
  }
}

const PRIVATE_NETWORKS = blockList({
  ipv4: [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "224.0.0.0/4",
  ],
  ipv6: ["::/128", "::1/128", "fc00::/7", "fe80::/10", "ff00::/8"],
})

async function publicLookup(
  hostname: string,
): Promise<LookupFunction | undefined> {
  let addresses: LookupAddress[]
  try {
    const host = hostname.replace(/^\[(.*)\]$/, "$1")
    addresses = await dns.promises.lookup(host, { all: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw transportError("connection_failed", message, error)
  }
  const [first] = addresses
  if (!first || addresses.some(isPrivate)) return undefined
  return (_hostname, { all }, callback) => {
    if (all) callback(null, addresses)
    else callback(null, first.address, first.family)
  }
}

function blockList(ranges: Record<"ipv4" | "ipv6", string[]>): BlockList {
  const list = new BlockList()
  for (const type of ["ipv4", "ipv6"] as const) {
    for (const range of ranges[type]) {
      const [network = "", prefix] = range.split("/")
      list.addSubnet(network, Number(prefix), type)
    }
  }
  return list
}

function isPrivate({ address, family }: LookupAddress): boolean {
  return PRIVATE_NETWORKS.check(address, family === 6 ? "ipv6" : "ipv4")
}

interface Subscriber {
  endpoint: URL
  keys: SubscriberKeys
}

function readSubscription({
  endpoint,
  keys,
}: WebPushSubscription): Subscriber | undefined {
  const url = URL.parse(endpoint)
  if (url?.protocol !== "https:") return undefined
  const p256dh = Buffer.from(keys?.p256dh ?? "", "base64url")
  const auth = Buffer.from(keys?.auth ?? "", "base64url")
  if (auth.length !== 16 || !isPublicKey(p256dh)) return undefined
  return { endpoint: url, keys: { p256dh, auth } }
}

function isPublicKey(key: Buffer): boolean {
  if (key.length !== 65 || key[0] !== 0x04) return false
  try {
    ECDH.convertKey(key, "prime256v1")
    return true
  } catch {
    return false
  }
}
