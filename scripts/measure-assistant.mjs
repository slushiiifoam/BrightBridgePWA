// Roadmap step 12: measure the assistant's real latency and cost without Netlify.
//
// Sends 20 sample questions through the same steps as netlify/functions/assistant.mjs
// (topics -> catalog -> literature -> model) against the real Europe PMC, OpenAlex,
// and model APIs, one question at a time, for each model. Login, the daily quota,
// and Blobs are skipped; on Netlify they add about 0.2 s (see the latency budget in the design notes).
//
// Usage (from the repo root, with GEMINI_API_KEY in .env):
//   npm run measure                                  (gemini-3.1-flash-lite and gemini-3.5-flash)
//   npm run measure -- gemini-3.1-flash-lite         (one model only)
//   npm run measure -- claude-haiku-5-5              (needs ANTHROPIC_API_KEY)
//
// Gemini's free tier allows only a few requests per minute and per day, so the script pauses
// between Gemini calls (MEASURE_PAUSE_MS, default 4000) and stops using a model after two
// rate-limit errors in a row. Your current limits are on the rate-limit page in Google AI Studio.
//
// Prints a summary table and writes every answer to assistant-latency-results.md
// (git-ignored) so the two models' picks can be compared for quality.
import { writeFile } from 'node:fs/promises'
import { fallbackRanking, rankCandidates } from '../netlify/lib/assistant/recommend.mjs'
import {
  detectCrisis,
  matchTopics,
  normalizeQuestion,
  rankStoredResources,
  relevantHotlines,
} from '../netlify/lib/assistant/retrieval.mjs'
import { buildLiteratureQuery, searchLiteratureWithStatus } from '../netlify/lib/assistant/scholarly.mjs'

// Same limits as the endpoint.
const TOTAL_BUDGET_MS = 9000
const LITERATURE_TIMEOUT_MS = 2500
const MODEL_TIMEOUT_MS = 6000

const DEFAULT_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash']
const PAUSE_MS = Number(process.env.MEASURE_PAUSE_MS ?? 4000)

// USD per million tokens (input, output) on the paid tier, from the providers' price pages.
// Gemini's free tier costs nothing; these show what the same traffic would cost once paid.
const PRICES = {
  'gemini-3.1-flash-lite': [0.25, 1.5],
  'gemini-3.5-flash': [1.5, 9],
  'claude-opus-5-5': [4, 20],
  'claude-haiku-5-5': [0.1, 0.5],
}

const isClaude = (model) => model.startsWith('claude-')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Everyday questions covering every topic, none of them crisis language.
// Some share a topic pair on purpose, like real traffic, so the literature cache gets hits.
const QUESTIONS = [
  'My best friend and I keep fighting over small things',
  'How do I tell my mom I need more space?',
  'My boyfriend gets jealous when I talk to other guys',
  'My girlfriend checks my phone every day',
  'I just broke up with my boyfriend and I cannot stop thinking about him',
  'My parents argue with me about everything',
  'Some kids at school are spreading rumors about me',
  'I feel left out of my friend group chat',
  'How do I say no when my partner pressures me to send nudes?',
  'I get so anxious before talking to my crush',
  'I feel like I am not good enough for anyone',
  'My dad yells at me when he is angry',
  'My partner pushes me when we argue and I am scared of him',
  'How can I talk to my sister without it turning into a fight?',
  'I am stressed about school and lonely at home',
  'My ex keeps texting me even though I asked him to stop',
  'A classmate keeps being mean to me online',
  'How do I set boundaries with a friend who asks too much of me?',
  'My stepdad ignores my feelings',
  'What makes a relationship healthy?',
]

function modelsFromArgs() {
  const models = process.argv.slice(2).filter((arg) => !arg.startsWith('-'))
  return models.length ? models : DEFAULT_MODELS
}

function cost(model, usage) {
  const [input, output] = PRICES[model] || [0, 0]
  return usage ? (usage.input * input + usage.output * output) / 1e6 : 0
}

function stats(values) {
  if (!values.length) return { avg: 0, p90: 0, max: 0 }
  const sorted = values.slice().sort((a, b) => a - b)
  return {
    avg: values.reduce((sum, value) => sum + value, 0) / values.length,
    p90: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)],
    max: sorted[sorted.length - 1],
  }
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`

// Stand-in for the endpoint's 24 h Blobs cache: one live search per topic pair.
const literatureCache = new Map()

async function literatureFor(topics) {
  const query = buildLiteratureQuery(topics)
  if (literatureCache.has(query.key)) return { papers: literatureCache.get(query.key), ms: 0, cached: true, failed: [] }
  const started = Date.now()
  const { papers, failed } = await searchLiteratureWithStatus(query, LITERATURE_TIMEOUT_MS)
  if (papers.length) literatureCache.set(query.key, papers)
  return { papers, ms: Date.now() - started, cached: false, failed }
}

function failureKind(error) {
  const status = Number(error?.status)
  if (status === 429) return 'rate limit (429)'
  if (status === 503) return 'overloaded (503)'
  if (status) return `error ${status}`
  if (error?.name === 'TimeoutError') return 'timeout'
  return 'other'
}

function countBy(values) {
  const counts = new Map()
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1)
  return [...counts].map(([value, count]) => `${count}× ${value}`).join(', ')
}

async function askModel(model, question, stored, papers, literatureMs) {
  const started = Date.now()
  const window = Math.min(MODEL_TIMEOUT_MS, TOTAL_BUDGET_MS - literatureMs)
  try {
    const result = await rankCandidates({ question, stored, papers, timeoutMs: window, model })
    return { result, ms: Date.now() - started, degraded: false, retried: Boolean(result.retried) }
  } catch (error) {
    return {
      result: fallbackRanking({ stored, papers }),
      ms: Date.now() - started,
      degraded: true,
      failure: failureKind(error),
      rateLimited: Number(error?.status) === 429,
      error: `${error?.name || 'Error'}: ${error?.message || error}`,
    }
  }
}

async function main() {
  const models = modelsFromArgs()
  if (models.some((model) => !isClaude(model)) && !process.env.GEMINI_API_KEY) {
    console.error('GEMINI_API_KEY is not set. Get a free key at https://aistudio.google.com/apikey, add it to .env, then run: npm run measure')
    process.exit(1)
  }
  if (models.some(isClaude) && !process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set. Add it to .env to measure Claude models.')
    process.exit(1)
  }

  const rows = []
  const liveSearches = []
  const rateLimitStreak = new Map()
  const stopped = new Set()
  console.log(`Measuring ${QUESTIONS.length} questions on ${models.join(', ')}. This takes a few minutes.\n`)

  for (const [index, question] of QUESTIONS.entries()) {
    const normalized = normalizeQuestion(question)
    if (detectCrisis(normalized)) {
      console.log(`#${index + 1} skipped: crisis path, no model call`)
      continue
    }
    const topics = matchTopics(normalized)
    const stored = [...relevantHotlines(topics), ...rankStoredResources(normalized, topics)]
    const literature = await literatureFor(topics)
    if (!literature.cached) liveSearches.push(literature)

    // Alternate which model goes first so neither always gets the warmer connection.
    const order = (index % 2 ? models.slice().reverse() : models).filter((model) => !stopped.has(model))
    for (const model of order) {
      const answer = await askModel(model, question, stored, literature.papers, literature.ms)
      const streak = answer.rateLimited ? (rateLimitStreak.get(model) || 0) + 1 : 0
      rateLimitStreak.set(model, streak)
      if (streak >= 2) {
        stopped.add(model)
        console.log(`${model}: rate limit hit twice in a row, so it is skipped for the remaining questions.`)
      }
      const row = {
        n: index + 1,
        question,
        topics,
        model,
        literatureMs: literature.ms,
        literatureCached: literature.cached,
        papers: literature.papers.length,
        modelMs: answer.ms,
        totalMs: literature.ms + answer.ms,
        degraded: answer.degraded,
        rateLimited: Boolean(answer.rateLimited),
        retried: Boolean(answer.retried),
        failure: answer.failure,
        error: answer.error,
        usage: answer.result.usage,
        answeredBy: answer.result.model,
        cost: cost(model, answer.result.usage),
        note: answer.result.note,
        picks: [...answer.result.stored, ...answer.result.papers].map((pick) => `${pick.title}: ${pick.reason}`),
      }
      rows.push(row)
      console.log(
        `#${row.n} ${model.padEnd(17)} total ${seconds(row.totalMs).padStart(6)}` +
          ` (literature ${row.literatureCached ? 'cached' : seconds(row.literatureMs)}, model ${seconds(row.modelMs)})` +
          `${row.retried ? '  retried after 503' : ''}` +
          `${row.degraded ? `  DEGRADED ${row.error}` : ''}`,
      )
      if (!isClaude(model) && PAUSE_MS > 0) await wait(PAUSE_MS)
    }
  }

  // The first question opens new connections; report it apart from the average, as step 12 asks.
  const summary = models.map((model) => {
    const mine = rows.filter((row) => row.model === model)
    // Rate-limited calls are a free-tier artifact, so they stay out of the times (but count as degraded).
    const warm = mine.filter((row) => row.n !== 1 && !row.rateLimited)
    const total = stats(warm.map((row) => row.totalMs))
    return {
      model,
      requests: mine.length,
      first: mine[0] && !mine[0].rateLimited ? mine[0].totalMs : 0,
      total,
      modelOnly: stats(warm.filter((row) => !row.degraded).map((row) => row.modelMs)),
      under5: warm.filter((row) => row.totalMs <= 5000).length,
      over10: mine.filter((row) => row.totalMs > 10000).length,
      degraded: mine.filter((row) => row.degraded).length,
      cost: mine.reduce((sum, row) => sum + row.cost, 0) / Math.max(mine.length, 1),
      warmCount: warm.length,
    }
  })
  const liveRows = [...new Map(rows.filter((row) => !row.literatureCached).map((row) => [row.n, row])).values()]
  const live = stats(liveRows.map((row) => row.literatureMs))
  const literatureFailures = liveSearches.flatMap((search) => search.failed.map((failure) => failure.source))

  const reasons = summary
    .map((s) => {
      const mine = rows.filter((row) => row.model === s.model)
      const why = countBy(mine.filter((row) => row.degraded).map((row) => row.failure))
      const retried = mine.filter((row) => row.retried).length
      return `- ${s.model}: ${why || 'none'}${retried ? `; ${retried} answered after one retry` : ''}`
    })
    .join('\n')

  const table = [
    '| Model | Average total | p90 | Worst | First request | Model avg | ≤ 5 s | > 10 s | Degraded | Paid-tier cost per request |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...summary.map(
      (s) =>
        `| ${s.model} | ${seconds(s.total.avg)} | ${seconds(s.total.p90)} | ${seconds(s.total.max)} | ${seconds(s.first)} | ` +
        `${seconds(s.modelOnly.avg)} | ${s.under5}/${s.warmCount} | ${s.over10} | ${s.degraded}/${s.requests} | $${s.cost.toFixed(4)} |`,
    ),
  ].join('\n')

  const report = [
    `# Assistant latency measurement (${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
    '',
    `Run from a laptop with scripts/measure-assistant.mjs: ${QUESTIONS.length} questions, one at a time, real Europe PMC, OpenAlex and model APIs.`,
    'Totals cover literature + model. Login, quota and Blobs are not included (about 0.2 s on Netlify).',
    'Averages leave out the first question, which opens new connections, and any rate-limited calls.',
    'Gemini ran on the free tier, so it cost nothing; the last column shows the paid-tier price for the same tokens.',
    ...(stopped.size ? [`Stopped early after repeated rate limits: ${[...stopped].join(', ')}.`] : []),
    '',
    table,
    '',
    `Live literature searches: ${liveRows.length} of ${QUESTIONS.length} questions, average ${seconds(live.avg)}, worst ${seconds(live.max)}. The rest reused a cached topic pair.`,
    `Literature index failures: ${countBy(literatureFailures) || 'none'}.`,
    '',
    'Why requests fell back to the plain ranking:',
    reasons,
    '',
    '## Answers',
    '',
    ...rows.flatMap((row) => [
      `### #${row.n} ${row.model}: ${row.question}`,
      '',
      `Topics: ${row.topics.join(', ') || 'none'} · total ${seconds(row.totalMs)} · model ${seconds(row.modelMs)}` +
        `${row.usage ? ` · ${row.usage.input} in / ${row.usage.output} out tokens` : ''}` +
        `${row.answeredBy && row.answeredBy !== row.model ? ` · answered by ${row.answeredBy}` : ''}` +
        `${row.degraded ? ` · DEGRADED (${row.error})` : ''}`,
      '',
      `> ${row.note}`,
      '',
      ...row.picks.map((pick) => `- ${pick}`),
      '',
    ]),
  ].join('\n')

  await writeFile('assistant-latency-results.md', report)
  console.log(`\n${table}\n`)
  console.log(`Why requests fell back:\n${reasons}`)
  console.log(`Literature index failures: ${countBy(literatureFailures) || 'none'}\n`)
  console.log('Every answer is in assistant-latency-results.md (not committed). Compare the two models there.')
}

await main()
