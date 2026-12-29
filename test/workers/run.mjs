// Runs the packed client in Cloudflare Workers, locally with wrangler dev, against a server
// here. The Workers runtime differs from Node in ways the unit tests can't reach: requests
// that share a client can't settle each other's promises once one of them has ended.
//
//   yarn test:workers
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const PDF = Buffer.alloc(256 * 1024, 'x')
const RATE_LIMIT = { 'x-ratelimit-limit': '100', 'x-ratelimit-interval-ms': '1000' }
const dropped = new Set()

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('latin1')
    const { pathname, searchParams } = new URL(req.url, 'http://localhost')
    const json = (status, value, headers = RATE_LIMIT) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value))

    switch (pathname) {
      case '/graphql': {
        const files = [...body.matchAll(/filename="([^"]*)"\r\nContent-Type: [^\r]*\r\n\r\n([^\r]*)/g)]
        return json(200, { data: { echo: files.map(([, name, contents]) => `${name}: ${contents}`) } })
      }
      case '/redirect/graphql':
        return res.writeHead(307, { location: '/graphql', ...RATE_LIMIT }).end()
      case '/api/v1/fill/castEid.pdf':
        return res.writeHead(200, { 'content-type': 'application/pdf', ...RATE_LIMIT }).end(PDF)
      case '/slow':
        return setTimeout(() => json(200, {}), 1500)
      case '/stall':
        res.writeHead(200, { 'content-type': 'application/pdf', ...RATE_LIMIT })
        return res.write('%PDF')
      case '/truncated':
        res.writeHead(200, { 'content-type': 'application/pdf', ...RATE_LIMIT })
        res.write('%PDF')
        return setTimeout(() => req.socket.destroy(), 50)
      case '/drop-first': {
        const id = searchParams.get('id')
        if (!dropped.has(id)) {
          dropped.add(id)
          return req.socket.destroy()
        }
        return json(200, { ok: true })
      }
      case '/limited':
        // One request per 400ms, so requests from overlapping Worker requests wait on each other
        return setTimeout(() => json(200, {}, { 'x-ratelimit-limit': '1', 'x-ratelimit-interval-ms': '400' }), 100)
      default:
        return res.writeHead(404).end()
    }
  })
})

const listen = (s) => new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s.address().port)))
const target = `http://127.0.0.1:${await listen(server)}`
const probe = net.createServer()
const freePort = await listen(probe)
await new Promise((resolve) => probe.close(resolve))

const wrangler = spawn(
  process.execPath,
  [path.join(dir, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--port', String(freePort), '--ip', '127.0.0.1'],
  { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
)
let log = ''
wrangler.stdout.on('data', (chunk) => { log += chunk })
wrangler.stderr.on('data', (chunk) => { log += chunk })

const worker = `http://127.0.0.1:${freePort}`
// What the Worker responded with. When the Workers runtime cancels a request, it's text.
async function step (name) {
  const text = await fetch(`${worker}/?step=${name}&target=${encodeURIComponent(target)}`).then((r) => r.text())
  try {
    return JSON.parse(text)
  } catch (err) {
    return { text }
  }
}

let failed = 0
async function check (name, expect) {
  try {
    expect(await step(name))
    console.log(`  ✓ ${name}`)
  } catch (err) {
    failed++
    console.log(`  ✗ ${name}\n    ${err.message.split('\n').join('\n    ')}`)
  }
}

try {
  const deadline = Date.now() + 60_000
  while (!/Ready on/.test(log)) {
    if (Date.now() > deadline || wrangler.exitCode !== null) throw new Error(`wrangler dev didn't start:\n${log}`)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }

  console.log('Cloudflare Workers')
  await check('json', (r) => assert.deepEqual(r, { value: 200 }))
  await check('uploadBuffer', (r) => assert.deepEqual(r, { value: ['buffer.pdf: from a buffer'] }))
  await check('uploadFile', (r) => assert.deepEqual(r, { value: ['file.pdf: from a file'] }))
  await check('uploadStream', (r) => assert.deepEqual(r, { value: ['stream.pdf: from a stream'] }))
  await check('uploadRedirected', (r) => assert.deepEqual(r, { value: 307 }))
  await check('fillBuffer', (r) => assert.deepEqual(r, { value: PDF.length }))
  await check('fillStream', (r) => assert.deepEqual(r, { value: PDF.length }))
  await check('headersTimeout', (r) => assert.deepEqual(r.error, { name: 'TypeError', message: 'fetch failed', code: 'UND_ERR_HEADERS_TIMEOUT' }))
  await check('bodyTimeout', (r) => assert.deepEqual(r.error, { name: 'TypeError', message: 'terminated', code: 'UND_ERR_BODY_TIMEOUT' }))
  await check('truncated', (r) => assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`))
  await check('retryDropped', (r) => assert.deepEqual(r, { value: { ok: true } }))

  // Overlapping requests on one client, where the first to finish used to leave the rest
  // waiting on a promise that could never settle
  console.log('  …5 overlapping requests sharing one client')
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => step('sharedLimiter')))
  try {
    assert.deepEqual(results, Array(5).fill({ value: 200 }))
    console.log('  ✓ sharedLimiter')
  } catch (err) {
    failed++
    console.log(`  ✗ sharedLimiter\n    ${JSON.stringify(results)}`)
  }
} finally {
  wrangler.kill()
  server.closeAllConnections()
  server.close()
}

if (failed) {
  console.log(`\n${failed} failed`)
  process.exit(1)
}
