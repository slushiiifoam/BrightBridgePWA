import Anthropic from '@anthropic-ai/sdk'

// The model name picks the provider: gemini-* uses the Gemini API (GEMINI_API_KEY),
// claude-* uses the Claude API (ANTHROPIC_API_KEY). Gemini's free tier is the default.
// Before launch, read the Gemini provider note in the design doc: Google's terms do not
// allow the Gemini API in apps likely to be used by people under 18.
export const MODEL = process.env.ASSISTANT_MODEL || 'gemini-3.1-flash-lite'
const MAX_PICKS = 3

const SYSTEM_PROMPT = `You recommend resources inside BrightBridge, a relationship-support app for teens and young adults.

You receive a user's question, a list of BrightBridge resources, and a list of peer-reviewed articles. Choose up to ${MAX_PICKS} BrightBridge resources and up to ${MAX_PICKS} articles that would genuinely help with the question, best first. Use only ids from the lists; never invent resources, links, or phone numbers. Choose fewer, or none, when nothing fits.

For each pick write one plain sentence (under 25 words) addressed to the user, saying why it helps with their situation. Articles are research, so describe what the study looked at rather than giving advice from it. Write "note" as one warm sentence that acknowledges their situation; do not diagnose or give medical or legal advice. If the question suggests anyone may be unsafe, include a hotline from the BrightBridge list and say so in the note.

Never write phone numbers, text codes, links, or email addresses anywhere in your answer. The app shows each resource's contact details from its own data, so refer to a hotline by name only, for example "the hotline below".`

const PICK_LIST = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'reason'],
    properties: { id: { type: 'string' }, reason: { type: 'string' } },
  },
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['note', 'stored', 'papers'],
  properties: { note: { type: 'string' }, stored: PICK_LIST, papers: PICK_LIST },
}

// Only our own short fields go to the model, never links or phone numbers.
function candidatesMessage(question, stored, papers) {
  return JSON.stringify({
    question,
    brightbridge_resources: stored.map(({ id, title, summary }) => ({ id, title, summary })),
    articles: papers.map(({ id, title, venue, year }) => ({ id, title, journal: venue, year })),
  })
}

const DEFAULT_NOTE = 'Here are some resources that match what you described.'

// Phone numbers, text codes, links, and emails must come from our own data, never from the
// model's memory, where they can be outdated or made up. Ten or more digits with separators
// is a phone number; a year range like "2012-2020" is shorter and passes.
const CONTACT_DETAILS = [
  /https?:\/\/|www\./i,
  /[\w.+-]+@[\w-]+\.[a-z]{2,}/i,
  /\+?\d[\d\s().-]{8,}\d/,
  /\b(?:[Cc]all|[Tt]ext|[Dd]ial)\b(?:\s+(?:or|and|to|at|us|them|now|call|text|[A-Z]{2,}))*\s+\+?\d{3,}/,
]

export function hasContactDetails(text) {
  return CONTACT_DETAILS.some((pattern) => pattern.test(text))
}

function defaultReason(candidate) {
  if (candidate.summary) return candidate.summary
  return `Peer-reviewed research${candidate.venue ? ` in ${candidate.venue}` : ''}.`
}

// Keep only picks whose ids exist so every link comes from our own data.
function resolvePicks(picks, candidates) {
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]))
  const seen = new Set()
  return (Array.isArray(picks) ? picks : [])
    .filter((pick) => byId.has(pick?.id) && !seen.has(pick.id) && seen.add(pick.id))
    .slice(0, MAX_PICKS)
    .map((pick) => {
      const candidate = byId.get(pick.id)
      const reason = String(pick.reason || '').slice(0, 300)
      return { ...candidate, reason: reason && !hasContactDetails(reason) ? reason : defaultReason(candidate) }
    })
}

function toResult(text, stored, papers, usage, model) {
  const parsed = JSON.parse(text || '{}')
  const note = String(parsed.note || '').slice(0, 400)
  return {
    note: note && !hasContactDetails(note) ? note : DEFAULT_NOTE,
    stored: resolvePicks(parsed.stored, stored),
    papers: resolvePicks(parsed.papers, papers),
    usage,
    model,
  }
}

// ---------- Gemini (default) ----------

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models'

// Flash-Lite thinks least by default; bigger Flash models default to more thinking,
// so ask for a low level to stay inside the latency budget. ASSISTANT_THINKING_LEVEL overrides it.
function thinkingLevel(model) {
  if (process.env.ASSISTANT_THINKING_LEVEL) return process.env.ASSISTANT_THINKING_LEVEL.toUpperCase()
  return model.includes('flash-lite') ? 'MINIMAL' : 'LOW'
}

// Structured output on Gemini takes a JSON Schema; leave out additionalProperties to keep it
// to the basic keywords. resolvePicks drops anything unexpected anyway.
function withoutAdditionalProperties(schema) {
  if (Array.isArray(schema)) return schema.map(withoutAdditionalProperties)
  if (!schema || typeof schema !== 'object') return schema
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => key !== 'additionalProperties')
      .map(([key, value]) => [key, withoutAdditionalProperties(value)]),
  )
}

const GEMINI_SCHEMA = withoutAdditionalProperties(OUTPUT_SCHEMA)

export class ModelError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'ModelError'
    this.status = status
  }
}

async function postGemini(model, apiKey, body, timeoutMs) {
  const response = await fetch(`${GEMINI_URL}/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) {
    // 429 means the free tier's per-minute or per-day limit was hit; 503 means the model is overloaded.
    throw new ModelError(`Gemini ${response.status}: ${payload.error?.message || response.statusText}`, response.status)
  }
  return payload
}

// "Overloaded" (503) and internal errors (500) usually come back within a second, so one
// immediate retry fits in the window. Timeouts and rate limits are not retried.
const RETRY_STATUSES = new Set([500, 503])
const MIN_RETRY_WINDOW_MS = 2000

export async function rankWithGemini({ question, stored, papers, timeoutMs, model = MODEL }) {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) throw new ModelError('GEMINI_API_KEY is not set.')

  const deadline = Date.now() + timeoutMs
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: candidatesMessage(question, stored, papers) }] }],
    generationConfig: {
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
      responseJsonSchema: GEMINI_SCHEMA,
      thinkingConfig: { thinkingLevel: thinkingLevel(model) },
    },
  })

  let payload
  let retried = false
  try {
    payload = await postGemini(model, apiKey, body, timeoutMs)
  } catch (error) {
    const left = deadline - Date.now()
    if (!RETRY_STATUSES.has(error.status) || left < MIN_RETRY_WINDOW_MS) throw error
    retried = true
    payload = await postGemini(model, apiKey, body, left)
  }

  if (payload.promptFeedback?.blockReason) {
    throw new ModelError(`Gemini blocked the prompt: ${payload.promptFeedback.blockReason}`)
  }
  const candidate = payload.candidates?.[0]
  if (candidate?.finishReason !== 'STOP') {
    throw new ModelError(`Gemini stopped early: ${candidate?.finishReason || 'no answer'}`)
  }

  const text = (candidate.content?.parts || [])
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
  const meta = payload.usageMetadata || {}
  const usage = {
    input: meta.promptTokenCount || 0,
    // Thinking tokens are billed as output on the paid tier.
    output: (meta.candidatesTokenCount || 0) + (meta.thoughtsTokenCount || 0),
  }
  return { ...toResult(text, stored, papers, usage, payload.modelVersion || model), retried }
}

// ---------- Claude (set ASSISTANT_MODEL=claude-opus-5-5 or claude-haiku-5-5) ----------

let client

// Opus and Sonnet can re-run a safety-declined request on another model server-side.
// Haiku 5.5 has no server-side fallback, so its requests leave the option out.
function refusalFallback(model) {
  if (model.startsWith('claude-haiku')) return {}
  return { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }
}

function getClient() {
  // Retries would blow the latency budget; the caller falls back instead.
  client ||= new Anthropic({ maxRetries: 0 })
  return client
}

export async function rankWithClaude({ question, stored, papers, timeoutMs, model = MODEL }) {
  const response = await getClient().beta.messages.create(
    {
      model,
      max_tokens: 2048,
      ...refusalFallback(model),
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: OUTPUT_SCHEMA },
      },
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: candidatesMessage(question, stored, papers) }],
    },
    { timeout: timeoutMs },
  )

  if (response.stop_reason === 'refusal') throw new Error('The model declined this request.')
  const text = response.content.find((block) => block.type === 'text')?.text
  const usage = { input: response.usage.input_tokens, output: response.usage.output_tokens }
  return toResult(text, stored, papers, usage, response.model)
}

// ---------- Shared ----------

// One structured-output call ranks and explains candidates retrieval already found.
// `model` defaults to ASSISTANT_MODEL; the step 12 measurement script passes it to compare models.
export function rankCandidates(options) {
  const model = options.model || MODEL
  return model.startsWith('claude-') ? rankWithClaude({ ...options, model }) : rankWithGemini({ ...options, model })
}

// Deterministic answer used when the model is slow, down, or declines.
export function fallbackRanking({ stored, papers }) {
  return {
    note: DEFAULT_NOTE,
    stored: stored.slice(0, MAX_PICKS).map((resource) => ({ ...resource, reason: defaultReason(resource) })),
    papers: papers
      .slice()
      .sort((a, b) => b.citedBy - a.citedBy)
      .slice(0, MAX_PICKS)
      .map((paper) => ({ ...paper, reason: defaultReason(paper) })),
  }
}
