// Each step uses the client in some way and responds with what happened, for run.mjs to check
import { Readable } from 'node:stream'

import Anvil from '@anvilco/anvil'

// One client for the whole Worker, as an app would make it, used by requests that overlap
let shared

export default {
  async fetch (request) {
    const url = new URL(request.url)
    const target = url.searchParams.get('target')
    const client = (options = {}) => new Anvil({ apiKey: 'test', baseURL: target, maxRetries: 0, shareRateLimiter: false, ...options })
    const echo = (result) => result.data?.data?.echo ?? result.errors
    const upload = (file) => client().requestGraphQL({ query: 'mutation { upload }', variables: { files: [{ file }] } }).then(echo)

    const steps = {
      json: () => client().requestGraphQL({ query: '{ currentUser { eid } }' }, { dataType: 'json' }).then((r) => r.statusCode),
      uploadBuffer: () => upload(Anvil.prepareGraphQLFile(Buffer.from('from a buffer'), { filename: 'buffer.pdf' })),
      uploadFile: () => upload(Anvil.prepareGraphQLFile(new File(['from a file'], 'file.pdf'))),
      uploadStream: () => upload(Anvil.prepareGraphQLFile(Readable.from(['from ', 'a stream']), { filename: 'stream.pdf' })),
      uploadRedirected: () => client({ baseURL: `${target}/redirect` })
        .requestGraphQL({ query: 'mutation { upload }', variables: { files: [{ file: Anvil.prepareGraphQLFile(Buffer.from('x'), { filename: 'x.pdf' }) }] } })
        .then((r) => r.statusCode),
      fillBuffer: () => client().fillPDF('castEid', { data: {} }).then((r) => r.data.length),
      fillStream: async () => {
        const { data } = await client().fillPDF('castEid', { data: {} }, { dataType: 'stream' })
        let length = 0
        for await (const chunk of data) length += chunk.length
        return length
      },
      headersTimeout: () => client({ timeout: 300 }).requestREST('/slow', { method: 'GET' }, { dataType: 'json' }),
      bodyTimeout: () => client({ timeout: 300 }).requestREST('/stall', { method: 'GET' }, { dataType: 'buffer' }),
      truncated: () => client().requestREST('/truncated', { method: 'GET' }, { dataType: 'buffer' }),
      retryDropped: () => client({ maxRetries: 1 }).requestREST(`/drop-first?id=${Math.random()}`, { method: 'GET' }, { dataType: 'json' }).then((r) => r.data),
      sharedLimiter: () => {
        shared ??= new Anvil({ apiKey: 'test', baseURL: target, maxRetries: 0 })
        return shared.requestREST('/limited', { method: 'GET' }, { dataType: 'json' }).then((r) => r.statusCode)
      },
    }

    try {
      return Response.json({ value: await steps[url.searchParams.get('step')]() })
    } catch (err) {
      return Response.json({ error: { name: err.name, message: err.message, code: err.cause?.code } })
    }
  },
}
