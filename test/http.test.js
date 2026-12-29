import fs from 'fs'
import http from 'http'
import net from 'net'
import path from 'path'
import { Readable } from 'stream'

import { Agent } from 'undici'

import Anvil, { AnvilRequestError } from '../index'
// The built client's own copy, so that changing it changes what the client does. dist/ is
// only there once built, which yarn test does first.
// eslint-disable-next-line import/no-unresolved
import { runtime } from '../dist/runtime'

const assetsDir = path.join(__dirname, 'assets')

// Bun and Deno send requests with their own fetch, which words its errors its own way
const FETCH_ERRORS = runtime.isBun
  ? { connection: /^ECONN(RESET|REFUSED)\b/, redirect: /^UnexpectedRedirect\b/, terminated: /^ECONNRESET\b/ }
  : runtime.isDeno
    ? { connection: /^fetch failed$/, redirect: /redirect/, terminated: /^error reading a body from connection$/ }
    : { connection: /^fetch failed$/, redirect: /^fetch failed$/, terminated: /^terminated$/ }
// They can't send a file as a stream, so read any stream that isn't of a file into memory first
const BUFFERS_STREAMS = runtime.isBun || runtime.isDeno

const RATE_LIMIT_HEADERS = {
  'x-ratelimit-limit': '10',
  'x-ratelimit-interval-ms': '1000',
}

// These tests run the real client (no stubbed _request or _throttle) against a
// local HTTP server so we can see exactly what goes over the wire.
//
// `handler` receives the recorded request and returns a response description:
//   { status = 200, headers = {}, json, body, delayMS = 0 }
function startServer (handler) {
  const requests = []

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', async () => {
      const recorded = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks),
        receivedAt: Date.now(),
        // Identifies the connection, to see whether requests reuse them
        connection: req.socket.remotePort,
      }
      requests.push(recorded)

      const {
        status = 200,
        headers = {},
        json,
        body,
        delayMS = 0,
        destroy = false,
      } = (await handler(recorded, requests.length - 1)) || {}

      // Drop the connection without responding
      if (destroy) {
        req.socket.destroy()
        return
      }

      if (delayMS) {
        await new Promise((resolve) => setTimeout(resolve, delayMS))
      }

      const responseHeaders = { ...RATE_LIMIT_HEADERS, ...headers }
      if (json !== undefined) {
        responseHeaders['content-type'] = 'application/json'
      }
      res.writeHead(status, responseHeaders)
      recorded.respondedAt = Date.now()
      res.end(json !== undefined ? JSON.stringify(json) : body)
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        baseURL: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((resolve) => {
          server.close(resolve)
          // Node 18 waits for keep-alive connections to time out otherwise
          server.closeAllConnections()
        }),
      })
    })
  })
}

// A part of a multipart request body
function getPart (request, name) {
  const boundary = request.headers['content-type'].split('boundary=')[1]
  const parts = request.body.toString('latin1').split(`--${boundary}`)
  return parts.find((part) => part.includes(`name="${name}"`))
}

function getPartBody (part) {
  return part.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '')
}

function decodeAuthHeader (header, scheme) {
  return Buffer.from(header.replace(`${scheme} `, ''), 'base64').toString('ascii')
}

describe('Anvil API Client over HTTP', function () {
  let server
  let handler

  // A generous starting limit so the client doesn't throttle requests that aren't
  // about throttling; no retries, so a test about an error sees one request; and no
  // shared limiter, since a later test's server can get an earlier one's port back.
  function createClient (options = {}) {
    return new Anvil({
      apiKey: 'test-api-key',
      baseURL: server.baseURL,
      requestLimit: 10,
      requestLimitMS: 1000,
      maxRetries: 0,
      shareRateLimiter: false,
      ...options,
    })
  }

  beforeEach(async function () {
    handler = () => ({ json: { data: { ok: true } } })
    server = await startServer((...args) => handler(...args))
  })

  afterEach(async function () {
    sinon.restore()
    await server.close()
  })

  describe('baseURL', function () {
    it('sends fillPDF to {baseURL}/api/v1/fill/{id}.pdf', async function () {
      handler = () => ({ body: '%PDF-1.7' })
      const client = createClient()

      const { statusCode, data } = await client.fillPDF('castEid123', { data: {} })

      expect(statusCode).to.eql(200)
      expect(data.toString()).to.eql('%PDF-1.7')
      expect(server.requests).to.have.length(1)
      expect(server.requests[0].method).to.eql('POST')
      expect(server.requests[0].url).to.eql('/api/v1/fill/castEid123.pdf')
    })

    it('passes VERSION_LATEST through to fillPDF as versionNumber=-1', async function () {
      handler = () => ({ body: '%PDF-1.7' })
      const client = createClient()

      await client.fillPDF('castEid123', { data: {} }, { versionNumber: Anvil.VERSION_LATEST })

      expect(server.requests[0].url).to.eql('/api/v1/fill/castEid123.pdf?versionNumber=-1')
    })

    it('sends generatePDF to {baseURL}/api/v1/generate-pdf', async function () {
      handler = () => ({ body: '%PDF-1.7' })
      const client = createClient()
      const payload = { title: 'Test', data: [{ label: 'Hello', content: 'World' }] }

      await client.generatePDF(payload)

      expect(server.requests[0].method).to.eql('POST')
      expect(server.requests[0].url).to.eql('/api/v1/generate-pdf')
      expect(server.requests[0].headers['content-type']).to.eql('application/json')
      expect(JSON.parse(server.requests[0].body.toString())).to.eql(payload)
    })

    it('sends downloadDocuments to {baseURL}/api/document-group/{eid}.zip', async function () {
      handler = () => ({ body: 'zip data' })
      const client = createClient()

      const { data } = await client.downloadDocuments('docGroupEid123')

      expect(data.toString()).to.eql('zip data')
      expect(server.requests[0].method).to.eql('GET')
      expect(server.requests[0].url).to.eql('/api/document-group/docGroupEid123.zip')
    })

    it('sends GraphQL requests to {baseURL}/graphql', async function () {
      const client = createClient()

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })
      await client.createEtchPacket({ variables: { name: 'Test' } })
      await client.getEtchPacket({ variables: { eid: 'packetEid123' } })
      await client.generateEtchSignUrl({ variables: { signerEid: 'signerEid123', clientUserId: 'user123' } })
      await client.forgeSubmit({ variables: { forgeEid: 'forgeEid123', payload: {} } })
      await client.removeWeldData({ variables: { eid: 'weldDataEid123' } })

      expect(server.requests).to.have.length(6)
      for (const request of server.requests) {
        expect(request.method).to.eql('POST')
        expect(request.url).to.eql('/graphql')
        expect(request.headers['content-type']).to.eql('application/json')
      }
    })

    it('uses a full URL as-is when it is on the baseURL origin', async function () {
      const client = createClient()

      await client.requestREST(`${server.baseURL}/api/v1/some-endpoint`, { method: 'GET' }, { dataType: 'json' })

      expect(server.requests[0].url).to.eql('/api/v1/some-endpoint')
    })

    it('refuses a full URL on another origin without sending anything', async function () {
      const other = await startServer(() => ({ json: { data: { ok: true } } }))
      const client = createClient()
      const url = `${other.baseURL}/steal`

      try {
        await expect(client.requestREST(url, { method: 'GET' }, { dataType: 'json' }))
          .to.be.rejectedWith(`${url} is not on the client's baseURL, ${server.baseURL}.`)
        expect(other.requests).to.have.length(0)
        expect(server.requests).to.have.length(0)
      } finally {
        await other.close()
      }
    })

    it('sends a path without a leading slash to the baseURL host', async function () {
      const client = createClient()

      await client.requestREST('@attacker.example/steal', { method: 'GET' }, { dataType: 'json' })

      expect(server.requests[0].url).to.eql('/@attacker.example/steal')
    })
  })

  describe('headers', function () {
    it('sends Basic auth with the API key and a trailing colon', async function () {
      const client = createClient({ apiKey: 'my-api-key' })

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      const { authorization } = server.requests[0].headers
      expect(authorization).to.match(/^Basic /)
      expect(decodeAuthHeader(authorization, 'Basic')).to.eql('my-api-key:')
    })

    it('sends Bearer auth with the access token', async function () {
      const client = createClient({ apiKey: undefined, accessToken: 'my-access-token' })

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      const { authorization } = server.requests[0].headers
      expect(authorization).to.match(/^Bearer /)
      expect(decodeAuthHeader(authorization, 'Bearer')).to.eql('my-access-token')
    })

    it('sends Bearer auth with a JWT access token as-is', async function () {
      const accessToken = [
        Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
        Buffer.from(JSON.stringify({ sub: 'user123' })).toString('base64url'),
        'c2lnbmF0dXJl',
      ].join('.')
      const client = createClient({ apiKey: undefined, accessToken })

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(server.requests[0].headers.authorization).to.eql(`Bearer ${accessToken}`)
    })

    it('sends the default User-Agent', async function () {
      const { version, description } = require('../package.json')
      const client = createClient()

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(server.requests[0].headers['user-agent']).to.eql(`${description}/${version}`)
    })

    it('sends a custom User-Agent', async function () {
      const client = createClient({ userAgent: 'my-app/1.0' })

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(server.requests[0].headers['user-agent']).to.eql('my-app/1.0')
    })
  })

  describe('rate limiting', function () {
    it('updates the limiter from the first response headers', async function () {
      handler = () => ({
        json: { data: { ok: true } },
        headers: { 'x-ratelimit-limit': '7', 'x-ratelimit-interval-ms': '700' },
      })
      const client = createClient()
      expect(client.limitTokens).to.eql(10)
      expect(client.limitIntervalMs).to.eql(1000)

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(client.hasSetLimiterFromResponse).to.eql(true)
      expect(client.limitTokens).to.eql(7)
      expect(client.limitIntervalMs).to.eql(700)
    })

    it('only reads the limits from the first response', async function () {
      handler = (request, index) => ({
        json: { data: { ok: true } },
        headers: index === 0
          ? { 'x-ratelimit-limit': '7', 'x-ratelimit-interval-ms': '700' }
          : { 'x-ratelimit-limit': '3', 'x-ratelimit-interval-ms': '300' },
      })
      const client = createClient()

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })
      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(client.limitTokens).to.eql(7)
      expect(client.limitIntervalMs).to.eql(700)
    })

    it('keeps the starting limits when the response has no rate limit headers, until one does', async function () {
      handler = (request, index) => ({
        json: { data: { ok: true } },
        headers: index === 0
          ? { 'x-ratelimit-limit': '', 'x-ratelimit-interval-ms': '' }
          : { 'x-ratelimit-limit': '7', 'x-ratelimit-interval-ms': '700' },
      })
      const client = createClient()

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      // A proxy's response, or an error served before the API's rate limit middleware,
      // doesn't fix the client at its starting limits for good
      expect(client.hasSetLimiterFromResponse).to.eql(false)
      expect(client.limitTokens).to.eql(10)
      expect(client.limitIntervalMs).to.eql(1000)

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(client.hasSetLimiterFromResponse).to.eql(true)
      expect(client.limitTokens).to.eql(7)
      expect(client.limitIntervalMs).to.eql(700)
    })

    it('counts a request from when it is sent until an interval after its response', async function () {
      this.timeout(5000)
      // Two slow requests fill the limit; the third must wait for one of their responses,
      // however long that takes, not just for an interval after they were sent
      const intervalMs = 100
      handler = () => ({
        json: { data: { ok: true } },
        headers: { 'x-ratelimit-limit': '2', 'x-ratelimit-interval-ms': String(intervalMs) },
        delayMS: 400,
      })
      const client = createClient({ requestLimit: 2, requestLimitMS: intervalMs })

      await Promise.all([1, 2, 3].map(() =>
        client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' }),
      ))

      // The first request goes alone (it sets the limits), then two go out together
      const [first, second, third] = server.requests
      expect(second.receivedAt).to.be.at.least(first.respondedAt)
      expect(third.receivedAt).to.be.at.least(first.respondedAt + intervalMs)
      expect(third.receivedAt).to.be.below(second.respondedAt + 50)
    })

    it('shares the limits one client learned with every client on the same account', async function () {
      handler = () => ({
        json: { data: { ok: true } },
        headers: { 'x-ratelimit-limit': '3', 'x-ratelimit-interval-ms': '300' },
      })
      // A key of this test's own: the limiter outlives the clients until they are collected
      const apiKey = `shared-${Date.now()}`
      const first = createClient({ apiKey, shareRateLimiter: true })
      const second = createClient({ apiKey, shareRateLimiter: true })
      expect(second.rateLimiter).to.equal(first.rateLimiter)

      await first.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(second.hasSetLimiterFromResponse).to.eql(true)
      expect(second.limitTokens).to.eql(3)
      expect(second.limitIntervalMs).to.eql(300)
      expect(createClient({ apiKey: 'another-key', shareRateLimiter: true }).rateLimiter).to.not.equal(first.rateLimiter)
    })

    it('holds concurrent requests until the first response sets the limits', async function () {
      handler = (request, index) => ({
        json: { data: { index } },
        // Give the other requests plenty of time to sneak out if they were going to
        delayMS: index === 0 ? 150 : 0,
      })
      const client = createClient()

      const results = await Promise.all([1, 2, 3].map(() =>
        client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' }),
      ))

      expect(results.map(({ statusCode }) => statusCode)).to.eql([200, 200, 200])
      expect(server.requests).to.have.length(3)
      const [first, ...rest] = server.requests
      for (const request of rest) {
        expect(request.receivedAt).to.be.at.least(first.respondedAt)
      }
    })

    it('never sends more requests in any interval than the server allows', async function () {
      this.timeout(5000)
      const intervalMs = 300
      handler = () => ({
        json: { data: { ok: true } },
        headers: { 'x-ratelimit-limit': '2', 'x-ratelimit-interval-ms': String(intervalMs) },
      })
      const client = createClient({ requestLimit: 2, requestLimitMS: intervalMs })

      await Promise.all([1, 2, 3, 4, 5, 6].map(() =>
        client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' }),
      ))

      // The API counts requests over a sliding window, so check every window, not just
      // the ones starting at the first request
      const times = server.requests.map(({ receivedAt }) => receivedAt)
      expect(times).to.have.length(6)
      for (const time of times) {
        const inWindow = times.filter((other) => other >= time && other - time < intervalMs)
        expect(inWindow).to.have.length.at.most(2)
      }
    })

    it('sends the first request right away', async function () {
      // The default starting limit of 1 request per second
      const client = new Anvil({ apiKey: 'test-api-key', baseURL: server.baseURL, shareRateLimiter: false })

      const start = Date.now()
      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(Date.now() - start).to.be.below(300)
    })

    it('does not hold back requests that are within the limit', async function () {
      handler = () => ({
        json: { data: { ok: true } },
        headers: { 'x-ratelimit-limit': '5', 'x-ratelimit-interval-ms': '1000' },
      })
      const client = new Anvil({ apiKey: 'test-api-key', baseURL: server.baseURL, shareRateLimiter: false })

      const start = Date.now()
      for (let i = 0; i < 5; i++) {
        await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })
      }

      expect(server.requests).to.have.length(5)
      expect(Date.now() - start).to.be.below(500)
    })

    it('waits for the interval from the server, not requestLimitMS', async function () {
      handler = () => ({
        json: { data: { ok: true } },
        headers: { 'x-ratelimit-limit': '1', 'x-ratelimit-interval-ms': '200' },
      })
      // requestLimitMS defaults to 1000
      const client = new Anvil({ apiKey: 'test-api-key', baseURL: server.baseURL, shareRateLimiter: false })

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })
      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      const waitedMS = server.requests[1].receivedAt - server.requests[0].receivedAt
      // 200ms interval + 50ms buffer
      expect(waitedMS).to.be.within(240, 700)
    })

    it('lets waiting requests go ahead when the first request fails', async function () {
      handler = (request, index) => index === 0 ? { destroy: true, delayMS: 50 } : { json: { data: { ok: true } } }
      // No retries, so the first request fails for good
      const client = createClient({ maxRetries: 0 })

      const results = await Promise.allSettled([1, 2, 3].map(() =>
        client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' }),
      ))

      expect(results[0].status).to.eql('rejected')
      expect(results[0].reason.message).to.match(FETCH_ERRORS.connection)
      expect(results.slice(1).map(({ status, value }) => status === 'fulfilled' && value.statusCode)).to.eql([200, 200])
    })

    it('accepts null client options, even on the first request', async function () {
      // This used to throw before the request was sent, which left the gate for the
      // first response closed and every later request waiting on it forever
      const client = createClient()

      const first = await client.requestREST('/api/v1/generate-pdf', { method: 'GET' }, null)
      expect(first.statusCode).to.eql(200)

      const { statusCode } = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })
      expect(statusCode).to.eql(200)
      expect(server.requests).to.have.length(2)
    })

    it('falls back to 1 request per second when the starting limits are invalid', async function () {
      const client = createClient({ requestLimit: 0, requestLimitMS: -5 })
      expect(client.limitTokens).to.eql(1)
      expect(client.limitIntervalMs).to.eql(1000)

      const { statusCode } = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(statusCode).to.eql(200)
    })

    it('retries a 429 after retry-after seconds plus a 50ms buffer', async function () {
      handler = (request, index) => index === 0
        ? { status: 429, headers: { 'retry-after': '0.3' } }
        : { json: { data: { ok: true } } }
      const client = createClient()

      const { statusCode, data, errors } = await client.requestGraphQL(
        { query: '{ currentUser { eid } }' },
        { dataType: 'json' },
      )

      expect(statusCode).to.eql(200)
      expect(data).to.eql({ data: { ok: true } })
      expect(errors).to.be.undefined
      expect(server.requests).to.have.length(2)

      const waitedMS = server.requests[1].receivedAt - server.requests[0].respondedAt
      // 300ms from retry-after + 50ms buffer. Allow a little timer slop below, more above.
      expect(waitedMS).to.be.within(340, 700)
    })

    it('retries a 429 after a second plus the buffer when there is no retry-after', async function () {
      this.timeout(4000)
      handler = (request, index) => index === 0
        ? { status: 429 }
        : { json: { data: { ok: true } } }
      const client = createClient()

      const { statusCode } = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(statusCode).to.eql(200)
      const waitedMS = server.requests[1].receivedAt - server.requests[0].respondedAt
      // Retrying every 50ms would hammer a server that is already turning requests away
      expect(waitedMS).to.be.within(1040, 1600)
    })

    it('caps a 429 retry-after at 60 seconds', async function () {
      // Checked through the delay function rather than by waiting a minute
      const { retryDelayMs } = require('../src/rate-limiter')
      expect(retryDelayMs('3600')).to.eql(60050)
      expect(retryDelayMs('0.3')).to.eql(350)
      expect(retryDelayMs('Wed, 21 Oct 2026 07:28:00 GMT')).to.eql(1050)
    })

    it('keeps retrying until the request is not rate limited', async function () {
      handler = (request, index) => index < 3
        ? { status: 429, headers: { 'retry-after': '0' } }
        : { json: { data: { ok: true } } }
      const client = createClient()

      const { statusCode } = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(statusCode).to.eql(200)
      expect(server.requests).to.have.length(4)
    })
  })

  describe('retries', function () {
    const query = { query: '{ currentUser { eid } }' }
    const gap = (index) => server.requests[index].receivedAt - server.requests[index - 1].respondedAt

    it('retries a 5xx with exponential backoff', async function () {
      this.timeout(4000)
      handler = (request, index) => index < 2 ? { status: 503 } : { json: { data: { ok: true } } }
      const client = createClient({ maxRetries: 5 })

      const { statusCode, errors } = await client.requestGraphQL(query, { dataType: 'json' })

      expect(statusCode).to.eql(200)
      expect(errors).to.be.undefined
      expect(server.requests).to.have.length(3)
      // 100ms, then 200ms. Allow a little timer slop below, more above.
      expect(gap(1)).to.be.within(90, 400)
      expect(gap(2)).to.be.within(190, 600)
    })

    it('waits for a 5xx retry-after instead of backing off', async function () {
      handler = (request, index) => index === 0
        ? { status: 503, headers: { 'retry-after': '0.3' } }
        : { json: { data: { ok: true } } }
      const client = createClient({ maxRetries: 5 })

      const { statusCode } = await client.requestGraphQL(query, { dataType: 'json' })

      expect(statusCode).to.eql(200)
      expect(gap(1)).to.be.within(290, 700)
    })

    it('gives up after maxRetries and resolves with the last error', async function () {
      handler = () => ({ status: 502, json: { name: 'BadGateway', message: 'Bad Gateway' } })
      const client = createClient({ maxRetries: 2 })

      const { statusCode, errors } = await client.requestGraphQL(query, { dataType: 'json' })

      expect(statusCode).to.eql(502)
      expect(errors).to.eql([{ name: 'BadGateway', message: 'Bad Gateway' }])
      expect(server.requests).to.have.length(3)
    })

    it('does not retry a 4xx', async function () {
      handler = () => ({ status: 400, json: { name: 'ValidationError', message: 'Bad' } })
      const client = createClient({ maxRetries: 5 })

      const { statusCode } = await client.requestGraphQL(query, { dataType: 'json' })

      expect(statusCode).to.eql(400)
      expect(server.requests).to.have.length(1)
    })

    it('retries when the connection drops before a response', async function () {
      handler = (request, index) => index === 0 ? { destroy: true } : { json: { data: { ok: true } } }
      const client = createClient({ maxRetries: 5 })

      const { statusCode } = await client.requestGraphQL(query, { dataType: 'json' })

      expect(statusCode).to.eql(200)
      expect(server.requests).to.have.length(2)
    })

    it('retries a file upload by reading the file again', async function () {
      handler = (request, index) => index === 0 ? { status: 503 } : { json: { data: { ok: true } } }
      const client = createClient({ maxRetries: 5 })

      const { statusCode } = await client.createEtchPacket({
        variables: {
          name: 'Test',
          files: [{ id: 'file', title: 'File', file: Anvil.prepareGraphQLFile(path.join(assetsDir, 'dummy.pdf')) }],
        },
      })

      expect(statusCode).to.eql(200)
      expect(server.requests).to.have.length(2)
      expect(server.requests[1].body.length).to.eql(server.requests[0].body.length)
    })

    it('rejects with the error when retries are off', async function () {
      handler = (request, index) => index === 0 ? { destroy: true } : { json: { data: { ok: true } } }
      const client = createClient({ maxRetries: 0 })

      const error = await client.requestGraphQL(query, { dataType: 'json' }).then(() => null, (err) => err)

      expect(error.message).to.match(FETCH_ERRORS.connection)
      expect(server.requests).to.have.length(1)
    })
  })

  describe('timeout', function () {
    // undici checks its timeouts about once a second, so these use seconds
    const query = { query: '{ currentUser { eid } }' }

    it('rejects, and does not retry, when the response headers take longer than the timeout', async function () {
      this.timeout(8000)
      handler = () => ({ json: { data: { ok: true } }, delayMS: 2500 })
      const client = createClient({ timeout: 1000, maxRetries: 5 })

      const error = await client.requestGraphQL(query, { dataType: 'json' }).then(() => null, (err) => err)

      expect(error).to.be.an.instanceof(TypeError)
      expect(error.cause.code).to.eql('UND_ERR_HEADERS_TIMEOUT')
      expect(server.requests).to.have.length(1)
    })

    it('can be overridden for one request', async function () {
      this.timeout(8000)
      handler = () => ({ json: { data: { ok: true } }, delayMS: 2500 })
      const client = createClient({ timeout: 1000 })

      const { statusCode } = await client.requestGraphQL(query, { dataType: 'json', timeout: 0 })

      expect(statusCode).to.eql(200)
    })

    it('is left to a dispatcher of your own', async function () {
      // On Bun and Deno, the client times requests out itself
      if (runtime.isBun || runtime.isDeno) this.skip()
      this.timeout(8000)
      handler = () => ({ json: { data: { ok: true } }, delayMS: 1500 })
      const client = createClient({ timeout: 1000, dispatcher: new Agent() })

      const { statusCode } = await client.requestGraphQL(query, { dataType: 'json' })

      expect(statusCode).to.eql(200)
    })
  })

  describe('connections', function () {
    // A response body that is never read holds on to its connection, so the next
    // request has to open another. Bodies that nothing will use are read and discarded.
    const bigBody = 'x'.repeat(200 * 1024)
    const connections = () => new Set(server.requests.map(({ connection }) => connection)).size

    it('reuses the connection after retrying a 429 that had a body', async function () {
      handler = (request, index) => index < 3
        ? { status: 429, headers: { 'retry-after': '0' }, body: bigBody }
        : { json: { data: { ok: true } } }
      const client = createClient()

      const { statusCode } = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(statusCode).to.eql(200)
      expect(server.requests).to.have.length(4)
      expect(connections()).to.eql(1)
    })

    it('reuses the connection after a non-JSON error response to a GraphQL request', async function () {
      handler = (request, index) => index === 0
        ? { status: 502, body: bigBody }
        : { json: { data: { ok: true } } }
      const client = createClient()

      const { errors } = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })
      expect(errors).to.eql([{ name: 'Bad Gateway', message: 'Bad Gateway' }])
      // undici returns the connection to its pool a tick after the body has been read
      await new Promise((resolve) => setTimeout(resolve, 20))
      const { statusCode } = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(statusCode).to.eql(200)
      expect(connections()).to.eql(1)
    })

    it('reuses the connection after a non-JSON error response to a REST request with throwOnError on', async function () {
      handler = (request, index) => index === 0
        ? { status: 502, body: bigBody }
        : { body: '%PDF-1.7' }
      const client = createClient({ throwOnError: true })

      const error = await client.fillPDF('castEid123', { data: {} }).then(
        () => { throw new Error('Expected a rejection') },
        (err) => err,
      )
      expect(error).to.be.an.instanceof(AnvilRequestError)
      expect(error.statusCode).to.eql(502)
      // undici returns the connection to its pool a tick after the body has been read
      await new Promise((resolve) => setTimeout(resolve, 20))
      const { statusCode } = await client.fillPDF('castEid123', { data: {} })

      expect(statusCode).to.eql(200)
      expect(connections()).to.eql(1)
    })
  })

  describe('errors', function () {
    it('returns GraphQL errors from a 200 response', async function () {
      const errors = [{ message: 'Not Found', path: ['etchPacket'] }]
      handler = () => ({ json: { data: { etchPacket: null }, errors } })
      const client = createClient()

      const result = await client.getEtchPacket({ variables: { eid: 'nope' } })

      expect(result.statusCode).to.eql(200)
      expect(result.errors).to.eql(errors)
      expect(result.data).to.be.undefined
    })

    it('returns a REST validation error with its fields', async function () {
      const error = { name: 'ValidationError', fields: [{ message: 'Required', property: 'data' }] }
      handler = () => ({ status: 400, json: error })
      const client = createClient()

      const result = await client.generatePDF({})

      expect(result.statusCode).to.eql(400)
      expect(result.errors).to.eql([error])
    })

    it('uses the status text for a non-JSON error response', async function () {
      handler = () => ({ status: 502, headers: { 'content-type': 'text/html' }, body: '<html>Bad Gateway</html>' })
      const client = createClient()

      const result = await client.fillPDF('castEid123', { data: {} })

      expect(result.statusCode).to.eql(502)
      expect(result.errors).to.eql([{ name: 'Bad Gateway', message: 'Bad Gateway' }])
    })

    it('uses the status text for an empty error response', async function () {
      handler = () => ({ status: 500 })
      const client = createClient()

      const result = await client.downloadDocuments('docGroupEid123')

      expect(result.statusCode).to.eql(500)
      expect(result.errors).to.eql([{ name: 'Internal Server Error', message: 'Internal Server Error' }])
    })

    it('returns a parsing error for an empty JSON response', async function () {
      handler = () => ({ headers: { 'content-type': 'application/json' } })
      const client = createClient()

      const result = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(result.statusCode).to.eql(200)
      expect(result.errors).to.have.length(1)
      expect(result.errors[0].name).to.eql('SyntaxError')
    })

    it('rejects when the server cannot be reached', async function () {
      const client = createClient()
      await server.close()

      const error = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })
        .then(() => null, (err) => err)

      expect(error).to.be.an.instanceof(TypeError)
      expect(error.message).to.match(FETCH_ERRORS.connection)
      // Deno's own fetch gives no code
      if (!runtime.isDeno) {
        expect((error.cause ?? error).code).to.eql('ECONNREFUSED')
      }
    })
  })

  describe('throwOnError', function () {
    const query = { query: '{ currentUser { eid } }' }
    const validationError = { name: 'ValidationError', fields: [{ message: 'Required', property: 'data' }] }
    const restError = () => ({ status: 400, json: validationError })
    const graphQLError = () => ({ json: { data: null, errors: [{ message: 'Not Found', path: ['x'] }] } })

    // Every public method that resolves with `errors`. Their twins (fillPdf etc.) call these.
    const methods = {
      fillPDF: [restError, (client, options) => client.fillPDF('castEid123', { data: {} }, options)],
      generatePDF: [restError, (client, options) => client.generatePDF({ data: [] }, options)],
      downloadDocuments: [restError, (client, options) => client.downloadDocuments('docGroupEid123', options)],
      requestREST: [restError, (client, options) => client.requestREST('/api/v1/thing', { method: 'GET' }, { dataType: 'json', ...options })],
      requestGraphQL: [graphQLError, (client, options) => client.requestGraphQL(query, { dataType: 'json', ...options })],
      createEtchPacket: [graphQLError, (client) => client.createEtchPacket({ variables: { name: 'Test' } })],
      getCurrentUser: [graphQLError, (client) => client.getCurrentUser()],
      getEtchPacket: [graphQLError, (client) => client.getEtchPacket({ variables: { eid: 'packetEid123' } })],
      generateEtchSignUrl: [graphQLError, (client) => client.generateEtchSignUrl({ variables: { signerEid: 'signerEid123', clientUserId: 'user123' } })],
      forgeSubmit: [graphQLError, (client) => client.forgeSubmit({ variables: { forgeEid: 'forgeEid123', payload: {} } })],
      removeWeldData: [graphQLError, (client) => client.removeWeldData({ variables: { eid: 'weldDataEid123' } })],
    }

    const rejection = (promise) => promise.then(
      (value) => { throw new Error(`Expected a rejection, but resolved with ${JSON.stringify(value)}`) },
      (err) => err,
    )
    const withoutResponse = ({ response, ...rest }) => rest

    it('covers every public method', function () {
      const twins = ['fillPdf', 'generatePdf', 'generateEtchSignURL', 'requestGraphql', 'requestGraphQl', 'requestRest']
      const publicMethods = Object.getOwnPropertyNames(Anvil.prototype)
        .filter((name) => typeof Object.getOwnPropertyDescriptor(Anvil.prototype, name).value === 'function')
        .filter((name) => name !== 'constructor' && !name.startsWith('_') && !twins.includes(name))
      expect(publicMethods.sort()).to.eql(Object.keys(methods).sort())
    })

    for (const [name, [errorResponse, call]] of Object.entries(methods)) {
      it(`${name} rejects with an AnvilRequestError for an error response`, async function () {
        handler = errorResponse
        const resolved = await call(createClient())

        const error = await rejection(call(createClient({ throwOnError: true })))

        expect(error).to.be.an.instanceof(AnvilRequestError)
        expect(error.statusCode).to.eql(resolved.statusCode)
        expect(error.errors).to.eql(resolved.errors)
        expect(error.response.status).to.eql(resolved.statusCode)
      })

      it(`${name} resolves as before with throwOnError off`, async function () {
        handler = errorResponse

        const byDefault = await call(createClient())
        const off = await call(createClient({ throwOnError: false }))

        expect(byDefault.errors).to.have.length(1)
        expect(withoutResponse(off)).to.eql(withoutResponse(byDefault))
        expect(Object.keys(off).sort()).to.eql(Object.keys(byDefault).sort())
      })
    }

    it('resolves a successful request the same as with throwOnError off', async function () {
      handler = (request) => request.url === '/graphql' ? { json: { data: { ok: true } } } : { body: '%PDF-1.7' }
      const on = createClient({ throwOnError: true })
      const off = createClient()

      const pdfOn = await on.fillPDF('castEid123', { data: {} })
      const pdfOff = await off.fillPDF('castEid123', { data: {} })
      expect(pdfOn.data.toString()).to.eql('%PDF-1.7')
      expect(withoutResponse(pdfOn)).to.eql(withoutResponse(pdfOff))

      const graphQLOn = await on.requestGraphQL(query, { dataType: 'json' })
      expect(graphQLOn).to.eql({ statusCode: 200, data: { data: { ok: true } }, errors: undefined })
      expect(graphQLOn).to.eql(await off.requestGraphQL(query, { dataType: 'json' }))
    })

    it('describes a REST error, with its status code, fields and response', async function () {
      handler = restError
      const client = createClient({ throwOnError: true })

      const error = await rejection(client.fillPDF('castEid123', { data: {} }))

      expect(error.name).to.eql('AnvilRequestError')
      expect(error.message).to.eql('400: ValidationError (data: Required)')
      expect(error.statusCode).to.eql(400)
      expect(error.errors).to.eql([validationError])
      expect(error.data).to.be.undefined
      expect(error.response.headers.get('x-ratelimit-limit')).to.eql('10')
    })

    it('rejects for a non-JSON error response', async function () {
      handler = () => ({ status: 502, headers: { 'content-type': 'text/html' }, body: '<html>Bad Gateway</html>' })
      const client = createClient({ throwOnError: true })

      const error = await rejection(client.downloadDocuments('docGroupEid123'))

      expect(error.message).to.eql('502: Bad Gateway: Bad Gateway')
      expect(error.errors).to.eql([{ name: 'Bad Gateway', message: 'Bad Gateway' }])
      // The body has been read and discarded, so that it doesn't hold on to its connection
      expect(error.response.bodyUsed).to.eql(true)
      expect(error.response.status).to.eql(502)
    })

    it('rejects for a JSON response that cannot be parsed', async function () {
      handler = () => ({ headers: { 'content-type': 'application/json' } })
      const client = createClient({ throwOnError: true })

      const error = await rejection(client.requestREST('/api/v1/thing', { method: 'GET' }, { dataType: 'json' }))

      expect(error).to.be.an.instanceof(AnvilRequestError)
      expect(error.statusCode).to.eql(200)
      expect(error.errors[0].name).to.eql('SyntaxError')
      expect(error.message).to.match(/^200: SyntaxError: /)
    })

    it('puts the data from a partly successful GraphQL response on the error', async function () {
      const errors = [{ message: 'Not Found', path: ['etchPacket'] }, { message: 'Forbidden', path: ['weldData'] }]
      const data = { etchPacket: null, weldData: { eid: 'weldDataEid123' } }
      handler = () => ({ json: { data, errors } })

      const error = await rejection(createClient({ throwOnError: true }).requestGraphQL(query, { dataType: 'json' }))
      const resolved = await createClient().requestGraphQL(query, { dataType: 'json' })

      expect(error.message).to.eql('200: Not Found; Forbidden')
      expect(error.statusCode).to.eql(200)
      expect(error.errors).to.eql(errors)
      expect(error.data).to.eql(data)
      expect(error.response.status).to.eql(200)
      // The method still doesn't resolve with it
      expect(resolved).to.eql({ statusCode: 200, data: undefined, errors })
    })

    it('lets the per-call option override the client option', async function () {
      handler = restError
      const on = createClient({ throwOnError: true })
      const off = createClient({ throwOnError: false })
      const unset = createClient()

      expect((await on.fillPDF('castEid123', { data: {} }, { throwOnError: false })).statusCode).to.eql(400)
      expect((await on.requestGraphQL(query, { dataType: 'json', throwOnError: false })).statusCode).to.eql(400)

      expect(await rejection(off.fillPDF('castEid123', { data: {} }, { throwOnError: true }))).to.be.an.instanceof(AnvilRequestError)
      expect(await rejection(unset.requestREST('/api/v1/thing', { method: 'GET' }, { dataType: 'json', throwOnError: true }))).to.be.an.instanceof(AnvilRequestError)
    })

    it('still rejects with the fetch error when the server cannot be reached', async function () {
      const client = createClient({ throwOnError: true })
      await server.close()

      const error = await rejection(client.requestGraphQL(query, { dataType: 'json' }))

      expect(error).to.not.be.an.instanceof(AnvilRequestError)
      expect(error).to.be.an.instanceof(TypeError)
      expect(error.message).to.match(FETCH_ERRORS.connection)
      // Deno's own fetch gives no code
      if (!runtime.isDeno) {
        expect((error.cause ?? error).code).to.eql('ECONNREFUSED')
      }
    })

    it('still throws for invalid arguments', async function () {
      const client = createClient({ throwOnError: true })

      expect(() => client.fillPDF('castEid123', { data: {} }, { dataType: 'nope' })).to.throw('dataType must be one of')
    })

    it('retries a 429 rather than rejecting', async function () {
      handler = (request, index) => index === 0
        ? { status: 429, headers: { 'retry-after': '0' } }
        : { json: { data: { ok: true } } }
      const client = createClient({ throwOnError: true })

      const { statusCode, data } = await client.requestGraphQL(query, { dataType: 'json' })

      expect(statusCode).to.eql(200)
      expect(data).to.eql({ data: { ok: true } })
      expect(server.requests).to.have.length(2)
    })

    it('lets waiting requests go ahead when the first response is an error', async function () {
      handler = (request, index) => index === 0
        ? { ...graphQLError(), delayMS: 50, headers: { 'x-ratelimit-limit': '7', 'x-ratelimit-interval-ms': '700' } }
        : { json: { data: { ok: true } } }
      const client = createClient({ throwOnError: true })

      const results = await Promise.allSettled([1, 2, 3].map(() => client.requestGraphQL(query, { dataType: 'json' })))

      expect(results[0].status).to.eql('rejected')
      expect(results[0].reason).to.be.an.instanceof(AnvilRequestError)
      expect(results.slice(1).map(({ status, value }) => status === 'fulfilled' && value.statusCode)).to.eql([200, 200])
      // The error response still set the limits
      expect(client.limitTokens).to.eql(7)
      expect(client.limitIntervalMs).to.eql(700)

      const { statusCode } = await client.requestGraphQL(query, { dataType: 'json' })
      expect(statusCode).to.eql(200)
    })

    it('still throttles the request after one that rejected', async function () {
      handler = (request, index) => ({
        ...(index === 0 ? restError() : { json: { data: { ok: true } } }),
        headers: { 'x-ratelimit-limit': '1', 'x-ratelimit-interval-ms': '200' },
      })
      const client = createClient({ throwOnError: true })

      await rejection(client.requestREST('/api/v1/thing', { method: 'GET' }, { dataType: 'json' }))
      const { statusCode } = await client.requestGraphQL(query, { dataType: 'json' })

      expect(statusCode).to.eql(200)
      const waitedMS = server.requests[1].receivedAt - server.requests[0].receivedAt
      // 200ms interval + 50ms buffer
      expect(waitedMS).to.be.within(240, 700)
    })
  })

  describe('file uploads', function () {
    it('sends a prepared Buffer as a multipart GraphQL upload', async function () {
      const client = createClient()
      const file = Anvil.prepareGraphQLFile(Buffer.from('%PDF-1.7 buffer'), {
        filename: 'from-buffer.pdf',
        mimetype: 'application/pdf',
      })

      await client.createEtchPacket({
        variables: {
          files: [{ id: 'file1', title: 'File', file }],
        },
      })

      const [request] = server.requests
      expect(request.url).to.eql('/graphql')
      expect(request.headers['content-type']).to.match(/^multipart\/form-data; boundary=/)

      const operations = JSON.parse(getPartBody(getPart(request, 'operations')))
      expect(operations.variables.files[0]).to.eql({ id: 'file1', title: 'File', file: null })
      expect(operations.query).to.include('createEtchPacket')

      const map = JSON.parse(getPartBody(getPart(request, 'map')))
      expect(map).to.eql({ 1: ['variables.files.0.file'] })

      const filePart = getPart(request, '1')
      expect(filePart).to.include('filename="from-buffer.pdf"')
      expect(filePart).to.include('Content-Type: application/pdf')
      expect(getPartBody(filePart)).to.eql('%PDF-1.7 buffer')
    })

    it('sends a file stream using its own filename', async function () {
      const client = createClient()
      const file = fs.createReadStream(path.join(assetsDir, 'dummy.pdf'))

      await client.requestGraphQL({
        query: 'mutation Upload($file: Upload!) { upload(file: $file) }',
        variables: { input: { file } },
      }, { dataType: 'json' })

      const [request] = server.requests
      const map = JSON.parse(getPartBody(getPart(request, 'map')))
      expect(map).to.eql({ 1: ['variables.input.file'] })
      expect(getPart(request, '1')).to.include('filename="dummy.pdf"')
      expect(Buffer.from(getPartBody(getPart(request, '1')), 'latin1'))
        .to.eql(fs.readFileSync(path.join(assetsDir, 'dummy.pdf')))
    })

    it('sends several files with one map entry each', async function () {
      const client = createClient()

      await client.createEtchPacket({
        variables: {
          files: [
            { id: 'a', file: Anvil.prepareGraphQLFile(Buffer.from('a'), { filename: 'a.pdf' }) },
            { id: 'b', file: Anvil.prepareGraphQLFile(Buffer.from('b'), { filename: 'b.pdf' }) },
          ],
        },
      })

      const [request] = server.requests
      const map = JSON.parse(getPartBody(getPart(request, 'map')))
      expect(map).to.eql({
        1: ['variables.files.0.file'],
        2: ['variables.files.1.file'],
      })
      expect(getPart(request, '1')).to.include('filename="a.pdf"')
      expect(getPart(request, '2')).to.include('filename="b.pdf"')
    })

    it('sends a file from a path using its own filename, with a Content-Length', async function () {
      const client = createClient()
      const filePath = path.join(assetsDir, 'dummy.pdf')

      await client.createEtchPacket({
        variables: { files: [{ id: 'file1', file: Anvil.prepareGraphQLFile(filePath) }] },
      })

      const [request] = server.requests
      expect(request.headers['content-length']).to.eql(String(request.body.length))
      expect(getPart(request, '1')).to.include('filename="dummy.pdf"')
      expect(Buffer.from(getPartBody(getPart(request, '1')), 'latin1')).to.eql(fs.readFileSync(filePath))
    })

    it('sends a stream that has no path, using the given filename', async function () {
      const client = createClient()
      const file = Anvil.prepareGraphQLFile(Readable.from([Buffer.from('%PDF-1.7 '), Buffer.from('streamed')]), {
        filename: 'from-a-stream.pdf',
        mimetype: 'application/pdf',
      })

      await client.createEtchPacket({ variables: { files: [{ id: 'file1', file }] } })

      const [request] = server.requests
      if (BUFFERS_STREAMS) {
        expect(request.headers['content-length']).to.eql(String(request.body.length))
      } else {
        // Its size isn't known up front, so the request is chunked
        expect(request.headers['transfer-encoding']).to.eql('chunked')
      }
      const filePart = getPart(request, '1')
      expect(filePart).to.include('filename="from-a-stream.pdf"')
      expect(filePart).to.include('Content-Type: application/pdf')
      expect(getPartBody(filePart)).to.eql('%PDF-1.7 streamed')
    })

    it('does not name a file "undefined" when there is no filename', async function () {
      const client = createClient()
      const file = Anvil.prepareGraphQLFile(Buffer.from('data'), { ignoreFilenameValidation: true })

      await client.createEtchPacket({ variables: { files: [{ id: 'file1', file }] } })

      const filePart = getPart(server.requests[0], '1')
      expect(filePart).to.include('filename="blob"')
      expect(getPartBody(filePart)).to.eql('data')
    })

    it('sends a stream of strings', async function () {
      const client = createClient()
      const file = Anvil.prepareGraphQLFile(Readable.from(['%PDF-1.7 ', '', 'from strings']), { filename: 'strings.pdf' })

      await client.createEtchPacket({ variables: { files: [{ id: 'file1', file }] } })

      expect(getPartBody(getPart(server.requests[0], '1'))).to.eql('%PDF-1.7 from strings')
    })

    it('sends only the part of a file stream between its start and end', async function () {
      const client = createClient()
      const filePath = path.join(assetsDir, 'dummy.pdf')
      const file = fs.createReadStream(filePath, { start: 10, end: 99 })

      await client.createEtchPacket({ variables: { files: [{ id: 'file1', file }] } })

      const [request] = server.requests
      expect(request.headers['content-length']).to.eql(String(request.body.length))
      expect(Buffer.from(getPartBody(getPart(request, '1')), 'latin1')).to.eql(fs.readFileSync(filePath).subarray(10, 100))
    })

    it('names a stream with no path or filename "blob"', async function () {
      const client = createClient()
      const file = Anvil.prepareGraphQLFile(Readable.from([Buffer.from('data')]), { ignoreFilenameValidation: true })

      await client.createEtchPacket({ variables: { files: [{ id: 'file1', file }] } })

      expect(getPart(server.requests[0], '1')).to.include('filename="blob"')
    })

    describe('when the upload is retried after a 429', function () {
      const filePath = path.join(assetsDir, 'dummy.pdf')

      beforeEach(function () {
        handler = (request, index) => index === 0
          ? { status: 429, headers: { 'retry-after': '0' } }
          : { json: { data: { ok: true } } }
      })

      it('sends a file from a path in full again', async function () {
        const client = createClient()

        const { statusCode } = await client.createEtchPacket({
          variables: { files: [{ id: 'file1', file: Anvil.prepareGraphQLFile(filePath) }] },
        })

        expect(statusCode).to.eql(200)
        expect(server.requests).to.have.length(2)
        expect(Buffer.from(getPartBody(getPart(server.requests[1], '1')), 'latin1')).to.eql(fs.readFileSync(filePath))
      })

      it('sends a file stream in full again', async function () {
        const client = createClient()

        const { statusCode } = await client.createEtchPacket({
          variables: { files: [{ id: 'file1', file: fs.createReadStream(filePath) }] },
        })

        expect(statusCode).to.eql(200)
        expect(server.requests).to.have.length(2)
        expect(Buffer.from(getPartBody(getPart(server.requests[1], '1')), 'latin1')).to.eql(fs.readFileSync(filePath))
      })

      it('fails, rather than sending an empty file, for a stream that can only be read once', async function () {
        if (BUFFERS_STREAMS) this.skip()
        const client = createClient()
        const file = Anvil.prepareGraphQLFile(Readable.from([Buffer.from('data')]), { filename: 'once.pdf' })

        const error = await client.createEtchPacket({ variables: { files: [{ id: 'file1', file }] } })
          .then(() => null, (err) => err)

        expect(server.requests).to.have.length(1)
        expect(error.message).to.match(/^Can't send once.pdf again because its stream has already been read/)
      })

      it('sends a stream that has no path in full again, on Bun and Deno', async function () {
        if (!BUFFERS_STREAMS) this.skip()
        const client = createClient()
        const file = Anvil.prepareGraphQLFile(Readable.from([Buffer.from('data')]), { filename: 'once.pdf' })

        const { statusCode } = await client.createEtchPacket({ variables: { files: [{ id: 'file1', file }] } })

        expect(statusCode).to.eql(200)
        expect(server.requests).to.have.length(2)
        expect(getPartBody(getPart(server.requests[1], '1'))).to.eql('data')
      })
    })

    it('cancels the request, rather than crashing, when a stream fails while being sent', async function () {
      const client = createClient()
      let unhandled
      const onUnhandled = (err) => { unhandled = err }
      process.on('unhandledRejection', onUnhandled)
      const stream = new Readable({
        read () {
          this.push(Buffer.from('data'))
          this.destroy(new Error('disk on fire'))
        },
      })
      const file = Anvil.prepareGraphQLFile(stream, { filename: 'bad.pdf' })
      sinon.stub(console, 'warn')

      const error = await client.createEtchPacket({ variables: { files: [{ id: 'file1', file }] } })
        .then(() => null, (err) => err)
      await new Promise((resolve) => setImmediate(resolve))
      process.off('unhandledRejection', onUnhandled)

      if (BUFFERS_STREAMS) {
        // The stream is read before the request is sent
        expect(error.message).to.eql('disk on fire')
        expect(server.requests).to.have.length(0)
      } else {
        // fetch rejects with a DOMException, which chai doesn't count as an Error
        expect(error.name).to.eql('AbortError')
      }
      expect(console.warn).to.have.been.calledWith(sinon.match({ message: 'disk on fire' }))
      expect(unhandled).to.be.undefined
    })

    it('does not follow redirects for uploads', async function () {
      handler = () => ({ status: 307, headers: { location: '/graphql-elsewhere' } })
      const client = createClient()

      await expect(client.createEtchPacket({
        variables: { files: [{ id: 'file1', file: Anvil.prepareGraphQLFile(Buffer.from('data'), { filename: 'a.pdf' }) }] },
      })).to.be.rejectedWith(FETCH_ERRORS.redirect)

      expect(server.requests).to.have.length(1)
    })

    it('sends a base64 upload as plain JSON', async function () {
      const client = createClient()
      const file = {
        data: Buffer.from('%PDF-1.7').toString('base64'),
        filename: 'base64.pdf',
        mimetype: 'application/pdf',
      }

      await client.createEtchPacket({ variables: { files: [{ id: 'file1', file }] } })

      const [request] = server.requests
      expect(request.headers['content-type']).to.eql('application/json')
      expect(JSON.parse(request.body.toString()).variables.files[0].file).to.eql(file)
    })
  })

  describe('responses', function () {
    it('returns a Node stream for dataType stream', async function () {
      handler = () => ({ body: 'zip data' })
      const client = createClient()

      const { data } = await client.downloadDocuments('docGroupEid123', { dataType: 'stream' })

      expect(data).to.be.an.instanceof(Readable)
      const chunks = []
      for await (const chunk of data) chunks.push(chunk)
      expect(Buffer.concat(chunks).toString()).to.eql('zip data')
    })

    it('sends a stream body passed to requestREST', async function () {
      handler = () => ({ json: { ok: true } })
      const client = createClient()

      const { statusCode } = await client.requestREST('/api/v1/upload', {
        method: 'POST',
        body: Readable.from([Buffer.from('streamed '), Buffer.from('body')]),
      }, { dataType: 'json' })

      expect(statusCode).to.eql(200)
      expect(server.requests[0].body.toString()).to.eql('streamed body')
    })

    it('sends requests with the dispatcher option', async function () {
      // Bun has no dispatchers
      if (runtime.isBun) this.skip()
      let dispatched = 0
      class CountingAgent extends Agent {
        dispatch (options, handler) {
          dispatched++
          return super.dispatch(options, handler)
        }
      }
      const client = createClient({ dispatcher: new CountingAgent() })

      await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

      expect(dispatched).to.eql(1)
      expect(server.requests).to.have.length(1)
    })

    it('follows a redirect to another host without sending the Authorization header', async function () {
      const storage = await startServer(() => ({ body: 'zip data' }))
      handler = () => ({ status: 302, headers: { location: `${storage.baseURL}/signed/docs.zip` } })
      const client = createClient()

      try {
        const { statusCode, data } = await client.downloadDocuments('docGroupEid123')

        expect(statusCode).to.eql(200)
        expect(data.toString()).to.eql('zip data')
        expect(server.requests[0].headers.authorization).to.match(/^Basic /)
        expect(storage.requests[0].url).to.eql('/signed/docs.zip')
        expect(storage.requests[0].headers.authorization).to.be.undefined
      } finally {
        await storage.close()
      }
    })

    // https://github.com/anvilco/anvil/issues/4626
    describe('chunked responses', function () {
      const json = JSON.stringify({ data: { weldData: { eid: 'x'.repeat(2000) } } })
      const chunk = (string) => `${Buffer.byteLength(string).toString(16)}\r\n${string}\r\n`
      const head = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n'

      let rawServer
      let writes

      // A raw TCP server, so we control exactly how the response is split into packets
      beforeEach(async function () {
        rawServer = net.createServer((socket) => {
          socket.once('data', async () => {
            socket.setNoDelay(true)
            for (const write of writes.slice(0, -1)) {
              socket.write(write)
              await new Promise((resolve) => setTimeout(resolve, 20))
            }
            // Close in the same write as the last bytes
            socket.end(writes[writes.length - 1])
          })
        })
        await new Promise((resolve) => rawServer.listen(0, '127.0.0.1', resolve))
      })

      afterEach(function () {
        rawServer.close()
      })

      function createRawClient (options = {}) {
        return new Anvil({
          apiKey: 'test-api-key',
          baseURL: `http://127.0.0.1:${rawServer.address().port}`,
          requestLimit: 10,
          ...options,
        })
      }

      for (const [description, ending] of [
        ['in one packet', ['0\r\n\r\n']],
        ['split "0\\r\\n\\r" | "\\n"', ['0\r\n\r', '\n']],
        ['split "0\\r\\n" | "\\r\\n"', ['0\r\n', '\r\n']],
        ['followed by a trailer', ['0\r\nX-Done: yes\r\n\r\n']],
      ]) {
        it(`reads a complete response whose last chunk arrives ${description}`, async function () {
          writes = [
            head + 'Content-Type: application/octet-stream\r\n\r\n',
            chunk(json.slice(0, 1000)) + chunk(json.slice(1000)),
            ...ending,
          ]
          const client = createRawClient()

          const { statusCode, data } = await client.requestREST('/graphql', { method: 'POST' }, { dataType: 'stream' })
          // Like a busy app, don't read the body until after the connection has closed
          await new Promise((resolve) => setTimeout(resolve, 100))
          const chunks = []
          for await (const chunk of data) chunks.push(chunk)
          const text = Buffer.concat(chunks).toString()

          expect(statusCode).to.eql(200)
          expect(text).to.eql(json)
        })
      }

      it('fails when the connection closes before the response is complete', async function () {
        writes = [head + 'Content-Type: application/pdf\r\n\r\n', chunk('%PDF-1.7 the first part')]
        const client = createRawClient()

        await expect(client.fillPDF('castEid123', { data: {} })).to.be.rejectedWith(FETCH_ERRORS.terminated)
      })

      it('still rejects with TypeError: terminated for binary data with throwOnError on', async function () {
        writes = [head + 'Content-Type: application/pdf\r\n\r\n', chunk('%PDF-1.7 the first part')]
        const client = createRawClient({ throwOnError: true })

        const error = await client.fillPDF('castEid123', { data: {} }).then(() => null, (err) => err)

        expect(error).to.be.an.instanceof(TypeError)
        expect(error.message).to.match(FETCH_ERRORS.terminated)
      })

      it('rejects with an AnvilRequestError when a JSON response is cut short with throwOnError on', async function () {
        writes = [head + 'Content-Type: application/json\r\n\r\n', chunk(json.slice(0, 1000))]
        const client = createRawClient({ throwOnError: true })

        const error = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })
          .then(() => null, (err) => err)

        expect(error).to.be.an.instanceof(AnvilRequestError)
        expect(error.errors[0].message).to.match(FETCH_ERRORS.terminated)
        expect(error.message).to.eql(`200: TypeError: ${error.errors[0].message}`)
      })

      it('returns an error when the connection closes before a JSON response is complete', async function () {
        writes = [head + 'Content-Type: application/json\r\n\r\n', chunk(json.slice(0, 1000))]
        const client = createRawClient()

        const { statusCode, errors } = await client.requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' })

        expect(statusCode).to.eql(200)
        expect(errors).to.have.length(1)
        expect(errors[0].message).to.match(FETCH_ERRORS.terminated)
      })
    })
  })

  // Bun, Deno and Cloudflare Workers send requests with their own fetch and FormData, and the
  // client times them out itself. These try their way under whichever runtime runs the tests.
  for (const as of ['Bun', 'Deno', 'Workers']) {
    describe(`as on ${as}`, function () {
      const query = { query: '{ currentUser { eid } }' }
      let original

      beforeEach(function () {
        original = { ...runtime }
        runtime.isBun = as === 'Bun'
        runtime.isDeno = as === 'Deno'
        runtime.isWorkers = as === 'Workers'
      })

      afterEach(function () {
        Object.assign(runtime, original)
      })

      it('sends the contents of a file from a path, a file stream, part of one, and a stream with no path', async function () {
        const client = createClient()
        const filePath = path.join(assetsDir, 'dummy.pdf')
        const contents = fs.readFileSync(filePath)

        await client.createEtchPacket({
          variables: {
            files: [
              { id: 'a', file: Anvil.prepareGraphQLFile(filePath) },
              { id: 'b', file: fs.createReadStream(filePath) },
              { id: 'c', file: fs.createReadStream(filePath, { start: 10, end: 99 }) },
              { id: 'd', file: Anvil.prepareGraphQLFile(Readable.from(['%PDF-1.7 ', 'streamed']), { filename: 's.pdf', mimetype: 'application/pdf' }) },
            ],
          },
        })

        const [request] = server.requests
        const partBody = (name) => Buffer.from(getPartBody(getPart(request, name)), 'latin1')
        expect(request.headers['content-length']).to.eql(String(request.body.length))
        expect(getPart(request, '1')).to.include('filename="dummy.pdf"')
        expect(partBody('1')).to.eql(contents)
        expect(getPart(request, '2')).to.include('filename="dummy.pdf"')
        expect(partBody('2')).to.eql(contents)
        expect(partBody('3')).to.eql(contents.subarray(10, 100))
        expect(getPart(request, '4')).to.include('filename="s.pdf"')
        expect(getPart(request, '4')).to.include('Content-Type: application/pdf')
        expect(partBody('4').toString()).to.eql('%PDF-1.7 streamed')
      })

      it('names a file without a filename "blob"', async function () {
        const client = createClient()
        const file = Anvil.prepareGraphQLFile(Buffer.from('data'), { ignoreFilenameValidation: true })

        await client.createEtchPacket({ variables: { files: [{ id: 'file1', file }] } })

        expect(getPart(server.requests[0], '1')).to.include('filename="blob"')
      })

      it('rejects, and does not retry, when the response headers take longer than the timeout', async function () {
        handler = () => ({ json: { data: { ok: true } }, delayMS: 500 })
        const client = createClient({ timeout: 100, maxRetries: 5 })

        const error = await client.requestGraphQL(query, { dataType: 'json' }).then(() => null, (err) => err)

        expect(error).to.be.an.instanceof(TypeError)
        expect(error.message).to.eql('fetch failed')
        expect(error.cause.code).to.eql('UND_ERR_HEADERS_TIMEOUT')
        expect(server.requests).to.have.length(1)
      })

      it('rejects when a chunk of the body takes longer than the timeout', async function () {
        // Sends the headers and the start of the body, then nothing
        const stalling = http.createServer((req, res) => {
          res.writeHead(200, { 'content-type': 'application/pdf', ...RATE_LIMIT_HEADERS })
          res.write('%PDF-1.7')
        })
        await new Promise((resolve) => stalling.listen(0, '127.0.0.1', resolve))
        const client = createClient({ baseURL: `http://127.0.0.1:${stalling.address().port}`, timeout: 100 })

        try {
          const error = await client.fillPDF('castEid123', { data: {} }).then(() => null, (err) => err)

          expect(error).to.be.an.instanceof(TypeError)
          expect(error.message).to.eql('terminated')
          expect(error.cause.code).to.eql('UND_ERR_BODY_TIMEOUT')
        } finally {
          stalling.closeAllConnections()
          stalling.close()
        }
      })

      it('does not count the time a body waits to be read', async function () {
        handler = () => ({ body: '%PDF-1.7 the whole thing' })
        const client = createClient({ timeout: 100 })

        const { data } = await client.fillPDF('castEid123', { data: {} }, { dataType: 'stream' })
        await new Promise((resolve) => setTimeout(resolve, 300))
        const chunks = []
        for await (const chunk of data) chunks.push(chunk)

        expect(Buffer.concat(chunks).toString()).to.eql('%PDF-1.7 the whole thing')
      })

      it('can be overridden for one request', async function () {
        handler = () => ({ json: { data: { ok: true } }, delayMS: 300 })
        const client = createClient({ timeout: 100 })

        const { statusCode } = await client.requestGraphQL(query, { dataType: 'json', timeout: 0 })

        expect(statusCode).to.eql(200)
      })

      it('times out requests with a dispatcher of your own too', async function () {
        sinon.stub(console, 'warn')
        handler = () => ({ json: { data: { ok: true } }, delayMS: 500 })
        const client = createClient({ timeout: 100, dispatcher: new Agent() })

        const error = await client.requestGraphQL(query, { dataType: 'json' }).then(() => null, (err) => err)

        expect(error.cause.code).to.eql('UND_ERR_HEADERS_TIMEOUT')
      })

      it('resolves with the response, URL and all', async function () {
        handler = () => ({ body: 'zip data' })
        const client = createClient()

        const { response, data } = await client.downloadDocuments('docGroupEid123')

        expect(data.toString()).to.eql('zip data')
        expect(response.status).to.eql(200)
        expect(response.url).to.eql(`${server.baseURL}/api/document-group/docGroupEid123.zip`)
        expect(response.headers.get('x-ratelimit-limit')).to.eql('10')
      })

      if (as === 'Bun') {
        it('warns that the dispatcher option has no effect', function () {
          sinon.stub(console, 'warn')

          createClient({ dispatcher: new Agent() })

          expect(console.warn).to.have.been.calledWith(sinon.match({ message: sinon.match(/^Bun does not support undici dispatchers/) }))
        })
      }

      if (as === 'Workers') {
        it('warns that the dispatcher option has no effect', function () {
          sinon.stub(console, 'warn')

          createClient({ dispatcher: new Agent() })

          expect(console.warn).to.have.been.calledWith(sinon.match({ message: sinon.match(/^The `dispatcher` option has no effect on Cloudflare Workers/) }))
        })

        it('returns a redirected upload as an error response, rather than following it', async function () {
          handler = () => ({ status: 307, headers: { location: '/graphql-elsewhere' } })
          const client = createClient()

          const { statusCode, errors } = await client.createEtchPacket({
            variables: { files: [{ id: 'file1', file: Anvil.prepareGraphQLFile(Buffer.from('data'), { filename: 'a.pdf' }) }] },
          })

          expect(statusCode).to.eql(307)
          expect(errors).to.eql([{ name: 'Temporary Redirect', message: 'Temporary Redirect' }])
          expect(server.requests).to.have.length(1)
        })

        it('retries when the Workers fetch lost the connection before a response', async function () {
          sinon.stub(globalThis, 'fetch')
            .onFirstCall().rejects(new Error('Network connection lost.'))
            .callThrough()
          const client = createClient({ maxRetries: 1 })

          const { statusCode } = await client.requestGraphQL(query, { dataType: 'json' })

          expect(statusCode).to.eql(200)
          expect(globalThis.fetch).to.have.been.calledTwice
        })
      }

      if (as === 'Deno') {
        it('retries when Deno\'s fetch could not connect', async function () {
          const cause = new Error('error sending request for url (http://127.0.0.1/graphql): client error (Connect): tcp connect error: Connection refused (os error 111)')
          sinon.stub(globalThis, 'fetch')
            .onFirstCall().rejects(new TypeError('fetch failed', { cause }))
            .callThrough()
          const client = createClient({ maxRetries: 1 })

          const { statusCode } = await client.requestGraphQL(query, { dataType: 'json' })

          expect(statusCode).to.eql(200)
          expect(globalThis.fetch).to.have.been.calledTwice
        })

        it('retries when Deno\'s fetch had the connection closed before the response', async function () {
          const cause = new Error('error sending request from 127.0.0.1:1 for http://127.0.0.1/graphql (127.0.0.1:2): client error (SendRequest): connection closed before message completed')
          sinon.stub(globalThis, 'fetch')
            .onFirstCall().rejects(new TypeError('fetch failed', { cause }))
            .callThrough()
          const client = createClient({ maxRetries: 1 })

          const { statusCode } = await client.requestGraphQL(query, { dataType: 'json' })

          expect(statusCode).to.eql(200)
          expect(globalThis.fetch).to.have.been.calledTwice
        })
      }
    })
  }
})
