# @postles/push

Typed push notifications for APNs, FCM HTTP v1, Web Push and Amazon ADM. It talks to each service directly over `node:http2` and signs tokens with `node:crypto`, so it has no runtime dependencies.

## Install

Requires Node 24 or later.

```sh
npm install @postles/push
```

## Usage

```ts
import { apns, createPushClient } from "@postles/push"

const push = createPushClient({
  apns: { teamId, keyId, key: apnsKeyPem, topic: "com.example.app" },
  fcm: { projectId, clientEmail, privateKey },
  web: { vapid: { subject: "mailto:ops@example.com", publicKey, privateKey } },
  hooks: {
    onResult: ({ status, reason, target, durationMs }) =>
      log({ status, reason, platform: target.platform, durationMs }),
  },
})

const results = await push.send(
  [iosToken, androidToken, subscription, apns(voipToken, { pushType: "voip" })],
  {
    title: "Your order shipped",
    body: "It arrives on Thursday",
    data: { url: "/orders/42" },
    badge: 1,
    threadId: "orders",
    ttlSeconds: 3600,
    apns: { interruptionLevel: "time-sensitive", mutableContent: true },
    fcm: { channelId: "orders" },
  },
)

for (const result of results) {
  if (result.status === "invalid_token") removeDevice(result.target)
  if (result.status === "retryable")
    requeue(result.target, result.retryAfterSeconds)
}

await push.close({ timeoutMs: 10_000 })
```

## API

**Targets** can be plain token strings, Web Push subscriptions or explicit target objects. `detectPlatform(token)` returns the service selected for a string.

| Input            | Service  |
| ---------------- | -------- |
| Hex-only string  | APNs     |
| amzn1.adm prefix | ADM      |
| Other string     | FCM      |
| endpoint object  | Web Push |
| platform object  | As named |

Hex tokens can be any length or letter case; the ADM prefix also ignores case. An empty string returns `invalid_token` without a request. Use `apns(token, { pushType: "voip" })` for VoIP tokens, `apns(token, { pushType: "liveactivity" })` for Live Activity tokens, `apns(token, { topic })` to choose a topic, or `apns`, `fcm`, `web` and `adm` to force a service.

- **`send(targets, message, { concurrency, signal })`** resolves with one result per target, in input order. A message one service refuses resolves `rejected` for that service's targets while the others are still sent. Aborting the signal rejects the call and no further targets are sent. An unexpected error from one target does not stop the others: that target resolves `rejected` with `invalid_message` when the error is a `TypeError` (such as an invalid header value), otherwise `uncertain`, with the error as `cause`. Calling `send` or `sendStream` on a closed client throws `ClientClosedError`.
- **`sendStream(targets, message, { concurrency, signal })`** takes any iterable or async iterable of targets and yields results as they complete. It only pulls the next target while fewer than `concurrency` (default 100) sends are in flight. `concurrency` must be a whole number of at least 1.
- **`close({ timeoutMs })`** stops new sends and releases connections. Clients created with identical credentials share connections, so a provider per project does not open one connection each. The last client to close a shared connection drains it: sends still waiting resolve `retryable`, sends still in flight after `timeoutMs` (default 10 seconds) resolve `uncertain`, and none of them throws. A client that shares its connection with another client only lets go of it.
- **A message object is encoded once and that encoding is reused** for every device and every later send of the same object, so treat a message as read-only once sent and build a new object for new content.
- **`stats()`** returns, per origin, the open `sessions`, the requests in flight (`streams`), and the requests `waiting` for a free stream or a session to open.
- **Hooks**: `onRequest({ target, message })` runs before each send, `onResult(result)` after it, and `onConnection(event)` on each connection event (`connect`, `goaway`, `ping_timeout`, `idle_close`, `rotate`, `close`) with its `origin`. Hooks only observe: an error thrown by a hook is ignored and cannot change what is delivered or what `send` returns. A hook that is not set costs nothing per send.

The message has shared fields (`title`, `body`, `data`, `badge`, `sound`, `threadId`, `category`, `collapseKey`, `ttlSeconds`, `priority`) and one override block per platform (`apns`, `fcm`, `web`, `adm`), each with a `raw` escape hatch for fields the library does not model. FCM only accepts string values in `data`, so the FCM adapter sends any value that is not a string as `JSON.stringify(value)`.

Each result has a `status`:

- `sent`: accepted by the push service; `id` holds its message id when it returns one.
- `invalid_token`: the device or subscription is gone; stop sending to it.
- `retryable`: the push was provably not delivered, so sending it again is safe: a refused stream, a failed connection, HTTP 429 or 503, or a service-side retry reason. `retryAfterSeconds` is set when the service gave one, either as seconds or as an HTTP date.
- `uncertain`: the request reached the service but no clear answer came back (a timeout or a reset after the write, or a server error other than 503 such as a 502 from a proxy or FCM `INTERNAL`), so the push may have arrived. Retrying it can show the notification twice; retry only when a duplicate is better than a missed push.
- `rejected`: the message or request was wrong, or the platform is not configured (`not_configured`). A message the library refuses before sending it is `payload_too_large` or `invalid_message` (a collapse id or topic that is too long, a missing APNs topic), with the error as `cause`, so `cause.size` and `cause.limit` are there for a `PayloadTooLargeError`.
- `auth_error`: the credentials were refused. When Google or Amazon refuses the account at its token endpoint, `reason` is `credentials_refused`.

`reason` is a typed union of the real APNs reasons, FCM error codes, Web Push and ADM errors, plus the transport reasons above. `detail` holds the service's own error message when it gave one (FCM's `error.message`, the OAuth `error` and `error_description`), for logs only: match on `reason`, never on `detail`. Every result also has `durationMs`.

## Retrying and rate limits

The library does not retry, rate limit or hold sends back: it reports what happened, with `retryAfterSeconds` when the service asked for a wait, and the caller decides when to send again. The only wait is for a free HTTP/2 stream or a connection that is still opening, within the request timeout.

Clients with the same credentials share one connection, and with it the `onConnection` hook of the client that opened it: only that client's hook receives connection events, and it keeps receiving them until the shared connection closes.

## APNs

- **Credentials**: `teamId`, `keyId` and the `.p8` contents as `key`, with real or escaped (`\n`) line breaks. A malformed value throws `CredentialError` when the client is created, and its `field` names the one to fix. `production: true` sends to `api.push.apple.com`, otherwise the sandbox.
- **Connections**: one HTTP/2 connection per team and environment, shared by every client. The provider token is signed once and refreshed after 50 minutes, or once straight away if APNs answers `ExpiredProviderToken`.
- **Push types**: `apns(token, { pushType })` takes `alert`, `background`, `voip`, `liveactivity`, `location`, `complication`, `fileprovider`, `mdm` or `pushtotalk`. Without one, a message with `apns.liveActivity` is sent as `liveactivity`, a message with nothing to show as `background`, and anything else as `alert`. The topic suffix Apple requires for each type is added to `topic` for you.
- **Headers**: `priority: "normal"` and background pushes use `apns-priority: 5`, everything else `10`. `ttlSeconds` sets `apns-expiration` (`0` means deliver now or never), and `collapseKey` sets `apns-collapse-id`, at most 64 bytes; a longer one is `rejected` with `invalid_message`.
- **Live Activities**: set `apns.liveActivity` to `{ event: "start", attributesType, attributes, contentState }`, `{ event: "update", contentState }` or `{ event: "end" }`, with optional `timestamp`, `staleDate` and `dismissalDate` in Unix seconds.
- **Payload size**: a payload over 4096 bytes (5120 for VoIP) is not sent and resolves `rejected` with `payload_too_large`.

To send one real push to a sandbox device, set `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_KEY_FILE` (path to the `.p8`) and `APNS_TOPIC`, then run `pnpm example:apns --token <device token>`. `pnpm bench:apns` sends 10,000 pushes to a local HTTP/2 server and prints the throughput.

## FCM

- **Credentials**: `projectId`, `clientEmail` and `privateKey` from the Firebase service account JSON (`project_id`, `client_email`, `private_key`), with real or escaped (`\n`) line breaks. A malformed key throws `CredentialError` when the client is created; an account Google refuses gives `auth_error` results with `credentials_refused`.
- **Connections**: one HTTP/2 connection, with as many sends in flight as FCM allows. The OAuth access token is cached until 5 minutes before it expires, and concurrent sends share one refresh.
- **Delivery**: `fcm.delivery: "data-only"` sends no notification block and moves `title`, `body`, `badge`, `sound`, `category`, `fcm.channelId` and `fcm.tag` into `data`, for apps that draw their own notification on Android. `fcm.webpush` is sent as is.
- **Priority**: `android.priority` is `HIGH` unless the message has `priority: "normal"`. Google's default for data messages is normal, which can hold them back on a sleeping phone.
- **iPhones with Firebase tokens**: every request carries an `apns` block built by the APNs encoder from the shared fields, so an iPhone gets the same `aps` (alert, badge, sound, category, `thread-id`, `apns.*`) and the same `apns-push-type`, `apns-priority`, `apns-expiration` and `apns-collapse-id` headers as a direct APNs send. It shows the alert under `data-only` too, since an iPhone app cannot draw its own notification from data. `message.data` is not copied into it (Firebase adds `data` itself), `apns-topic` is left to Firebase, and a `collapseKey` over 64 bytes is left out of it but still sent as `android.collapse_key`. `fcm.apns` is deep-merged over the block.
- **Results**: every failure carries Google's `error.message` as `detail`. Google reports a message over its 4096-byte limit as `INVALID_ARGUMENT` like any other malformed request, and the library does not measure FCM payloads itself, so `detail` is what tells them apart.

To send one real push, set `FCM_SERVICE_ACCOUNT_FILE` to the service account JSON file, then run `pnpm example:fcm --token <device token>`. `pnpm bench:fcm` sends 10,000 pushes to a local HTTP/2 server and prints the throughput.

## Web Push

- **Credentials**: `vapid: { subject, publicKey, privateKey }` with base64url keys, the format `web-push` uses, so existing VAPID keys work unchanged. `subject` is a `mailto:` or `https:` URL. A malformed or mismatched key throws `CredentialError` when the client is created.
- **Encryption**: each push is encrypted for its subscription with `aes128gcm` (RFC 8291) using a fresh sender key, and signed with a VAPID JWT (RFC 8292) that is cached per push service origin for 11 hours. A subscription with a malformed endpoint or keys resolves `invalid_token` without a request.
- **Endpoints**: subscribers choose the endpoint URL, so its host is resolved once before each send and the push resolves `invalid_token` without a connection when any address is loopback, link-local, private (RFC 1918), CGNAT, unique-local IPv6, multicast or unspecified. The connection then uses the address that was checked, so a second DNS answer cannot redirect it. A response body over 64 KB is dropped and the push resolves `uncertain` with `reset`.
- **Connections**: push services live on many hosts, so Web Push uses keep-alive HTTPS/1.1 with up to `maxConnections` sockets per host (default 100) and 256 in total. At most 8 idle sockets are kept per host, each closed after 30 seconds unused. `onConnection` events are not emitted, and `stats()` reports every push service together under `web`.
- **Headers**: `ttlSeconds` sets `TTL` (default 28 days), `web.urgency` or else `priority` sets `Urgency`, and `web.topic` or else `collapseKey` sets `Topic`, which must be URL-safe base64 of at most 32 characters or that subscription is `rejected` with `invalid_message`.
- **Payload**: a JSON object with `title`, `body`, `badge`, `sound`, `web.icon`, `web.image`, `web.url` and `data`, with `web.raw` deep-merged over it so it can match what your service worker already reads. `web.declarative: true` sends Safari's [Declarative Web Push](https://webkit.org/blog/16535/meet-declarative-web-push/) format instead (`web_push: 8030`, `notification.title` and `notification.navigate` from `web.url`, both required, or `invalid_message`) with `Content-Type: application/notification+json`. A body over 4096 bytes after encryption is not sent and resolves `rejected` with `payload_too_large`.
- **Results**: any 2xx is `sent`, with the push service's `Location` as `id`. 404 and 410 give `invalid_token`, 413 gives `rejected`, and the rest follow the defaults above.

To send one real push, set `VAPID_SUBJECT`, `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`, then run `pnpm example:web --subscription '<PushSubscription JSON>'`.

## ADM

- **Credentials**: `clientId` and `clientSecret` from the Amazon security profile. An empty value throws `CredentialError` when the client is created; credentials Amazon refuses give `auth_error` results with `credentials_refused`.
- **Connections**: Amazon does not offer HTTP/2, so ADM uses keep-alive HTTPS/1.1 with up to `maxConnections` sockets (default 100), one request each. `onConnection` events are not emitted for ADM. The access token is cached until 5 minutes before it expires, concurrent sends share one refresh, and a `401` refreshes it once and sends again.
- **Payload**: ADM only accepts strings in `data`, so `title`, `body`, `badge`, `sound`, `category`, `threadId` and `data` are all sent as string values in `data`, with anything that is not a string sent as `JSON.stringify(value)`. `data` over 6144 bytes is not sent and resolves `rejected` with `payload_too_large`.
- **Fields**: `collapseKey` (or `adm.consolidationKey`) sets `consolidationKey`, `ttlSeconds` sets `expiresAfter`, kept between 60 seconds and 31 days, and `priority` is sent as is. `id` holds the `x-amzn-RequestId` of a sent push.
- **Results**: `Unregistered` and `InvalidRegistrationId` give `invalid_token`, and HTTP 429, 500, 502, 503 and 504 give `retryable` with any `Retry-After`, since Amazon asks senders to retry its server errors.

## Testing your code

```ts
import { apns } from "@postles/push"
import { createTestClient } from "@postles/push/testing"

const push = createTestClient()
push.respond("bad-token", { status: "invalid_token", reason: "BadDeviceToken" })

await push.send([apns("bad-token"), apns("good-token")], { title: "Hi" })
push.sends // every target, message and request that was sent
```

The test client runs the real encoders, so a message a service would refuse resolves `rejected` exactly as it would with `createPushClient`, and is not recorded. Each entry in `sends` has the `request` that service would receive: the parsed body and the headers (without `authorization`) for APNs, FCM and ADM, and the payload and headers before encryption for Web Push. APNs requests use the topic `com.example.app` unless you pass `createTestClient({ apnsTopic })`. Scripted results from `respond()` replace the `sent` result as before.

## Performance

```sh
pnpm bench:compare          # every scenario, about 25 minutes
pnpm bench:compare --quick  # skips the 100,000-token runs; the Benchmark workflow runs this on every pull request
```

`pnpm bench:compare` sends the same messages through `@postles/push` and `node-pushnotifications` 6 to fake APNs and FCM servers that answer after 50 ms and allow 1,000 (APNs) and 100 (FCM) streams per connection. Every run is a fresh client process and the servers run in their own process, so CPU and memory are the client's alone. `firebase-admin` only talks to Google's hostnames, so the FCM and mixed scenarios run in a Docker container on the same Node major version that points those names at the fake servers; without Docker the command runs the APNs half and says the rest was skipped. Node's HTTP/2 server rejects the `:scheme: https:` header `firebase-admin` sends (Google accepts it), so the old library's process rewrites that one header to `https`; nothing else about it is changed.

Results on a 4-vCPU arm64 machine with Node 24 (`pnpm bench:compare`, 2026-11-25). A result is correct when it matches the server's last answer for that token, or is `retryable` when the server never received it. `@postles/push` uses `concurrency: 1000` for the one-send batches and its defaults otherwise.

| Scenario                                         | Library                  | Sends/s | p50 ms | p95 ms | p99 ms | CPU ms per 1,000 | Peak RSS MB | Event loop p99 ms | Connections | OAuth token requests | Retried requests | Results                                                                                                                   |
| ------------------------------------------------ | ------------------------ | ------: | -----: | -----: | -----: | ---------------: | ----------: | ----------------: | ----------: | -------------------: | ---------------: | ------------------------------------------------------------------------------------------------------------------------- |
| APNs: 1 push per call, 1 caller                  | node-pushnotifications 6 |      19 |   51.6 |   52.2 |   52.6 |          1,453.9 |          77 |              10.6 |           1 |                  n/a |                0 | sent 200                                                                                                                  |
| APNs: 1 push per call, 1 caller                  | @postles/push            |      19 |   51.7 |   52.4 |   53.0 |          1,573.9 |          78 |              10.6 |           1 |                  n/a |                0 | sent 200                                                                                                                  |
| APNs: 1 push per call, 50 callers                | node-pushnotifications 6 |     916 |   53.6 |   56.3 |   68.1 |            250.8 |         146 |              13.8 |           1 |                  n/a |                0 | sent 5,000                                                                                                                |
| APNs: 1 push per call, 50 callers                | @postles/push            |     911 |   53.2 |   58.4 |   83.6 |            338.3 |         150 |              16.7 |           4 |                  n/a |                0 | sent 5,000                                                                                                                |
| APNs: 10,000 tokens in one send                  | node-pushnotifications 6 |   4,971 |    n/a |    n/a |    n/a |            255.5 |         311 |             234.6 |           1 |                  n/a |                0 | error 10,000                                                                                                              |
| APNs: 10,000 tokens in one send                  | @postles/push            |   5,231 |    n/a |    n/a |    n/a |            233.0 |         258 |             206.4 |           4 |                  n/a |                0 | sent 10,000                                                                                                               |
| APNs: 100,000 tokens in one send                 | node-pushnotifications 6 |     202 |    n/a |    n/a |    n/a |          5,000.9 |       1,485 |           2,409.6 |           1 |                  n/a |                0 | error 100,000                                                                                                             |
| APNs: 100,000 tokens in one send                 | @postles/push            |   8,186 |    n/a |    n/a |    n/a |            151.5 |         490 |             133.4 |           4 |                  n/a |                0 | sent 100,000                                                                                                              |
| APNs: 20% dead tokens, 429 bursts                | node-pushnotifications 6 |   5,069 |    n/a |    n/a |    n/a |            248.5 |         312 |             227.7 |           1 |                  n/a |                0 | error 10,000; 0/10,000 correct                                                                                            |
| APNs: 20% dead tokens, 429 bursts                | @postles/push            |   4,898 |    n/a |    n/a |    n/a |            242.8 |         262 |             210.9 |           4 |                  n/a |                0 | retryable 1,000, invalid_token 1,798, sent 7,202; 10,000/10,000 correct                                                   |
| APNs: GOAWAY partway                             | node-pushnotifications 6 |   4,985 |    n/a |    n/a |    n/a |            256.2 |         312 |             231.6 |           1 |                  n/a |                0 | error 10,000; 0/10,000 correct                                                                                            |
| APNs: GOAWAY partway                             | @postles/push            |   4,390 |    n/a |    n/a |    n/a |            276.7 |         270 |             299.1 |           8 |                  n/a |                0 | sent 9,272, retryable 728; 10,000/10,000 correct                                                                          |
| APNs: Cold start (new client, first push)        | node-pushnotifications 6 |      12 |   84.4 |   84.4 |   84.4 |              n/a |          75 |              10.4 |           1 |                  n/a |                0 | sent 1                                                                                                                    |
| APNs: Cold start (new client, first push)        | @postles/push            |      12 |   83.1 |   83.1 |   83.1 |              n/a |          75 |              12.8 |           1 |                  n/a |                0 | sent 1                                                                                                                    |
| FCM: 1 push per call, 1 caller                   | node-pushnotifications 6 |      18 |   55.7 |   57.2 |   58.5 |          5,669.1 |          92 |              12.0 |         200 |                    2 |                0 | sent 200                                                                                                                  |
| FCM: 1 push per call, 1 caller                   | @postles/push            |      19 |   51.7 |   52.4 |   52.7 |          1,672.6 |          78 |              10.6 |           1 |                    1 |                0 | sent 200                                                                                                                  |
| FCM: 1 push per call, 50 callers                 | node-pushnotifications 6 |     329 |  147.0 |  197.4 |  280.1 |          3,264.2 |         180 |              52.3 |       5,000 |                    2 |                0 | sent 5,000                                                                                                                |
| FCM: 1 push per call, 50 callers                 | @postles/push            |     886 |   54.1 |   60.5 |   78.5 |            327.0 |         147 |              15.2 |           1 |                    1 |                0 | sent 5,000                                                                                                                |
| FCM: 10,000 tokens in one send                   | node-pushnotifications 6 |   3,445 |    n/a |    n/a |    n/a |            288.0 |         288 |              53.4 |          20 |                    1 |                0 | sent 10,000                                                                                                               |
| FCM: 10,000 tokens in one send                   | @postles/push            |   5,016 |    n/a |    n/a |    n/a |            219.7 |         223 |              45.7 |           4 |                    1 |                0 | sent 10,000                                                                                                               |
| FCM: 100,000 tokens in one send                  | node-pushnotifications 6 |   5,028 |    n/a |    n/a |    n/a |            237.4 |       1,603 |             184.3 |         200 |                    1 |                0 | sent 100,000                                                                                                              |
| FCM: 100,000 tokens in one send                  | @postles/push            |   6,129 |    n/a |    n/a |    n/a |            157.5 |         478 |              33.2 |           4 |                    1 |                0 | sent 100,000                                                                                                              |
| FCM: 20% dead tokens, 429 bursts                 | node-pushnotifications 6 |   3,869 |    n/a |    n/a |    n/a |            293.5 |         288 |              72.5 |          20 |                    1 |                0 | retryable 1,000, sent 7,210, invalid_token 1,790; 10,000/10,000 correct                                                   |
| FCM: 20% dead tokens, 429 bursts                 | @postles/push            |   4,672 |    n/a |    n/a |    n/a |            236.4 |         227 |              49.7 |           4 |                    1 |                0 | retryable 1,000, invalid_token 1,801, sent 7,199; 10,000/10,000 correct                                                   |
| FCM: GOAWAY partway                              | node-pushnotifications 6 |     n/a |    n/a |    n/a |    n/a |              n/a |         n/a |               n/a |          20 |                    1 |                0 | process exited with code 1: FirebaseMessagingSessionError: Error while making requests: GOAWAY - undefined, Error code: 0 |
| FCM: GOAWAY partway                              | @postles/push            |   4,856 |    n/a |    n/a |    n/a |            233.2 |         226 |              45.4 |           8 |                    1 |                0 | sent 10,000; 10,000/10,000 correct                                                                                        |
| FCM: Cold start (new client, first push)         | node-pushnotifications 6 |       5 |  211.9 |  211.9 |  211.9 |              n/a |          79 |              17.5 |           1 |                    1 |                0 | sent 1                                                                                                                    |
| FCM: Cold start (new client, first push)         | @postles/push            |       7 |  147.7 |  147.7 |  147.7 |              n/a |          75 |              13.5 |           1 |                    1 |                0 | sent 1                                                                                                                    |
| APNs + FCM: Mixed iOS and Android, 10,000 tokens | node-pushnotifications 6 |   4,696 |    n/a |    n/a |    n/a |            258.1 |         327 |             166.1 |          11 |                    1 |                0 | sent 10,000                                                                                                               |
| APNs + FCM: Mixed iOS and Android, 10,000 tokens | @postles/push            |   4,776 |    n/a |    n/a |    n/a |            243.9 |         247 |              94.8 |           8 |                    1 |                0 | sent 10,000                                                                                                               |

| Library                  | Import time ms (median of 5) | Install size MB | Packages installed |
| ------------------------ | ---------------------------: | --------------: | -----------------: |
| node-pushnotifications 6 |                        183.2 |           56.31 |                188 |
| @postles/push            |                         21.9 |            0.47 |                  1 |

What the numbers show:

- **A 10,000-token APNs batch fails with the old library** (5,000 works). It opens a stream for every token at once on one connection; the server refuses streams beyond its 1,000 limit and, after 100 refusals, closes the connection (Node's default; Apple does not document its own limit). Every push in the batch comes back as an error. At 100,000 tokens it also needs 1.5 GB and 8 minutes to fail.
- **The old library opens a new HTTP/2 connection for every FCM `send()` call**, because it builds a new Firebase app each time. With 50 callers that is 5,000 connections and a third of the throughput. It does not ask for a new OAuth token each time: Google's auth library reuses the token, so the fake server saw 2 token requests.
- **A GOAWAY from FCM crashes the old library's process**: `firebase-admin` rejects a promise nobody handles. On APNs its batch had already failed for the stream limit above.
- **Results.** `@postles/push` returned the right status for every push in the error scenarios and resent nothing. When every connection gets GOAWAY at once, pushes that were refused twice come back `retryable` rather than lost.
- **Footprint.** One package and 0.5 MB against 188 packages and 56 MB; importing it takes 22 ms against 183 ms.

The same messages produce these request differences (`.build/bench/compare.md` lists every field):

| Platform | Difference                                                                                                                                                                                                      | Verdict                                                         |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| APNs     | The old library sends no `apns-push-type` header.                                                                                                                                                               | Bug in the old library; Apple requires it.                      |
| APNs     | A background push goes out at `apns-priority: 10` with the old library, `5` with this one.                                                                                                                      | Bug in the old library; Apple requires 5 for background pushes. |
| APNs     | The old library sets `apns-expiration` to 4 weeks when no TTL is given; this one sends none.                                                                                                                    | Intended: no TTL means the platform default.                    |
| FCM      | The old library copies title and body into `android.notification` and `android.data`; this one sends them once in `notification`.                                                                               | Intended.                                                       |
| FCM      | Both send an `apns` block with the same `aps`. In its headers this one adds `apns-push-type`, leaves `apns-topic` to Firebase, sends no 4-week `apns-expiration` and sends a silent push at `apns-priority: 5`. | Intended: the same rules as a direct APNs send.                 |
| FCM      | The old library sets a 4-week `android.ttl` by default; this one leaves it to FCM.                                                                                                                              | Intended: FCM's default is the same.                            |
| FCM      | `android.priority` is lower case from the old library and upper case from this one; both default to high.                                                                                                       | Intended: the FCM v1 API spells the enum in capitals.           |
| FCM      | The old library adds `x-goog-api-client`, `x-firebase-client` and `access_token_auth` headers.                                                                                                                  | Intended: client telemetry only.                                |

### Throughput target

```sh
pnpm bench:apns --sends 100000 --concurrency 1000 --max-connections 4
pnpm bench:fcm --sends 100000 --concurrency 1000 --max-connections 8
```

Both scripts send one batch against a server that answers after `--delay` ms (default 50) and print sends a second, latency, CPU, connections and how busy each event loop was. To profile, run `pnpm bench:build` and then `node --cpu-prof .build/bench/apns.js` with the same flags.

| Platform | `concurrency` | `maxConnections` | Sends/s | p50 ms | p99 ms | Client event loop busy |
| -------- | ------------: | ---------------: | ------: | -----: | -----: | ---------------------: |
| APNs     |           500 |                4 |   6,918 |     67 |    131 |                    85% |
| APNs     |         1,000 |                1 |   7,818 |    116 |    234 |                    91% |
| APNs     |         1,000 |                4 |   8,208 |    115 |    322 |                    97% |
| FCM      |         1,000 |                4 |   6,059 |    159 |    239 |                    80% |
| FCM      |         1,000 |                8 |   7,963 |    118 |    258 |                    97% |
| FCM      |         1,000 |               12 |   8,309 |    109 |    284 |                   100% |

The target of 10,000 sends a second in one process at 50 ms is missed by about 18% on this machine: both platforms top out near 8,200 because the client's event loop is saturated, not the network. APNs gets there on one connection with `concurrency: 1000`; FCM needs at least 8 connections, since 4 connections of 100 streams cap it near 6,000. A CPU profile of the APNs run puts 17% of the time in this library's code, 16% in `node:http2`, 12% in `AbortController`, event listeners and `async_hooks` set up per request, 9% in garbage collection and 7% in promise scheduling.

### Soak

```sh
pnpm bench:soak --minutes 300
```

The `Soak` workflow runs this on demand, or when a pull request gets the `soak` label. It measures the most the runner can send, then sends at a tenth of that for the given time against both fake servers, with a 10x burst for 30 seconds every 15 minutes. Every minute it records heap after a forced garbage collection, RSS, open file descriptors and open sessions, uploads them as the `soak` artifact, and fails if the last 30 minutes average more than 10% above the first 30 for heap, descriptors or sessions.

## Changes in 0.2.0

For callers on `0.1.0`:

- A message one service refuses (too large, a collapse id or topic that is too long, a missing APNs topic, an incomplete Declarative Web Push) no longer throws. Its targets resolve `rejected` with `payload_too_large` or `invalid_message` and the error as `cause`, and the other targets are still sent. `PayloadTooLargeError` now extends the new `InvalidMessageError`, which replaces the `RangeError` and `TypeError` thrown before.
- FCM sends `android.priority: "HIGH"` when the message has no `priority`.
- FCM requests carry an `apns` block built from the shared fields, so iPhones registered with Firebase tokens get the alert, badge, sound and the rest, also under `data-only`. `fcm.apns` is merged over it instead of replacing it.
- Results have an optional `detail` with the service's own error message, filled on every FCM failure.
- An account Google or Amazon refuses gives `auth_error` with `reason: "credentials_refused"` and the OAuth error in `detail`, instead of no reason.
- A closed client throws `ClientClosedError` instead of a plain `Error`.
- `createTestClient()` runs the real encoders and records each `request`; APNs sends use the `apnsTopic` option.

## Development

```sh
pnpm install
pnpm format:check && pnpm typecheck && pnpm test && pnpm build
```

### Releasing

Push a `vX.Y.Z` tag on `main` to publish that version through npm trusted publishing.
