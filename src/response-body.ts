import { type TransportError } from "./errors"
import { transportError } from "./http2-errors"

export const MAX_RESPONSE_BYTES = 64 * 1024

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
