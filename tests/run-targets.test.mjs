/**
 * Verification for the per-session repository choice of the CSDD analyst: the
 * `csdd-run-targets.json` store, the `/csdd-run` window route and the branch of
 * `csdd_repositories_prepare` that prepares only the chosen cards.
 *
 * Runs offline against a temporary DSH_HOME with local folders only.
 *
 *   ELECTRON_RUN_AS_NODE=1 "<DSH_NODE_EXECUTABLE>" tests/run-targets.test.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const home = mkdtempSync(path.join(tmpdir(), 'csddrun-home-'))
process.env.DSH_HOME = home

const mod = await import(new URL('../index.js', import.meta.url).href)

const failures = []
function check(name, condition, detail) {
  if (condition) {
    console.log(`ok   ${name}`)
  } else {
    failures.push(`${name}${detail === undefined ? '' : ` — ${detail}`}`)
    console.log(`FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}
async function rejects(name, action, fragment) {
  try {
    await action()
    check(name, false, 'no error thrown')
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
    check(name, message.includes(fragment), message)
  }
}

// 1. Store: the document this plugin owns and nothing else.
const store = mod.createRunTargetStore()
check('store: missing file reads as an empty document', Object.keys((await store.read()).sessions).length === 0)
await store.mutate((document) => ({
  ...document,
  sessions: { 'session-aaaa': { repos: ['Первая'], manual: false, updatedAt: '2026-12-14T10:00:00.000Z' } },
}))
const second = await store.mutate((document) => ({
  ...document,
  sessions: { ...document.sessions, 'session-bbbb': { repos: ['Вторая'], manual: true, updatedAt: '2026-12-14T11:00:00.000Z' } },
}))
check('store: two sessions are isolated', Object.keys(second.sessions).sort().join(',') === 'session-aaaa,session-bbbb', JSON.stringify(second.sessions))
check('store: the first session is not overwritten', second.sessions['session-aaaa'].repos[0] === 'Первая')
check('store: manual is kept per session', second.sessions['session-bbbb'].manual === true)

const targetsPath = path.join(home, 'csdd-run-targets.json')
check('store: file written next to the settings file', existsSync(targetsPath))
const rawFile = JSON.parse(readFileSync(targetsPath, 'utf8'))
check('store: written document is versioned JSON', rawFile.version === 1 && rawFile.sessions['session-aaaa'] !== undefined)

// 2. A damaged file must not take the window down.
writeFileSync(targetsPath, '{ broken', 'utf8')
check('store: damaged file recovers to an empty document', Object.keys((await store.read()).sessions).length === 0)

// 3. Normalization: names only, no duplicates, no empty values, boolean manual.
const normalized = mod.normalizeRunTargets({ sessions: { s1: { repos: ['A', 'A', ' ', null], manual: 1 } } })
check('normalize: duplicates and empty names dropped', normalized.sessions.s1.repos.join(',') === 'A', JSON.stringify(normalized.sessions.s1))
check('normalize: manual is a boolean', normalized.sessions.s1.manual === true)
check('normalize: a damaged document yields an empty store', Object.keys(mod.normalizeRunTargets(null).sessions).length === 0)

// 4. Overflow: the oldest session by updatedAt goes first.
const many = {}
for (let index = 0; index < 55; index += 1) {
  const stamp = new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString()
  many[`session-${String(index).padStart(4, '0')}`] = { repos: [], manual: false, updatedAt: stamp }
}
const trimmed = await store.mutate((document) => ({ ...document, sessions: many }))
check('store: at most 50 sessions kept', Object.keys(trimmed.sessions).length === 50, String(Object.keys(trimmed.sessions).length))
check('store: the newest session survives', trimmed.sessions['session-0054'] !== undefined)
check('store: the oldest session is dropped', trimmed.sessions['session-0000'] === undefined)

// 5. The settings file the window reads: three cards, one without a source.
const localDir = path.join(home, 'repos', 'first')
mkdirSync(localDir, { recursive: true })
const settings = {
  version: 2,
  git: { engine: 'bundled', server: 'https://git.example', cacheDir: path.join(home, 'cache'), exclusions: ['node_modules'] },
  repositories: [
    {
      id: 'card-first',
      name: 'Первая',
      role: 'code',
      git: { enabled: false, url: '', branch: '', status: 'disabled' },
      local: { enabled: true, path: localDir, status: 'ok' },
    },
    {
      id: 'card-second',
      name: 'Вторая',
      role: 'base-adr',
      git: { enabled: true, url: 'http://user:secret@127.0.0.1:9/team/second', branch: 'main', status: 'unknown' },
      local: { enabled: false, path: '', status: 'disabled' },
    },
    {
      id: 'card-off',
      name: 'Третья',
      role: 'prior-art',
      git: { enabled: false, url: '', branch: '', status: 'disabled' },
      local: { enabled: false, path: '', status: 'disabled' },
    },
  ],
}
writeFileSync(path.join(home, 'csdd-repositories.json'), JSON.stringify(settings, null, 2), 'utf8')

// 6. Mount the plugin on a stand-in context, as the Harness does.
const tools = new Map()
const routes = new Map()
let tool = null
function makeCtx() {
  const ctx = {
    get() {
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    inject(_deps, callback) {
      callback({
        effect: ctx.effect,
        get: ctx.get,
        webServer: {
          register(spec) {
            routes.set(spec.path, spec)
            return () => routes.delete(spec.path)
          },
        },
      })
      return () => {}
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        if (definition.name === 'csdd_repositories_prepare') tool = definition
        return () => tools.delete(definition.name)
      },
    },
  }
  return ctx
}
mod.apply(makeCtx())

/** Drive one POST route the way the web server does. */
async function rpc(routePath, method, args = {}) {
  const body = Buffer.from(JSON.stringify({ method, args }), 'utf8')
  const request = Readable.from([body])
  request.method = 'POST'
  request.headers = { 'content-type': 'application/json' }
  const captured = { status: 0, body: '', headersSent: false, writableEnded: false }
  const response = {
    set headersSent(value) {
      captured.headersSent = value
    },
    get headersSent() {
      return captured.headersSent
    },
    set writableEnded(value) {
      captured.writableEnded = value
    },
    get writableEnded() {
      return captured.writableEnded
    },
    setHeader() {},
    writeHead(status) {
      captured.status = status
      captured.headersSent = true
    },
    end(chunk) {
      captured.body = chunk ? Buffer.from(chunk).toString('utf8') : ''
      captured.writableEnded = true
    },
  }
  await routes.get(routePath).handler(request, response)
  return { status: captured.status, body: captured.body === '' ? {} : JSON.parse(captured.body) }
}
const runRpc = (method, args) => rpc('/csdd-run', method, args)
const sessionId = 'session-window-1'

// 7. `state`: every card, including the one that cannot be chosen.
check('route: /csdd-run is registered', routes.has('/csdd-run'))
const state = await runRpc('state', { sessionId })
check('state: ok', state.body.ok === true, JSON.stringify(state.body))
const value = state.body.value
check('state: preset reported', value.presetId === 'csdd-analyst-v7', value.presetId)
check('state: three cards', value.cards.length === 3, String(value.cards.length))
const first = value.cards.find((card) => card.name === 'Первая')
const gitCard = value.cards.find((card) => card.name === 'Вторая')
const off = value.cards.find((card) => card.name === 'Третья')
check('state: a local card is enabled', first.enabled === true && first.source === 'local' && first.path === localDir, JSON.stringify(first))
check('state: a git card carries its branch', gitCard.enabled === true && gitCard.source === 'git' && gitCard.branch === 'main', JSON.stringify(gitCard))
check('state: credentials stripped from the visible url', !gitCard.detail.includes('secret'), gitCard.detail)
check('state: a card without a source is listed but not selectable', off.enabled === false && off.source === 'none', JSON.stringify(off))
check('state: nothing selected yet', value.selected.length === 0 && value.manual === false, JSON.stringify(value.selected))
check('state: both files reported', value.files.settings.endsWith('csdd-repositories.json') && value.files.targets.endsWith('csdd-run-targets.json'), JSON.stringify(value.files))

// 8. `save`: the window's names are validated against the current cards.
const saved = await runRpc('save', { sessionId, repos: ['Первая'], manual: false })
check('save: known selection accepted', saved.body.ok === true && saved.body.value.selected.join(',') === 'Первая', JSON.stringify(saved.body))
check('save: save stamps the session', saved.body.value.sessionId === sessionId && saved.body.value.updatedAt !== '')
const afterSave = await runRpc('state', { sessionId })
check('state: saved selection is read back', afterSave.body.value.selected.join(',') === 'Первая')
const unknown = await runRpc('save', { sessionId, repos: ['Исчезла'], manual: false })
check('save: unknown name refused', unknown.body.ok === false && unknown.body.error.message.includes('не найден'), JSON.stringify(unknown.body))
const disabled = await runRpc('save', { sessionId, repos: ['Третья'], manual: false })
check('save: card without a source refused', disabled.body.ok === false && disabled.body.error.message.includes('не включён'), JSON.stringify(disabled.body))
const duplicate = await runRpc('save', { sessionId, repos: ['Первая', 'Первая'], manual: false })
check('save: duplicate refused', duplicate.body.ok === false && duplicate.body.error.message.includes('дважды'), JSON.stringify(duplicate.body))
const emptyName = await runRpc('save', { sessionId, repos: [''], manual: false })
check('save: empty name refused', emptyName.body.ok === false && emptyName.body.error.message.includes('имя'), JSON.stringify(emptyName.body))
const noSession = await runRpc('save', { repos: [] })
check('save: a missing session is refused', noSession.body.ok === false && noSession.body.error.message.includes('сессия'), JSON.stringify(noSession.body))
const manual = await runRpc('save', { sessionId, repos: [], manual: true })
check('save: manual mode saved without a selection', manual.body.ok === true && manual.body.value.manual === true && manual.body.value.selected.length === 0, JSON.stringify(manual.body))

// 9. `clear`: the session's record is gone, the other sessions are untouched.
await runRpc('save', { sessionId: 'session-window-2', repos: ['Первая'], manual: false })
const cleared = await runRpc('clear', { sessionId })
check('clear: ok', cleared.body.ok === true && cleared.body.value.cleared === true, JSON.stringify(cleared.body))
const afterClear = await runRpc('state', { sessionId })
check('clear: selection gone', afterClear.body.value.selected.length === 0 && afterClear.body.value.manual === false)
check('clear: other sessions kept', (await runRpc('state', { sessionId: 'session-window-2' })).body.value.selected.join(',') === 'Первая')

// 10. The route keeps the settings route's protection.
const getRequest = Readable.from([])
getRequest.method = 'GET'
getRequest.headers = {}
const notPost = { status: 0, body: '', headersSent: false, writableEnded: false }
const notPostResponse = {
  set headersSent(value) {
    notPost.headersSent = value
  },
  get headersSent() {
    return notPost.headersSent
  },
  set writableEnded(value) {
    notPost.writableEnded = value
  },
  get writableEnded() {
    return notPost.writableEnded
  },
  setHeader() {},
  writeHead(status) {
    notPost.status = status
    notPost.headersSent = true
  },
  end(chunk) {
    notPost.body = chunk ? Buffer.from(chunk).toString('utf8') : ''
    notPost.writableEnded = true
  },
}
await routes.get('/csdd-run').handler(getRequest, notPostResponse)
check('route: a non-POST request gets 405', notPost.status === 405, String(notPost.status))
check('route: unknown method fails cleanly', (await runRpc('nope', { sessionId })).body.ok === false)

// 11. `csdd_repositories_prepare` follows the session's choice.
const session = { agent: { session: { id: 'session-tool-1' } } }
const toolStore = mod.createRunTargetStore()
const toolRpc = (repos, manual) =>
  toolStore.mutate((document) => ({
    ...document,
    sessions: { ...document.sessions, 'session-tool-1': { repos, manual, updatedAt: new Date().toISOString() } },
  }))

check('tool: registered', tool !== null)

await toolRpc(['Первая'], false)
const oneOfMany = await tool.execute({ refresh: true }, session)
check('tool: only the chosen repository is prepared', oneOfMany.ok === true && oneOfMany.sources.map((entry) => entry.name).join(',') === 'Первая', JSON.stringify(oneOfMany))
check('tool: settings mode reported', oneOfMany.mode === 'settings', oneOfMany.mode)
check('tool: unchosen repository is not touched', oneOfMany.problems.length === 0, JSON.stringify(oneOfMany.problems))

await toolRpc(['Исчезла'], false)
const missing = await tool.execute({ refresh: true }, session)
check('tool: a vanished card blocks the run', missing.ok === false, String(missing.ok))
check('tool: the vanished card is named', missing.problems[0]?.name === 'Исчезла', JSON.stringify(missing.problems))
check('tool: nothing is prepared for a vanished card', missing.sources.length === 0, JSON.stringify(missing.sources))

await toolRpc(['Третья'], false)
const noSource = await tool.execute({ refresh: true }, session)
check('tool: a chosen card without a source blocks the run', noSource.ok === false && noSource.problems[0]?.name === 'Третья', JSON.stringify(noSource.problems))

await toolRpc([], true)
const manualRun = await tool.execute({ refresh: true }, session)
check('tool: manual mode prepares nothing', manualRun.ok === true && manualRun.sources.length === 0 && manualRun.problems.length === 0, JSON.stringify(manualRun))
check('tool: manual mode is reported', manualRun.mode === 'manual' && manualRun.summary.includes('Ручной режим'), manualRun.summary)

await toolStore.mutate((document) => ({ ...document, sessions: {} }))
const untouched = await tool.execute({ refresh: true }, session)
check('tool: a session without a record keeps the old behaviour', untouched.mode === 'settings' && untouched.sources.some((entry) => entry.name === 'Первая'), JSON.stringify(untouched))

await rejects('tool: a call outside an agent session is refused', () => tool.execute({}, {}), 'только из сессии агента')

console.log('')
if (failures.length === 0) {
  console.log('ALL CHECKS PASSED')
} else {
  console.log(`FAILURES (${failures.length}):`)
  for (const failure of failures) console.log(`- ${failure}`)
  process.exitCode = 1
}
