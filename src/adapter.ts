import { type Http2ClientOptions } from "./http2"
import {
  type CloseOptions,
  type DeliveryResult,
  type OriginStats,
  type Platform,
  type PlatformConfigs,
  type PushMessage,
  type PushTarget,
} from "./types"

export interface AdapterOptions extends Http2ClientOptions {
  origin?: string
  now?: () => number
  /** Lets Web Push reach loopback and private-network endpoints, for tests against a local server. */
  allowPrivateEndpoints?: boolean
}

export interface AdapterSendOptions {
  signal?: AbortSignal
}

export interface Adapter<T extends PushTarget = PushTarget> {
  send(
    target: T,
    message: PushMessage,
    options: AdapterSendOptions,
  ): Promise<DeliveryResult>
  close(options?: CloseOptions): Promise<void>
  stats?(): Record<string, OriginStats>
}

export type AdapterFactory<P extends Platform> = (
  config: PlatformConfigs[P],
  options?: AdapterOptions,
) => Adapter<Extract<PushTarget, { platform: P }>>
