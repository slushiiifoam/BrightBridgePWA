// Run with: npm test
// Exercises the assistant function end to end with in-memory Blobs, a fake Identity user,
// and a fetch stub standing in for Europe PMC, OpenAlex, and the Gemini and Claude APIs.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'

const USER_ID = '6f1c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f'
const blobs = new Map()
let etagCounter = 0

function memoryStore(name) {
  const keyOf = (key) => `${name}:${key}`
  return {
    async get(key) {
      const entry = blobs.get(keyOf(key))
      return entry ? structuredClone(entry.data) : null
    },
    async getWithMetadata(key) {
      const entry = blobs.get(keyOf(key))
      return entry ? { data: structuredClone(entry.data), etag: entry.etag, metadata: {} } : null
    },
    async setJSON(key, data, options = {}) {
      // Yield so concurrent requests interleave like real network calls.
      await new Promise((resolve) => setTimeout(resolve, 1))
      const current = blobs.get(keyOf(key))
      if (options.onlyIfNew && current) return { modified: false }
      if (options.onlyIfMatch && current?.etag !== options.onlyIfMatch) return { modified: false }
      const etag = `e${(etagCounter += 1)}`
      blobs.set(keyOf(key), { data: structuredClone(data), etag })
      return { modified: true, etag }
    },
  }
}

mock.module('@netlify/blobs', {
  namedExports: { getStore: (options) => memoryStore(typeof options === 'string' ? options : options.name) },
})
mock.module('@netlify/identity', {
  namedExports: {
    getUser: async () => ({ id: USER_ID, email: 'test@example.com' }),
    verifyRequestOrigin: () => {},
  },
})

process.env.ANTHROPIC_API_KEY = 'test-key'
process.env.GEMINI_API_KEY = 'test-key'
delete process.env.ASSISTANT_MODEL
const { default: handler } = await import('../../functions/assistant.mjs')
const { rankCandidates } = await import('./recommend.mjs')
const { searchLiteratureWithStatus, buildLiteratureQuery } = await import('./scholarly.mjs')

const MODEL_HOSTS = ['generativelanguage.googleapis.com', 'api.anthropic.com']

let modelReply
let modelDelayMs
let literatureDelayMs
let modelCalls
let modelRequests

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason || new DOMException('Aborted', 'AbortError'))
    })
  })
}

async function fakeFetch(input, init = {}) {
  const url = String(input instanceof Request ? input.url : input)
  const signal = init.signal || (input instanceof Request ? input.signal : undefined)

  if (url.includes('europepmc')) {
    await wait(literatureDelayMs, signal)
    return Response.json({
      resultList: {
        result: [
          { id: '1', source: 'MED', title: 'Conflict resolution among adolescent friends', journalTitle: 'J Adolesc', pubYear: '2020', doi: '10.1/abc', citedByCount: 40 },
          { id: '2', source: 'MED', title: 'Peer relationships and coping', journalTitle: 'Child Dev', pubYear: '2018', citedByCount: 90 },
        ],
      },
    })
  }
  if (url.includes('openalex')) {
    await wait(literatureDelayMs, signal)
    return Response.json({
      results: [
        { id: 'https://openalex.org/W1', doi: 'https://doi.org/10.1/ABC', title: 'Duplicate of the first study', publication_year: 2020, cited_by_count: 40 },
        { id: 'https://openalex.org/W2', doi: 'https://doi.org/10.2/xyz', title: 'Friendship quality in adolescence', publication_year: 2021, primary_location: { source: { display_name: 'Dev Psych' } }, cited_by_count: 12 },
      ],
    })
  }
  if (url.includes('generativelanguage.googleapis.com')) {
    modelCalls += 1
    modelRequests.push({ url, body: JSON.parse(init.body) })
    await wait(modelDelayMs, signal)
    return Response.json({
      candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(modelReply) }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 150, thoughtsTokenCount: 20 },
      modelVersion: 'gemini-test',
    })
  }
  if (url.includes('api.anthropic.com')) {
    modelCalls += 1
    modelRequests.push({ url, body: JSON.parse(init.body) })
    await wait(modelDelayMs, signal)
    return Response.json({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'test',
      content: [{ type: 'text', text: JSON.stringify(modelReply) }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 900, output_tokens: 150 },
    })
  }
  throw new Error(`Unexpected fetch: ${url}`)
}

function ask(question) {
  return handler(
    new Request('https://example.test/.netlify/functions/assistant', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question }),
    }),
    {},
  )
}

beforeEach(() => {
  blobs.clear()
  modelCalls = 0
  modelRequests = []
  modelDelayMs = 50
  literatureDelayMs = 20
  modelReply = {
    note: 'Fighting with a close friend is hard.',
    stored: [{ id: 'help-friend', reason: 'Tips for working things out with friends.' }, { id: 'made-up', reason: 'x' }],
    papers: [{ id: 'p3', reason: 'Studied how friendship quality changes.' }, { id: 'p99', reason: 'x' }],
  }
  mock.method(globalThis, 'fetch', fakeFetch)
})

afterEach(() => mock.restoreAll())

test('returns only picks that exist in our candidates and spends one request', async () => {
  const response = await ask('My friend and I keep fighting over small things')
  assert.equal(response.status, 200)
  const body = await response.json()

  assert.equal(body.degraded, false)
  assert.deepEqual(body.stored.map((item) => item.id), ['help-friend'])
  assert.equal(body.stored[0].href, '/help/relationships/friend')
  assert.deepEqual(body.papers.map((paper) => paper.title), ['Friendship quality in adolescence'])
  assert.deepEqual(body.usage, { used: 1, remaining: 4, limit: 5 })
})

test('never sends the user text to the literature APIs', async () => {
  await ask('My friend Jordan Smith keeps fighting with me')
  const literatureUrls = globalThis.fetch.mock.calls
    .map((call) => String(call.arguments[0]))
    .filter((url) => !MODEL_HOSTS.some((host) => url.includes(host)))
  assert.ok(literatureUrls.length > 0)
  for (const url of literatureUrls) assert.ok(!decodeURIComponent(url).toLowerCase().includes('jordan'))
})

test('crisis language returns hotlines without the model or the quota', async () => {
  const body = await (await ask('I want to kill myself')).json()
  assert.equal(body.crisis, true)
  assert.equal(body.stored[0].id, 'crisis-988')
  assert.equal(modelCalls, 0)
  assert.equal(body.usage.remaining, 5)
})

test('the sixth request of the day is refused', async () => {
  for (let i = 0; i < 5; i += 1) assert.equal((await ask('how do I set boundaries with my mom')).status, 200)
  const response = await ask('how do I set boundaries with my mom')
  assert.equal(response.status, 429)
})

test('concurrent requests cannot exceed the daily limit', async () => {
  const statuses = await Promise.all(Array.from({ length: 8 }, () => ask('jealous boyfriend').then((r) => r.status)))
  assert.equal(statuses.filter((status) => status === 200).length, 5)
  assert.equal(statuses.filter((status) => status === 429).length, 3)
})

test('slow literature and a hung model still answer under 10 seconds, degraded and refunded', { timeout: 15000 }, async () => {
  literatureDelayMs = 60000
  modelDelayMs = 60000
  const started = Date.now()
  const body = await (await ask('my parents argue with me all the time')).json()
  const elapsed = Date.now() - started

  assert.ok(elapsed < 10000, `took ${elapsed}ms`)
  assert.equal(body.degraded, true)
  assert.ok(body.stored.length > 0)
  assert.equal(body.usage.remaining, 5)
})

test('the default model is Gemini, with structured JSON output and the key in a header', async () => {
  await ask('My friend and I keep fighting over small things')
  assert.equal(modelRequests.length, 1)
  const [{ url, body }] = modelRequests
  assert.ok(url.startsWith('https://generativelanguage.googleapis.com/v1beta/models/gemini-'))
  assert.ok(!url.includes('test-key'))
  assert.equal(body.generationConfig.responseMimeType, 'application/json')
  assert.deepEqual(body.generationConfig.responseJsonSchema.required, ['note', 'stored', 'papers'])
})

test('a Gemini rate limit falls back to the plain ranking and refunds the request', async () => {
  mock.method(globalThis, 'fetch', async (input, init) => {
    if (String(input).includes('generativelanguage.googleapis.com')) {
      return Response.json({ error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } }, { status: 429 })
    }
    return fakeFetch(input, init)
  })
  const body = await (await ask('My friend and I keep fighting over small things')).json()
  assert.equal(body.degraded, true)
  assert.ok(body.stored.length > 0)
  assert.equal(body.usage.remaining, 5)
})

test('Claude models still work through the same ranking call', async () => {
  const stored = [{ id: 'help-friend', title: 'Friend Relationships', summary: 'Help with friendships.' }]
  const papers = [{ id: 'p3', title: 'Friendship quality in adolescence', venue: 'Dev Psych', year: 2021 }]
  const result = await rankCandidates({ question: 'fighting with my friend', stored, papers, timeoutMs: 5000, model: 'claude-haiku-5-5' })
  assert.ok(modelRequests[0].url.includes('api.anthropic.com'))
  assert.equal(modelRequests[0].body.fallbacks, undefined)
  assert.deepEqual(result.stored.map((item) => item.id), ['help-friend'])
  assert.deepEqual(result.papers.map((item) => item.id), ['p3'])
})

function geminiStatusThen(statuses) {
  let call = 0
  return async (input, init) => {
    if (String(input).includes('generativelanguage.googleapis.com') && call < statuses.length) {
      call += 1
      modelCalls += 1
      const status = statuses[call - 1]
      return Response.json({ error: { code: status, message: 'This model is currently experiencing high demand.' } }, { status })
    }
    return fakeFetch(input, init)
  }
}

test('one Gemini "overloaded" (503) answer is retried within the window', async () => {
  mock.method(globalThis, 'fetch', geminiStatusThen([503]))
  const body = await (await ask('My friend and I keep fighting over small things')).json()
  assert.equal(body.degraded, false)
  assert.equal(modelCalls, 2)
  assert.deepEqual(body.stored.map((item) => item.id), ['help-friend'])
})

test('a second 503 is not retried again: the answer degrades and is refunded', async () => {
  mock.method(globalThis, 'fetch', geminiStatusThen([503, 503]))
  const body = await (await ask('My friend and I keep fighting over small things')).json()
  assert.equal(body.degraded, true)
  assert.equal(modelCalls, 2)
  assert.equal(body.usage.remaining, 5)
})

test('phone numbers and links the model writes are replaced with our own text', async () => {
  modelReply = {
    note: 'Please call the hotline at 1-800-799-7233 or text START to 88788.',
    stored: [{ id: 'help-friend', reason: 'Visit https://example.com for more.' }],
    papers: [{ id: 'p3', reason: 'Followed adolescents from 2012-2020 across 1,200 students.' }],
  }
  const body = await (await ask('My friend and I keep fighting over small things')).json()
  assert.equal(body.degraded, false)
  assert.ok(!/\d{3}/.test(body.note), body.note)
  assert.ok(!body.stored[0].reason.includes('http'), body.stored[0].reason)
  assert.equal(body.papers[0].reason, 'Followed adolescents from 2012-2020 across 1,200 students.')
})

test('a slow literature index gets a short grace period, not the whole deadline', async () => {
  mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input)
    if (url.includes('openalex')) {
      await wait(60000, init.signal)
    }
    return fakeFetch(input, init)
  })
  const started = Date.now()
  const { papers, failed } = await searchLiteratureWithStatus(buildLiteratureQuery(['friendship']), 2500)
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1500, `took ${elapsed}ms`)
  assert.equal(papers.length, 2)
  assert.deepEqual(failed.map((failure) => failure.source), ['OpenAlex'])
})
