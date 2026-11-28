// Roadmap step 12: measure the assistant's real latency and cost without Netlify.
//
// Sends 20 sample questions through the same steps as netlify/functions/assistant.mjs
// (topics -> catalog -> literature -> Claude) against the real Europe PMC, OpenAlex,
// and Claude APIs, one question at a time, for each model. Login, the daily quota,
// and Blobs are skipped; on Netlify they add about 0.2 s (see the latency budget in the design notes).
//
// Usage (from the repo root, with ANTHROPIC_API_KEY in .env):
//   npm run measure
//   npm run measure -- claude-haiku-5-5            (one model only)
//
// Prints a summary table and writes every answer to assistant-latency-results.md
// (git-ignored) so the two models' picks can be compared for quality.
import { writeFile } from 'node:fs/promises'
import { fallbackRanking, rankWithClaude } from '../netlify/lib/assistant/recommend.mjs'
import {
  detectCrisis,
  matchTopics,
  normalizeQuestion,
  rankStoredResources,
  relevantHotlines,
} from '../netlify/lib/assistant/retrieval.mjs'
import { buildLiteratureQuery, searchLiterature } from '../netlify/lib/assistant/scholarly.mjs'

// Same limits as the endpoint.
const TOTAL_BUDGET_MS = 9000
const LITERATURE_TIMEOUT_MS = 2500
const MODEL_TIMEOUT_MS = 6000

// USD per million tokens (input, output), Anthropic API list prices.
const PRICES = {
  'claude-opus-5-5': [4, 20],
  'claude-haiku-5-5': [0.1, 0.5],
}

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
  return models.length ? models : Object.keys(PRICES)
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
  if (literatureCache.has(query.key)) return { papers: literatureCache.get(query.key), ms: 0, cached: true }
  const started = Date.now()
  const papers = await searchLiterature(query, LITERATURE_TIMEOUT_MS)
  if (papers.length) literatureCache.set(query.key, papers)
  return { papers, ms: Date.now() - started, cached: false }
}

async function askModel(model, question, stored, papers, literatureMs) {
  const started = Date.now()
  const window = Math.min(MODEL_TIMEOUT_MS, TOTAL_BUDGET_MS - literatureMs)
  try {
    const result = await rankWithClaude({ question, stored, papers, timeoutMs: window, model })
    return { result, ms: Date.now() - started, degraded: false }
  } catch (error) {
    return {
      result: fallbackRanking({ stored, papers }),
      ms: Date.now() - started,
      degraded: true,
      error: `${error?.name || 'Error'}: ${error?.message || error}`,
    }
  }
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.error('ANTHROPIC_API_KEY is not set. Add it to .env, then run: npm run measure')
    process.exit(1)
  }

  const models = modelsFromArgs()
  const rows = []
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

    // Alternate which model goes first so neither always gets the warmer connection.
    const order = index % 2 ? models.slice().reverse() : models
    for (const model of order) {
      const answer = await askModel(model, question, stored, literature.papers, literature.ms)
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
          `${row.degraded ? `  DEGRADED ${row.error}` : ''}`,
      )
    }
  }

  // The first question opens new connections; report it apart from the average, as step 12 asks.
  const summary = models.map((model) => {
    const mine = rows.filter((row) => row.model === model)
    const warm = mine.filter((row) => row.n !== 1)
    const total = stats(warm.map((row) => row.totalMs))
    return {
      model,
      requests: mine.length,
      first: mine[0] ? mine[0].totalMs : 0,
      total,
      modelOnly: stats(warm.filter((row) => !row.degraded).map((row) => row.modelMs)),
      under5: warm.filter((row) => row.totalMs <= 5000).length,
      over10: mine.filter((row) => row.totalMs > 10000).length,
      degraded: mine.filter((row) => row.degraded).length,
      cost: mine.reduce((sum, row) => sum + row.cost, 0) / Math.max(mine.length, 1),
      warmCount: warm.length,
    }
  })
  const live = stats(rows.filter((row) => !row.literatureCached).map((row) => row.literatureMs))

  const table = [
    '| Model | Average total | p90 | Worst | First request | Model avg | ≤ 5 s | > 10 s | Degraded | Cost per request |',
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
    `Run from a laptop with scripts/measure-assistant.mjs: ${QUESTIONS.length} questions, one at a time, real Europe PMC, OpenAlex and Claude APIs.`,
    'Totals cover literature + model. Login, quota and Blobs are not included (about 0.2 s on Netlify).',
    'Averages leave out the first question, which opens new connections.',
    '',
    table,
    '',
    `Live literature searches: ${rows.filter((row) => !row.literatureCached).length / models.length} of ${QUESTIONS.length} questions, average ${seconds(live.avg)}, worst ${seconds(live.max)}. The rest reused a cached topic pair.`,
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
  console.log('Every answer is in assistant-latency-results.md (not committed). Compare the two models there.')
}

await main()
