import { File } from 'buffer'
import fs from 'fs'
import { basename } from 'path'
import { Readable as NodeReadable, Stream } from 'stream'

import { Agent, fetch as undiciFetch, FormData as UndiciFormData } from 'undici'

import UploadWithOptions from './UploadWithOptions'
import { version, description } from '../package.json'
import { AnvilRequestError, looksLikeJsonError, normalizeNodeError, normalizeJsonErrors } from './errors'
import { queries, mutations } from './graphql'
import { runtime } from './runtime'
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_REQUEST_LIMIT,
  DEFAULT_REQUEST_LIMIT_MS,
  RETRY_AFTER_HEADER,
  RETRY_STATUSES,
  RateLimiter,
  backoffMs,
  retryDelayMs,
  sharedLimiter,
} from './rate-limiter'
import {
  isFile,
  graphQLUploadSchemaIsValid,
} from './validation'

class Warning extends Error {}

let extractFiles

// The shapes shared by Anvil's SDKs, and the API's own types, come from @anvilco/types:
// https://www.npmjs.com/package/@anvilco/types

/**
 * An undici dispatcher, e.g. an Agent or a ProxyAgent. Named here, rather than inline, so that
 * the generated types import it from 'undici', where the ESM types can resolve it, rather than
 * from 'undici/types/dispatcher', where they can't.
 * @typedef {import('undici').Dispatcher} Dispatcher
 */

/**
 * @typedef {import('@anvilco/types').AnvilOptions & {
 *   baseUrl?: string,
 *   dispatcher?: Dispatcher,
 *   throwOnError?: boolean,
 *   timeout?: number | null,
 *   maxRetries?: number,
 *   shareRateLimiter?: boolean,
 *   rateLimiter?: RateLimiter,
 * }} AnvilOptions
 *   `baseUrl` is another spelling of `baseURL`. `dispatcher` is an undici dispatcher to send
 *   requests with, e.g. a ProxyAgent; it defaults to an Agent of the client's own.
 *   `throwOnError` makes methods reject with an AnvilRequestError when the API responds with
 *   an error, rather than resolve with `errors`. Off by default.
 *   `timeout` is how long, in milliseconds, to wait for the response headers and then for each
 *   chunk of the body before giving up (5 minutes). `null` or `0` waits forever. It has no
 *   effect with a `dispatcher` of your own: set the timeouts on that.
 *   `maxRetries` is how many times a request that failed with a 500, 502, 503 or 504, or
 *   couldn't connect, is sent again (5). `0` never retries. Rate limited requests are always
 *   retried.
 *   `shareRateLimiter` (on) makes every client in the process with the same `baseURL` and
 *   credentials share one rate limiter, as the API's limit is per account. `rateLimiter` is
 *   one to use instead.
 */

/**
 * The client's options: those given, over the defaults
 * @typedef {AnvilOptions & typeof defaultOptions & { requestLimit: number, requestLimitMS: number, maxRetries: number, shareRateLimiter: boolean }} ResolvedAnvilOptions
 */

/** @typedef {import('@anvilco/types').GraphQLResponse<GraphQLResponseData>} GraphQLResponse */

/**
 * The body of a GraphQL response: the query's result under `data`
 * @typedef {{ data: {[key: string]: any} }} GraphQLResponseData
 */

/**
 * @typedef {import('@anvilco/types').RESTResponse<any> & {
 *   response?: import('undici').Response,
 * }} RESTResponse
 *   `data` is a Buffer, ArrayBuffer, Node stream or parsed JSON, depending on the request's
 *   `dataType`. `response` is the fetch Response.
 */

/** @typedef {import('@anvilco/types').RuntimeError} NodeError */
/** @typedef {import('@anvilco/types').ResponseError} ResponseError */
/** @typedef {import('@anvilco/types').ResponseErrorField} ResponseErrorField */

// The OpenAPI spec marks `outputFormat` as required on these, but the API defaults it to
// 'pdf', and nobody passes it. So it's optional here.
/** @template T @typedef {Omit<T, 'outputFormat'> & { outputFormat?: 'pdf' | 'url' }} WithOptionalOutputFormat */
/** @typedef {WithOptionalOutputFormat<import('@anvilco/types').FillPdfPayload>} FillPdfPayload */
/** @typedef {WithOptionalOutputFormat<import('@anvilco/types').components['schemas']['GenerateMarkdownPdfRequest']> | WithOptionalOutputFormat<import('@anvilco/types').components['schemas']['GenerateHtmlPdfRequest']>} GeneratePdfPayload */

/**
 * Options for a request
 * @typedef {Object} ClientOptions
 * @property {'json' | 'buffer' | 'arrayBuffer' | 'stream'} [dataType] What `data` to resolve with
 * @property {boolean} [debug] Log problems parsing responses, and retries
 * @property {boolean} [throwOnError] Reject with an AnvilRequestError when the API responds
 *   with an error, rather than resolve with `errors`. Overrides the client's `throwOnError`.
 * @property {number | null} [timeout] Overrides the client's `timeout` for this request
 */

/**
 * A file to upload: a path, a Buffer, a stream, a Blob or File, the result of
 * prepareGraphQLFile, or one of the API's other forms of the Upload scalar
 * @typedef {string | Buffer | Stream | Blob | File | UploadWithOptions | import('@anvilco/types').GraphQL.Scalars['Upload']} FileInput
 */

/**
 * A file in an Etch packet: the API's EtchFile, with `file` accepting what prepareGraphQLFile does
 * @typedef {Omit<import('@anvilco/types').GraphQL.Type<'EtchFile'>, 'file'> & { file?: FileInput | null }} EtchFile
 */

/** @typedef {import('@anvilco/types').EtchSigner} EtchSigner A signer in createEtchPacket's `signers` */
/** @typedef {import('@anvilco/types').EtchSignaturePageOptions} EtchSignaturePageOptions */
/** @typedef {import('@anvilco/types').EtchFinishPageOptions} EtchFinishPageOptions */

/**
 * @typedef {Omit<import('@anvilco/types').CreateEtchPacketArgs, 'files'> & {
 *   files?: Array<EtchFile> | null,
 * }} CreateEtchPacketVariables
 */

/** @typedef {{
  path: string
}} Readable */

// Ignoring the below since they are dynamically created depepending on what's
// inside the `src/graphql` directory.
const {
  mutations: {
    // @ts-ignore
    createEtchPacket: {
      generateMutation: generateCreateEtchPacketMutation,
    },
    // @ts-ignore
    forgeSubmit: {
      generateMutation: generateForgeSubmitMutation,
    },
    // @ts-ignore
    generateEtchSignUrl: {
      generateMutation: generateEtchSignUrlMutation,
    },
    // @ts-ignore
    removeWeldData: {
      generateMutation: generateRemoveWeldDataMutation,
    },
  },
  queries: {
    // @ts-ignore
    currentUser: {
      generateQuery: generateCurrentUserQuery,
    },
    // @ts-ignore
    etchPacket: {
      generateQuery: generateEtchPacketQuery,
    },
  },
} = { queries, mutations }

const DATA_TYPE_STREAM = 'stream'
const DATA_TYPE_BUFFER = 'buffer'
const DATA_TYPE_ARRAY_BUFFER = 'arrayBuffer'
const DATA_TYPE_JSON = 'json'

const SUPPORTED_BINARY_DATA_TYPES = Object.freeze([
  DATA_TYPE_STREAM,
  DATA_TYPE_BUFFER,
  DATA_TYPE_ARRAY_BUFFER,
])

// Version number to use for latest versions (usually drafts)
const VERSION_LATEST = -1
// Version number to use for the latest published version.
// This is the default when a version is not provided.
const VERSION_LATEST_PUBLISHED = -2

const defaultOptions = {
  baseURL: 'https://app.useanvil.com',
  userAgent: `${description}/${version}`,
}

const FILENAME_IGNORE_MESSAGE = 'If you think you can ignore this, please pass `options.ignoreFilenameValidation` as `true`.'

// How long to wait for the response headers, and then for each chunk of the body
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

// Our own connection pools, one per timeout. Without one, undici uses a process-wide
// default that, on Node 20, Node's own older copy of undici takes over as soon as anything
// touches the global fetch, FormData or Headers. That copy doesn't notice when a chunked
// response is cut short, and would hand back truncated data as a success.
/** @type {Map<number, Agent>} */
const agents = new Map()

/**
 * @param {number | null | undefined} timeout
 * @returns {Agent}
 * @private
 */
function agentWithTimeout (timeout) {
  // 0 turns undici's timeouts off
  const ms = timeoutMs(timeout)
  let agent = agents.get(ms)
  if (!agent) {
    agent = new Agent({ headersTimeout: ms, bodyTimeout: ms })
    agents.set(ms, agent)
  }
  return agent
}

/**
 * Whether the client times requests out itself, rather than with undici's timeouts, which
 * don't work on Bun, Deno or Cloudflare Workers
 * @returns {boolean}
 * @private
 */
function timesOutItself () {
  return runtime.isBun || runtime.isDeno || runtime.isWorkers
}

/**
 * The fetch, and the FormData it can send, for a request. undici's, except on Bun, whose
 * undici is its own fetch anyway, and on Deno and Cloudflare Workers, where undici's fetch
 * can wait forever for a response. Deno still uses undici for a dispatcher of your own,
 * which only undici takes.
 * `streamsFiles` is whether FormData sends a StreamedFile's stream, which only undici's does.
 * @param {any} dispatcher A dispatcher the request was given, rather than one of our own
 * @returns {{ fetch: typeof undiciFetch, FormData: typeof UndiciFormData, streamsFiles: boolean }}
 * @private
 */
function transportFor (dispatcher) {
  if (runtime.isBun || runtime.isWorkers || (runtime.isDeno && !dispatcher)) {
    // @ts-ignore The runtime's fetch and FormData, which have their own types
    return { fetch: globalThis.fetch, FormData: globalThis.FormData, streamsFiles: false }
  }
  return { fetch: undiciFetch, FormData: UndiciFormData, streamsFiles: true }
}

/**
 * @param {number | null | undefined} timeout
 * @returns {number} The timeout in milliseconds, or 0 for none
 * @private
 */
function timeoutMs (timeout) {
  return timeout > 0 && Number.isFinite(timeout) ? Math.round(timeout) : 0
}

/**
 * The error undici gives a request that runs out of time
 * @param {'Headers' | 'Body'} what
 * @returns {Error & { code: string }}
 * @private
 */
function timeoutError (what) {
  const error = /** @type {Error & { code: string }} */ (new Error(`${what} Timeout Error`))
  error.name = `${what}TimeoutError`
  error.code = `UND_ERR_${what.toUpperCase()}_TIMEOUT`
  return error
}

// Statuses whose responses can't have a body, nor be made with one
const NULL_BODY_STATUSES = [101, 103, 204, 205, 304]

/**
 * fetch, giving up when the response headers, and then any chunk of the body, take longer
 * than `timeout`. What undici's headersTimeout and bodyTimeout do, for runtimes where they
 * don't, and rejecting the same way.
 * @param {typeof undiciFetch} fetchFn
 * @param {string} url
 * @param {Object} options
 * @param {number | null | undefined} timeout
 * @returns {Promise<import('undici').Response>}
 * @private
 */
async function fetchWithTimeout (fetchFn, url, options, timeout) {
  const ms = timeoutMs(timeout)
  if (!ms) {
    return fetchFn(url, options)
  }

  const controller = new AbortController()
  const { signal } = options
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason)
    } else {
      signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
    }
  }
  let timer
  const startTimer = (error) => {
    timer = setTimeout(() => controller.abort(error), ms)
  }

  const headersTimeout = timeoutError('Headers')
  startTimer(headersTimeout)
  let response
  try {
    response = await fetchFn(url, { ...options, signal: controller.signal })
  } catch (err) {
    if (controller.signal.reason === headersTimeout) {
      throw new TypeError('fetch failed', { cause: headersTimeout })
    }
    throw err
  } finally {
    clearTimeout(timer)
  }

  if (!response.body || NULL_BODY_STATUSES.includes(response.status)) {
    return response
  }

  // Only time the waits for the network, not for whatever is reading the body
  const bodyTimeout = timeoutError('Body')
  const reader = response.body.getReader()
  const body = new ReadableStream({
    async pull (bodyController) {
      startTimer(bodyTimeout)
      try {
        const { done, value } = await reader.read()
        if (done) {
          bodyController.close()
        } else {
          bodyController.enqueue(value)
        }
      } catch (err) {
        bodyController.error(controller.signal.reason === bodyTimeout ? new TypeError('terminated', { cause: bodyTimeout }) : err)
      } finally {
        clearTimeout(timer)
      }
    },
    cancel (reason) {
      return reader.cancel(reason)
    },
  })

  const timed = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
  // A Response made here has no URL of its own, e.g. the one a redirect went to
  for (const key of ['url', 'redirected', 'type']) {
    Object.defineProperty(timed, key, { value: response[key] })
  }
  // @ts-ignore The runtime's Response, which has its own type
  return timed
}

/**
 * Reads a response body as JSON. Rather than response.json(), which on Bun resolves with null
 * for an empty body, where Node and Deno reject.
 * @param {import('undici').Response} response
 * @returns {Promise<any>}
 * @private
 */
async function readJSON (response) {
  return JSON.parse(await response.text())
}

/**
 * Reads a Node stream into a Blob
 * @param {any} stream
 * @param {string} [type]
 * @returns {Promise<Blob>}
 * @private
 */
async function streamToBlob (stream, type) {
  const chunks = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return new Blob(chunks, { type: type || '' })
}

// What fetch rejects with when the request never got a response: nothing to connect to,
// a DNS failure, or the connection closed before the response. These are retried; a
// timeout or a response cut short is not, as the API may have processed the request.
const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
])

// Deno's own fetch gives no codes, only its HTTP client's messages: one for failing to
// connect (refused, DNS and the like), and one for the connection closing before the response
const DENO_CONNECTION_ERROR_RE = /client error \(Connect\)|connection closed before message completed/
// Cloudflare Workers' fetch says this for any connection that fails. From fetch itself, rather
// than from reading the body, it means there was no response.
const WORKERS_CONNECTION_ERROR = 'Network connection lost.'

/**
 * @param {any} err
 * @returns {boolean}
 * @private
 */
function isConnectionError (err) {
  const cause = err?.cause ?? err
  if (!cause) return false
  if (CONNECTION_ERROR_CODES.has(cause.code)) return true
  if (runtime.isDeno && DENO_CONNECTION_ERROR_RE.test(cause.message)) return true
  if (runtime.isWorkers && cause.message === WORKERS_CONNECTION_ERROR) return true
  // Node reports a failure to connect to any of a host's addresses as an AggregateError
  return Array.isArray(cause.errors) && cause.errors.some((e) => CONNECTION_ERROR_CODES.has(e?.code))
}

// Three dot-separated base64url segments. The signature can be empty.
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/

class Anvil {
  // {
  //   apiKey: <yourAPIKey>,
  //   accessToken: <yourAPIKey>, // OR oauth access token
  //   baseURL: 'https://app.useanvil.com'
  //   userAgent: 'Anvil API Client/2.0.0'
  // }
  /**
   * @param {AnvilOptions?} options
   */
  constructor (options) {
    if (!options) throw new Error('options are required')

    // baseUrl is accepted as another spelling of baseURL
    const { baseUrl, ...givenOptions } = options
    if (baseUrl && !givenOptions.baseURL) {
      givenOptions.baseURL = baseUrl
    }

    /** @type {ResolvedAnvilOptions} */
    this.options = {
      ...defaultOptions,
      requestLimit: DEFAULT_REQUEST_LIMIT,
      requestLimitMS: DEFAULT_REQUEST_LIMIT_MS,
      timeout: DEFAULT_TIMEOUT_MS,
      maxRetries: DEFAULT_MAX_RETRIES,
      shareRateLimiter: true,
      ...givenOptions,
    }

    // With neither, the API key in the environment, as python-anvil and dotnet-anvil do
    if (!(this.options.apiKey || this.options.accessToken) && process.env.ANVIL_API_KEY) {
      this.options.apiKey = process.env.ANVIL_API_KEY
    }
    const { apiKey, accessToken } = this.options
    if (!(apiKey || accessToken)) throw new Error('apiKey or accessToken required')

    this.options.maxRetries = Math.max(parseInt(String(this.options.maxRetries)) || 0, 0)

    if (accessToken) {
      // Anvil's OAuth access tokens are JWTs, which the API wants as-is. Anything
      // else is base64 encoded, which the API still accepts for backwards compatibility.
      this.authHeader = isJWT(accessToken)
        ? `Bearer ${accessToken}`
        : `Bearer ${Buffer.from(accessToken, 'ascii').toString('base64')}`
    } else {
      this.authHeader = `Basic ${Buffer.from(`${apiKey}:`, 'ascii').toString('base64')}`
    }

    // The API's limit is per account, so clients with the same base URL and credentials
    // share one limiter, and the limits its first response taught. The starting limits
    // only apply to the client that makes it.
    const { requestLimit, requestLimitMS } = this.options
    this.rateLimiter = this.options.rateLimiter || (
      this.options.shareRateLimiter
        ? sharedLimiter(this.options.baseURL, this.authHeader, requestLimit, requestLimitMS)
        : new RateLimiter({ limit: requestLimit, intervalMs: requestLimitMS })
    )

    /** @type {Dispatcher} */
    this.dispatcher = this.options.dispatcher || agentWithTimeout(this.options.timeout)
    if (this.options.dispatcher && runtime.isBun) {
      console.warn(new Warning('Bun does not support undici dispatchers, so the `dispatcher` option has no effect. For a proxy, set HTTPS_PROXY.'))
    } else if (this.options.dispatcher && runtime.isWorkers) {
      console.warn(new Warning('The `dispatcher` option has no effect on Cloudflare Workers, where requests are sent with the Workers fetch.'))
    }
  }

  /** Requests allowed per `limitIntervalMs`, from the API once it has answered */
  get limitTokens () {
    return this.rateLimiter.limit
  }

  get limitIntervalMs () {
    return this.rateLimiter.intervalMs
  }

  /** Whether the limits have been read from an API response yet */
  get hasSetLimiterFromResponse () {
    return this.rateLimiter.hasSetFromResponse
  }

  /**
   * @param {Object} options
   * @param {number} options.tokens
   * @param {number} options.intervalMs
   * @private
   */
  _setRateLimiter ({ tokens, intervalMs }) {
    this.rateLimiter.setLimits(tokens, intervalMs)
  }

  /**
   * Perform some handy/necessary things for a GraphQL file upload to make it work
   * with this client and with our backend
   *
   * @param  {string|Buffer|Readable|File|Blob} pathOrStreamLikeThing - Either a string path to a file,
   *   a Buffer, or a Stream-like thing that is compatible with form-data as an append.
   * @param  {Object} [formDataAppendOptions] - User can specify options to be passed to the form-data.append
   *   call. This should be done if a stream-like thing is not one of the common types that
   *   form-data can figure out on its own.
   *
   * @return {UploadWithOptions} - A class that wraps the stream-like-thing and any options
   *   up together nicely in a way that we can also tell that it was us who did it.
   */
  static prepareGraphQLFile (pathOrStreamLikeThing, { ignoreFilenameValidation, ...formDataAppendOptions } = {}) {
    if (typeof pathOrStreamLikeThing === 'string') {
      // @ts-ignore
      // no-op for this logic path. It's a path and we will load it later and it will at least
      // have the file's name as a filename to possibly use.
    } else if (
      !formDataAppendOptions ||
      (
        formDataAppendOptions && !(
          // Require the filename or the ignoreFilenameValidation option. This is an escape hatch
          // for things we didn't anticipate to cause problems
          formDataAppendOptions.filename || ignoreFilenameValidation
        )
      )
    ) {
      // OK, there's a chance here that a `filename` needs to be provided via formDataAppendOptions
      if (
        // Buffer has no way to get the filename
        pathOrStreamLikeThing instanceof Buffer ||
        !(
          // Some stream things have a string path in them (can also be a buffer, but we want/need string)
          // @ts-ignore
          (pathOrStreamLikeThing.path && typeof pathOrStreamLikeThing.path === 'string') ||
          // A File might look like this
          // @ts-ignore
          (pathOrStreamLikeThing.name && typeof pathOrStreamLikeThing.name === 'string')
        )
      ) {
        let message = 'For this type of input, `options.filename` must be provided to prepareGraphQLFile.' + ' ' + FILENAME_IGNORE_MESSAGE
        try {
          if (pathOrStreamLikeThing && pathOrStreamLikeThing.constructor && pathOrStreamLikeThing.constructor.name) {
            message = `When passing a ${pathOrStreamLikeThing.constructor.name} to prepareGraphQLFile, \`options.filename\` must be provided. ${FILENAME_IGNORE_MESSAGE}`
          }
        } catch (err) {
          console.error(err)
        }

        throw new Error(message)
      }
    }

    return new UploadWithOptions(pathOrStreamLikeThing, formDataAppendOptions)
  }

  /**
   * The same as prepareGraphQLFile. See "Method names" in the README.
   * @param {Parameters<typeof Anvil.prepareGraphQLFile>} args
   * @returns {ReturnType<typeof Anvil.prepareGraphQLFile>}
   */
  static prepareGraphqlFile (...args) {
    return Anvil.prepareGraphQLFile(...args)
  }

  /**
   * The same as prepareGraphQLFile. See "Method names" in the README.
   * @param {Parameters<typeof Anvil.prepareGraphQLFile>} args
   * @returns {ReturnType<typeof Anvil.prepareGraphQLFile>}
   */
  static prepareGraphQlFile (...args) {
    return Anvil.prepareGraphQLFile(...args)
  }

  /**
   * Runs the createEtchPacket mutation.
   * @param {Object} data
   * @param {CreateEtchPacketVariables} data.variables
   * @param {string} [data.responseQuery]
   * @param {string} [data.mutation] Your own mutation. Its variables may differ from the
   *   API's createEtchPacket arguments, so cast them if TypeScript objects.
   * @returns {Promise<GraphQLResponse>}
   */
  createEtchPacket ({ variables, responseQuery, mutation }) {
    return this.requestGraphQL(
      {
        query: mutation || generateCreateEtchPacketMutation(responseQuery),
        variables,
      },
      { dataType: DATA_TYPE_JSON },
    )
  }

  /**
   * @param {string} documentGroupEid
   * @param {ClientOptions} [clientOptions]
   * @returns {Promise<RESTResponse>}
   */
  downloadDocuments (documentGroupEid, clientOptions = {}) {
    const { dataType = DATA_TYPE_BUFFER } = clientOptions
    if (dataType && !SUPPORTED_BINARY_DATA_TYPES.includes(dataType)) {
      throw new Error(`dataType must be one of: ${SUPPORTED_BINARY_DATA_TYPES.join('|')}`)
    }
    return this.requestREST(
      `/api/document-group/${documentGroupEid}.zip`,
      { method: 'GET' },
      {
        ...clientOptions,
        dataType,
      },
    )
  }

  /**
   * @param {string} pdfTemplateID
   * @param {FillPdfPayload} payload
   * @param {ClientOptions & { versionNumber?: import('@anvilco/types').FillPdfVersionNumber }} [clientOptions]
   * @returns {Promise<RESTResponse>}
   */
  fillPDF (pdfTemplateID, payload, clientOptions = {}) {
    const { dataType = DATA_TYPE_BUFFER } = clientOptions
    if (dataType && !SUPPORTED_BINARY_DATA_TYPES.includes(dataType)) {
      throw new Error(`dataType must be one of: ${SUPPORTED_BINARY_DATA_TYPES.join('|')}`)
    }

    const versionNumber = clientOptions.versionNumber
    const url = versionNumber
      ? `/api/v1/fill/${pdfTemplateID}.pdf?versionNumber=${versionNumber}`
      : `/api/v1/fill/${pdfTemplateID}.pdf`

    return this.requestREST(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: {
          'Content-Type': 'application/json',
        },
      },
      {
        ...clientOptions,
        dataType,
      },
    )
  }

  /**
   * @param {Object} data
   * @param {import('@anvilco/types').GraphQL.MutationArgs<'forgeSubmit'>} data.variables
   * @param {string} [data.responseQuery]
   * @param {string} [data.mutation] Your own mutation; cast `variables` if they differ
   * @returns {Promise<GraphQLResponse>}
   */
  forgeSubmit ({ variables, responseQuery, mutation }) {
    return this.requestGraphQL(
      {
        query: mutation || generateForgeSubmitMutation(responseQuery),
        variables,
      },
      { dataType: DATA_TYPE_JSON },
    )
  }

  /**
   * @param {GeneratePdfPayload} payload
   * @param {ClientOptions} [clientOptions]
   * @returns {Promise<RESTResponse>}
   */
  generatePDF (payload, clientOptions = {}) {
    const { dataType = DATA_TYPE_BUFFER } = clientOptions
    if (dataType && !SUPPORTED_BINARY_DATA_TYPES.includes(dataType)) {
      throw new Error(`dataType must be one of: ${SUPPORTED_BINARY_DATA_TYPES.join('|')}`)
    }

    return this.requestREST(
      '/api/v1/generate-pdf',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: {
          'Content-Type': 'application/json',
        },
      },
      {
        ...clientOptions,
        dataType,
      },
    )
  }

  /**
   * The user the API key or access token belongs to, with their organizations
   * @param {Object} [data]
   * @param {string} [data.responseQuery]
   * @returns {Promise<GraphQLResponse>}
   */
  getCurrentUser ({ responseQuery } = {}) {
    return this.requestGraphQL(
      {
        query: generateCurrentUserQuery(responseQuery),
      },
      { dataType: DATA_TYPE_JSON },
    )
  }

  /**
   * @param {Object} data
   * @param {import('@anvilco/types').GraphQL.QueryArgs<'etchPacket'>} data.variables
   * @param {string} [data.responseQuery]
   * @returns {Promise<GraphQLResponse>}
   */
  getEtchPacket ({ variables, responseQuery }) {
    return this.requestGraphQL(
      {
        query: generateEtchPacketQuery(responseQuery),
        variables,
      },
      { dataType: DATA_TYPE_JSON },
    )
  }

  /**
   * @param {Object} data
   * @param {import('@anvilco/types').GraphQL.MutationArgs<'generateEtchSignURL'>} data.variables
   * @returns {Promise<{url?: string, errors?: Array<ResponseError | NodeError>, statusCode: number}>}
   */
  async generateEtchSignUrl ({ variables }) {
    const { statusCode, data, errors } = await this.requestGraphQL(
      {
        query: generateEtchSignUrlMutation(),
        variables,
      },
      { dataType: DATA_TYPE_JSON },
    )

    return {
      statusCode,
      url: data && data.data && data.data.generateEtchSignURL,
      errors,
    }
  }

  /**
   * @param {Object} data
   * @param {import('@anvilco/types').GraphQL.MutationArgs<'removeWeldData'>} data.variables
   * @param {string} [data.mutation] Your own mutation; cast `variables` if they differ
   * @returns {Promise<GraphQLResponse>}
   */
  removeWeldData ({ variables, mutation }) {
    return this.requestGraphQL(
      {
        query: mutation || generateRemoveWeldDataMutation(),
        variables,
      },
      { dataType: DATA_TYPE_JSON },
    )
  }

  /**
   * @param {Object} data
   * @param {string} data.query
   * @param {Record<string, any>} [data.variables] Files to upload can be anywhere in here
   * @param {ClientOptions} [clientOptions]
   * @returns {Promise<GraphQLResponse>}
   */
  async requestGraphQL ({ query, variables = {} }, clientOptions) {
    // Some helpful resources on how this came to be:
    // https://github.com/jaydenseric/graphql-upload/issues/125#issuecomment-440853538
    // https://zach.codes/building-a-file-upload-hook/
    // https://github.com/jaydenseric/graphql-react/blob/1b1234de5de46b7a0029903a1446dcc061f37d09/src/universal/graphqlFetchOptions.mjs
    // https://www.npmjs.com/package/extract-files

    const options = {
      method: 'POST',
      headers: {},
    }

    const originalOperation = { query, variables }

    extractFiles ??= (await import('extract-files/extractFiles.mjs')).default

    const {
      clone: augmentedOperation,
      files: filesMap,
    } = extractFiles(originalOperation, isFile)

    const operationJSON = JSON.stringify(augmentedOperation)

    // Checks for both File uploads and Base64 uploads
    if (!graphQLUploadSchemaIsValid(originalOperation)) {
      throw new Error('Invalid File schema detected')
    }

    if (filesMap.size) {
      const abortController = new AbortController()
      // If a file stream errors, cancel the API call
      const abortRequest = (err) => {
        console.warn(err)
        abortController.abort()
      }
      const abortOnError = (stream) => stream.on('error', abortRequest)
      const { FormData, streamsFiles } = transportFor(this.options.dispatcher)
      const form = new FormData()

      form.append('operations', operationJSON)

      const map = {}
      let i = 0
      filesMap.forEach(paths => {
        map[++i] = paths
      })
      form.append('map', JSON.stringify(map))

      i = 0
      for (let file of filesMap.keys()) {
        // Ensure that the file has been run through the prepareGraphQLFile process
        // and checks
        if (file instanceof UploadWithOptions === false) {
          file = Anvil.prepareGraphQLFile(file)
        }
        let { filename, mimetype, ignoreFilenameValidation } = file.options || {}
        file = file.file

        if (!file) {
          throw new Error('No file provided. Options were: ' + JSON.stringify(options))
        }

        // If this is a stream-like thing, cancel the API call if something goes wrong with it
        if (typeof file.on === 'function') {
          abortOnError(file)
        }

        if (!streamsFiles && (typeof file === 'string' || file instanceof Stream)) {
          // This FormData can't send a StreamedFile, so give it a Blob. One of a file is
          // read when the request is sent, and again if it is retried. Any other stream
          // is read into memory now.
          /** @type {any} */
          const input = file
          const filePath = typeof input === 'string' ? input : typeof input.path === 'string' ? input.path : undefined
          if (filePath) {
            filename ??= basename(filePath)
            const blob = await fs.openAsBlob(filePath, { type: mimetype })
            if (typeof input === 'string') {
              file = blob
            } else {
              // The Blob reads the file itself
              input.destroy()
              const { start = 0, end = Infinity } = input
              file = blob.slice(start, end === Infinity ? undefined : end + 1, mimetype)
            }
          } else {
            file = await streamToBlob(input, mimetype)
          }
        } else if (typeof file === 'string') {
          const filePath = file
          filename ??= basename(filePath)
          // Only opened when the request is sent, and streamed rather than read into memory.
          // Opened again if the request is retried.
          file = new StreamedFile(() => abortOnError(fs.createReadStream(filePath)), {
            name: filename,
            size: fs.statSync(filePath).size,
            type: mimetype,
            onError: abortRequest,
          })
        } else if (file instanceof Buffer) {
          // https://developer.mozilla.org/en-US/docs/Web/API/Blob/Blob
          file = new Blob([file], { type: mimetype })
        } else if (file instanceof Stream) {
          const stream = file
          // @ts-ignore
          const streamPath = typeof stream.path === 'string' ? stream.path : undefined
          filename ??= streamPath && basename(streamPath)

          let getStream
          let size
          let canSend
          if (streamPath) {
            // A file stream: we know its size, and can open it again if the request is retried
            // @ts-ignore
            const { start = 0, end = Infinity } = stream
            const fileSize = fs.statSync(streamPath).size
            size = Math.max(Math.min(end + 1, fileSize) - start, 0)
            let used = false
            getStream = () => {
              if (!used) {
                used = true
                return stream
              }
              return abortOnError(fs.createReadStream(streamPath, { start, end }))
            }
          } else {
            // Any other stream can only be read once, and is sent without a size
            let used = false
            canSend = () => {
              if (used) {
                throw new Error(`Can't send ${filename || 'a stream'} again because its stream has already been read. To upload a file in a request that may be retried, pass a path, a file stream or a Buffer.`)
              }
            }
            getStream = () => {
              canSend()
              used = true
              return stream
            }
          }
          file = new StreamedFile(getStream, { name: filename, size, type: mimetype, onError: abortRequest, canSend })
        } else if (file.constructor.name !== 'File') {
          // Like a Blob or something
          if (!filename) {
            const name = file.name || file.path
            if (name) {
              filename = name.split('/').pop()
            }

            if (!filename && !ignoreFilenameValidation) {
              console.warn(new Warning('No filename provided. Please provide a filename to the file options.'))
            }
          }
        }

        // https://developer.mozilla.org/en-US/docs/Web/API/FormData/append
        // Passing an undefined filename would name the file "undefined". A StreamedFile
        // carries its own name, and passing one would make FormData copy it into a plain
        // File, which reads the whole file into memory and loses the stream.
        if (file instanceof StreamedFile || (filename === undefined && streamsFiles)) {
          form.append(`${++i}`, file)
        } else {
          // Bun's FormData gives a Blob without a name an empty filename, not "blob"
          form.append(`${++i}`, file, filename ?? file.name ?? 'blob')
        }
      }

      options.signal = abortController.signal
      options.body = form
      // When following redirects, fetch keeps a copy of the body to send again, and that
      // copy would buffer every file in memory. The API doesn't redirect uploads. Workers
      // only take 'error' behind a compatibility flag, so there a redirect is returned as an
      // error response instead.
      options.redirect = runtime.isWorkers ? 'manual' : 'error'
    } else {
      options.headers['Content-Type'] = 'application/json'
      options.body = operationJSON
    }

    const url = this._url('/graphql')
    const result = await this._wrapRequest(
      () => this._request(url, this._withTimeout(options, clientOptions), clientOptions?.timeout),
      clientOptions,
    )
    const { response, statusCode, data, errors } = result

    // The response isn't returned, so nothing else could read a body that wasn't needed
    if (response && !response.bodyUsed) {
      await discardBody(response)
    }

    this._throwIfError(result, clientOptions)

    return {
      statusCode,
      data,
      errors,
    }
  }

  /**
   * @param {string} url
   * @param {import('undici').RequestInit} fetchOptions
   * @param {ClientOptions} [clientOptions]
   * @returns {Promise<RESTResponse>}
   */
  async requestREST (url, fetchOptions, clientOptions) {
    // Before _wrapRequest, so a refused URL doesn't take a turn from the rate limiter
    const fullURL = this._url(url)
    const result = await this._wrapRequest(
      () => this._request(fullURL, this._withTimeout(fetchOptions, clientOptions), clientOptions?.timeout),
      clientOptions,
    )
    const { response, statusCode, data, errors } = result

    // The error carries the response, but nothing will read a body the caller didn't ask for,
    // and an unread body holds on to its connection
    if (errors && this._shouldThrow(clientOptions) && response && !response.bodyUsed) {
      await discardBody(response)
    }

    this._throwIfError(result, clientOptions)

    return {
      response,
      statusCode,
      data,
      errors,
    }
  }

  // ******************************************************************************
  // Method names
  //
  // Every method with an acronym in its name (PDF, URL, REST, GraphQL) can also be
  // called with the acronym in plain camel case, and vice versa. GraphQL gets both
  // Graphql and GraphQl. The tests check that no method is missing its twins, so add
  // them here when adding a method.
  // ******************************************************************************

  /**
   * The same as fillPDF.
   * @param {Parameters<Anvil['fillPDF']>} args
   * @returns {ReturnType<Anvil['fillPDF']>}
   */
  fillPdf (...args) {
    return this.fillPDF(...args)
  }

  /**
   * The same as generatePDF.
   * @param {Parameters<Anvil['generatePDF']>} args
   * @returns {ReturnType<Anvil['generatePDF']>}
   */
  generatePdf (...args) {
    return this.generatePDF(...args)
  }

  /**
   * The same as generateEtchSignUrl, spelled like the API's generateEtchSignURL mutation.
   * @param {Parameters<Anvil['generateEtchSignUrl']>} args
   * @returns {ReturnType<Anvil['generateEtchSignUrl']>}
   */
  generateEtchSignURL (...args) {
    return this.generateEtchSignUrl(...args)
  }

  /**
   * The same as requestGraphQL.
   * @param {Parameters<Anvil['requestGraphQL']>} args
   * @returns {ReturnType<Anvil['requestGraphQL']>}
   */
  requestGraphql (...args) {
    return this.requestGraphQL(...args)
  }

  /**
   * The same as requestGraphQL.
   * @param {Parameters<Anvil['requestGraphQL']>} args
   * @returns {ReturnType<Anvil['requestGraphQL']>}
   */
  requestGraphQl (...args) {
    return this.requestGraphQL(...args)
  }

  /**
   * The same as requestREST.
   * @param {Parameters<Anvil['requestREST']>} args
   * @returns {ReturnType<Anvil['requestREST']>}
   */
  requestRest (...args) {
    return this.requestREST(...args)
  }

  // ******************************************************************************
  //     ___      _           __
  //    / _ \____(_)  _____ _/ /____
  //   / ___/ __/ / |/ / _ `/ __/ -_)
  //  /_/  /_/ /_/|___/\_,_/\__/\__/
  //
  // ALL THE BELOW CODE IS CONSIDERED PRIVATE, AND THE API OR INTERNALS MAY CHANGE AT ANY TIME
  // USERS OF THIS MODULE SHOULD NOT USE ANY OF THESE METHODS DIRECTLY
  // ******************************************************************************

  /**
   * The fetch options with a dispatcher for a request's own `timeout`, if it has one and
   * nothing else chose the dispatcher
   * @param {Object} options
   * @param {ClientOptions | null} [clientOptions]
   * @returns {Object}
   * @private
   */
  _withTimeout (options, clientOptions) {
    const timeout = clientOptions?.timeout
    // Or _request times it out itself
    if (timeout === undefined || options?.dispatcher || this.options.dispatcher || timesOutItself()) {
      return options
    }
    return { ...options, dispatcher: agentWithTimeout(timeout) }
  }

  /**
   * @param {string} url A full URL, from _url
   * @param {Object} options
   * @param {number | null} [timeout] The request's own timeout, to use rather than the client's
   * @returns {Promise<import('undici').Response>}
   * @private
   */
  _request (url, options, timeout) {
    const { fetch, streamsFiles } = transportFor(options?.dispatcher || this.options.dispatcher)
    const opts = {
      dispatcher: this.dispatcher,
      ...this._addDefaultHeaders(options),
    }
    if (!streamsFiles) {
      delete opts.dispatcher
    }
    // fetch needs this to send a stream body
    if (isStreamBody(opts.body) && !opts.duplex) {
      opts.duplex = 'half'
    }
    // Refuse up front to send a file whose stream has already been read, with a clear error.
    // An error thrown while the body is being sent would not reach the caller.
    if (opts.body instanceof UndiciFormData) {
      for (const value of opts.body.values()) {
        if (value instanceof StreamedFile) {
          value.checkCanSend()
        }
      }
    }
    if (timesOutItself()) {
      return fetchWithTimeout(fetch, url, opts, timeout === undefined ? this.options.timeout : timeout)
    }
    return fetch(url, opts)
  }

  /**
   * @param {CallableFunction} retryableRequestFn
   * @param {Object} [clientOptions]
   * @returns {Promise<*>}
   * @private
   */
  _wrapRequest (retryableRequestFn, clientOptions) {
    // Retries of a failed request, not of rate limited ones: those are always retried
    let attempt = 0
    const { maxRetries } = this.options
    return this._throttle(async (retry) => {
      // Nothing before the try below may throw: a throw here on the first request would
      // leave the gate in _throttle closed, and every later request waiting on it
      let { dataType, debug } = clientOptions || {}
      let response
      try {
        response = await retryableRequestFn()
      } catch (err) {
        // There won't be a response to set the limits from, so let the next request
        // waiting for one go ahead instead
        this.rateLimiter.releaseSetupGate()
        if (isConnectionError(err) && attempt < maxRetries) {
          const delay = backoffMs(attempt++)
          if (debug) console.warn(`Request failed (${err.cause?.message || err.message}). Retrying in ${delay}ms.`)
          return retry(delay)
        }
        throw err
      }

      // The first response, whatever it carries, lets the requests waiting on it go. The
      // limits come from the first response that has the headers.
      if (!this.rateLimiter.hasSetFromResponse) {
        this.rateLimiter.updateFromHeaders(response.headers)
      }

      const { status: statusCode, statusText } = response

      if (statusCode === 429) {
        await discardBody(response)
        const delay = retryDelayMs(response.headers.get(RETRY_AFTER_HEADER))
        if (debug) console.warn(`Rate limited: the request was not accepted. Retrying in ${delay}ms.`)
        return retry(delay)
      }

      if (RETRY_STATUSES.includes(statusCode) && attempt < maxRetries) {
        await discardBody(response)
        const delay = backoffMs(attempt++, response.headers.get(RETRY_AFTER_HEADER))
        if (debug) console.warn(`The API responded ${statusCode}. Retrying in ${delay}ms.`)
        return retry(delay)
      }

      let json
      let isError = false
      let nodeError

      const contentType = response.headers.get('content-type') || response.headers.get('Content-Type') || ''

      // No matter what we were expecting, if the response is JSON, let's parse it and look for
      // signs of errors
      if (contentType.toLowerCase().includes('application/json')) {
        // Re-set the dataType so we don't fall into the wrong flow later on
        dataType = DATA_TYPE_JSON
        try {
          json = await readJSON(response)
          isError = looksLikeJsonError({ json })
        } catch (err) {
          nodeError = err
          if (debug) {
            console.warn(`Problem parsing JSON response for status ${statusCode}:`)
            console.warn(err)
          }
        }
      }

      if (nodeError || isError || statusCode >= 300) {
        const errors = nodeError ? normalizeNodeError({ error: nodeError }) : normalizeJsonErrors({ json, statusText })
        // A GraphQL response can have data alongside its errors. Only an AnvilRequestError
        // gets it; the methods have never resolved with it.
        const partialData = json ? json.data : undefined
        return { response, statusCode, errors, partialData }
      }

      let data

      switch (dataType) {
        case DATA_TYPE_STREAM:
          // fetch gives a web ReadableStream, but we've always returned a Node stream
          data = response.body ? NodeReadable.fromWeb(response.body) : NodeReadable.from([])
          break
        case DATA_TYPE_BUFFER:
          // fetch only gives an ArrayBuffer, so convert it to a Node Buffer
          data = Buffer.from(await response.arrayBuffer())
          break
        case DATA_TYPE_ARRAY_BUFFER:
          data = await response.arrayBuffer()
          break
        case DATA_TYPE_JSON:
          // The body can only be read once, so we'll see if we already did that
          data = json !== undefined ? json : await readJSON(response)
          break
        default:
          console.warn('Using default response dataType of "json". Please specify a dataType.')
          data = await readJSON(response)
          break
      }

      return {
        response,
        data,
        statusCode,
      }
    })
  }

  /**
   * Throws an AnvilRequestError for a request that ended in errors, if `throwOnError` is on.
   * Only call this once _wrapRequest has resolved. A throw inside _wrapRequest or _throttle
   * could leave the rate limiter's gate closed, and every later request waiting on it.
   * @param {{ response?: import('undici').Response, statusCode?: number, errors?: Array<ResponseError | NodeError>, partialData?: any }} result
   *   What _wrapRequest resolved with
   * @param {ClientOptions | null} [clientOptions]
   * @returns {void}
   * @private
   */
  _throwIfError ({ response, statusCode, errors, partialData }, clientOptions) {
    if (errors && this._shouldThrow(clientOptions)) {
      throw new AnvilRequestError({ errors, statusCode, data: partialData, response })
    }
  }

  /**
   * Whether `throwOnError` is on for a request: its own setting, otherwise the client's.
   * @param {ClientOptions | null} [clientOptions]
   * @returns {boolean}
   * @private
   */
  _shouldThrow (clientOptions) {
    return !!(clientOptions?.throwOnError ?? this.options.throwOnError)
  }

  /**
   * The full URL for a path like `/api/v1/fill/abc.pdf`. A full URL is used as-is if it is
   * on the baseURL's origin. One anywhere else is refused, as it would get the client's
   * credentials: a string prefix test would let `https://app.useanvil.com.example.com` through.
   * @param {string} pathOrURL
   * @returns {string}
   * @private
   */
  _url (pathOrURL) {
    const { baseURL } = this.options
    if (!URL.canParse(pathOrURL)) {
      // Always one slash between them, so the path can't run on into the host,
      // e.g. `.example.com/x` making it https://app.useanvil.com.example.com
      return `${baseURL}/${pathOrURL.replace(/^\/+/, '')}`
    }
    if (new URL(pathOrURL).origin !== new URL(baseURL).origin) {
      throw new Error(
        `${pathOrURL} is not on the client's baseURL, ${baseURL}. Pass a path like /api/v1/..., or make a client with that baseURL.`,
      )
    }
    return pathOrURL
  }

  /**
   * @param {Object} headerObject
   * @param {Object} headerObject.options
   * @param {Object} headerObject.headers
   * @param {Object} [internalOptions]
   * @returns {*&{headers: {}}}
   * @private
   */
  _addHeaders ({ options: existingOptions, headers: newHeaders }, internalOptions = {}) {
    const { headers: existingHeaders = {} } = existingOptions
    const { defaults = false } = internalOptions

    newHeaders = defaults
      ? newHeaders
      : Object.entries(newHeaders).reduce((acc, [key, val]) => {
        if (val != null) {
          acc[key] = val
        }

        return acc
      }, {})

    return {
      ...existingOptions,
      headers: {
        ...existingHeaders,
        ...newHeaders,
      },
    }
  }

  /**
   * @param {Object} options
   * @returns {*}
   * @private
   */
  _addDefaultHeaders (options) {
    const { userAgent } = this.options
    return this._addHeaders(
      {
        options,
        headers: {
          'User-Agent': userAgent,
          Authorization: this.authHeader,
        },
      },
      { defaults: true },
    )
  }

  /**
   * Runs `fn` when the rate limit allows. `fn` gets a `retry(ms)` that runs it again after
   * `ms`, within the rate limit again.
   * @param {CallableFunction} fn
   * @returns {Promise<*>}
   * @private
   */
  async _throttle (fn) {
    await this.rateLimiter.acquire()
    let finished = false
    const finish = () => {
      if (!finished) {
        finished = true
        this.rateLimiter.finish()
      }
    }
    const retry = async (ms) => {
      // The request counts even though it will be sent again
      finish()
      await sleep(ms)
      return this._throttle(fn)
    }

    try {
      return await fn(retry)
    } finally {
      finish()
    }
  }
}

Anvil.UploadWithOptions = UploadWithOptions
Anvil.AnvilRequestError = AnvilRequestError

/**
 * Whether a token is a JWT: three base64url segments where the header and
 * payload decode to JSON objects. This is a bit stricter than the API's check,
 * so anything it says yes to, the API will treat as a JWT too.
 * @param {string} token
 * @returns {boolean}
 * @private
 */
function isJWT (token) {
  if (typeof token !== 'string' || !JWT_RE.test(token)) {
    return false
  }

  const [header, payload] = token.split('.').slice(0, 2).map(decodeJSONSegment)
  return !!(header && payload && typeof header.alg === 'string')
}

/**
 * @param {string} segment
 * @returns {Object|undefined}
 * @private
 */
function decodeJSONSegment (segment) {
  try {
    const decoded = JSON.parse(Buffer.from(segment, 'base64').toString('utf8'))
    return decoded && typeof decoded === 'object' ? decoded : undefined
  } catch (err) {
    return undefined
  }
}

/**
 * A File whose contents come from a stream. FormData only accepts real Files, and reads
 * them with stream() and size, so the file is sent without reading it all into memory.
 * @private
 */
class StreamedFile extends File {
  /**
   * @param {() => any} getStream A function that returns a Node stream, opened when the file is sent
   * @param {Object} options
   * @param {string} [options.name]
   * @param {number} [options.size] Leave out if unknown. The request is then sent chunked.
   * @param {string} [options.type]
   * @param {(err: Error) => void} options.onError Called if the stream fails while being sent
   * @param {() => void} [options.canSend] Throws if the file can't be sent (again)
   */
  constructor (getStream, { name, size, type, onError, canSend }) {
    // Without a name, the part would have no filename and the API would treat it as text
    super([], name || 'blob', { type: type || '' })
    this.getStream = getStream
    this.streamedSize = size
    this.onError = onError
    this.canSend = canSend
  }

  // @ts-ignore File's size is a number; this one is unknown for streams without a path
  get size () {
    return this.streamedSize
  }

  checkCanSend () {
    if (this.canSend) {
      this.canSend()
    }
  }

  // FormData only handles chunks that are bytes, and stops at an empty one.
  // This must never throw: undici doesn't catch errors from a body being sent, so one
  // would be an unhandled rejection. Errors cancel the request through onError instead.
  // @ts-ignore File's stream() returns a web ReadableStream; FormData is fine with any async iterable
  async * stream () {
    try {
      for await (const chunk of this.getStream()) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        if (bytes.length) {
          yield bytes
        }
      }
    } catch (err) {
      this.onError(err)
    }
  }
}

/**
 * Reads and throws away a response body that nothing is going to use. Until it has
 * been read, the body holds on to its pooled connection, and the next request has
 * to open another.
 * @param {import('undici').Response} response
 * @returns {Promise<void>}
 * @private
 */
async function discardBody (response) {
  try {
    await response.arrayBuffer()
  } catch (err) {
    // A body that can't be read isn't holding a connection
  }
}

/**
 * @param {any} body
 * @returns {boolean}
 * @private
 */
function isStreamBody (body) {
  return !!body && (body instanceof Stream || typeof body.getReader === 'function')
}

/**
 * @param {number} ms
 * @returns {Promise<any>}
 * @private
 */
function sleep (ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

Anvil.VERSION_LATEST = VERSION_LATEST
Anvil.VERSION_LATEST_PUBLISHED = VERSION_LATEST_PUBLISHED

export { AnvilRequestError }
export default Anvil
