/**
 * Functional smoke test for the Host half, without a running Harness.
 *
 * It mounts the plugin on a stand-in Cordis context and drives the same settings
 * route and tool the browser and the agent use. It touches the network only to
 * a closed local port, so it stays offline and fast.
 *
 *   ELECTRON_RUN_AS_NODE=1 "<DSH_NODE_EXECUTABLE>" tests/smoke.mjs
 */
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const home = mkdtempSync(path.join(tmpdir(), 'csddsb-home-'))
process.env.DSH_HOME = home

const mod = await import(new URL('../index.js', import.meta.url).href)
const { normalizeGitUrl, parseProgressLine, describeGitFailure } = await import(new URL('../lib/git-bundled.mjs', import.meta.url).href)
const { readLocalGitRevision } = await import(new URL('../lib/local-git.mjs', import.meta.url).href)
const { directorySize } = await import(new URL('../lib/fs-utils.mjs', import.meta.url).href)

const records = new Map()
const tools = new Map()
const routes = new Map()

const credentials = {
  async readRecord(key) {
    return records.get(key)
  },
  async modifyRecord(key, mutate) {
    const next = await mutate(records.get(key))
    if (next !== undefined) records.set(key, next)
    return records.get(key)
  },
  async deleteRecord(key) {
    records.delete(key)
  },
}

function makeCtx() {
  const ctx = {
    get(name) {
      if (name === 'credentials') return credentials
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
            return () => {
              routes.delete(spec.path)
            }
          },
        },
      })
      return () => {}
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
  }
  return ctx
}

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log('  ok  ', label)
  else {
    failures += 1
    console.log('  FAIL', label, detail === undefined ? '' : JSON.stringify(detail))
  }
}

/**
 * Drive the settings route the way the web server does: a Node request stream and
 * a response that captures what the handler writes.
 */
async function rpc(method, args = {}) {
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
  await routes.get('/csdd-repositories').handler(request, response)
  return { status: captured.status, body: captured.body === '' ? {} : JSON.parse(captured.body) }
}

mod.apply(makeCtx())

console.log('wiring')
check('route registered', routes.has('/csdd-repositories'))
check('run-window route registered', routes.has('/csdd-run'))
check('tool registered', tools.has('csdd_repositories_prepare'), [...tools.keys()])

console.log('url normalization')
check('adds .git', normalizeGitUrl('https://h/team/repo') === 'https://h/team/repo.git', normalizeGitUrl('https://h/team/repo'))
check('keeps .git', normalizeGitUrl('https://h/team/repo.git') === 'https://h/team/repo.git')
check('drops trailing slash', normalizeGitUrl('https://h/team/repo/') === 'https://h/team/repo.git')
check('empty stays empty', normalizeGitUrl('') === '')

console.log('state')
const state = await rpc('state')
check('state ok', state.body.ok === true, state.body)
check('engine is bundled by default', state.body.value.git.engine === 'bundled', state.body.value.git.engine)
check('bundled engine available', state.body.value.git.bundled.available === true, state.body.value.git.bundled)
check('no repositories yet', state.body.value.repositories.length === 0)
check('credential not configured', state.body.value.credential.configured === false)

console.log('create a repository with an unreachable Git host')
const saved = await rpc('saveRepository', {
  repository: {
    name: 'ТМС',
    role: 'code',
    git: { enabled: true, url: 'http://127.0.0.1:9/team/tms-domain', branch: 'master' },
    local: { enabled: false, path: '' },
  },
})
check('repository saved', saved.body.ok === true, saved.body)
const id = saved.body.value.id

console.log('validation')
check('empty name rejected', (await rpc('saveRepository', { repository: { name: '', role: 'code', git: { enabled: true, url: 'https://x.example/r' } } })).body.ok === false)
check('both disabled rejected', (await rpc('saveRepository', { repository: { name: 'X', role: 'code', git: { enabled: false }, local: { enabled: false } } })).body.ok === false)
check('non-http url rejected', (await rpc('saveRepository', { repository: { name: 'X', role: 'code', git: { enabled: true, url: 'git@host:repo.git' } } })).body.ok === false)

console.log('availability check is a network check, not a download')
const checked = await rpc('checkRepository', { id })
check('check ran', checked.body.ok === true, checked.body)
check('unreachable host reported', checked.body.value.status === 'error', checked.body.value)
check('reason is actionable', /VPN|недоступен|не найден|отказ/i.test(checked.body.value.problem), checked.body.value.problem)

console.log('editing a card keeps its last check result')
await rpc('saveRepository', {
  repository: {
    id,
    name: 'ТМС',
    git: { enabled: true, url: 'http://127.0.0.1:9/team/tms-domain', branch: 'master' },
    local: { enabled: false, path: '' },
  },
})
const afterEdit = (await rpc('state')).body.value.repositories[0]
check('status survives an edit', afterEdit.git.status === 'error', afterEdit.git)
check('error text survives an edit', afterEdit.git.lastError.length > 0, afterEdit.git)
check('check time survives an edit', afterEdit.git.lastCheckedAt !== '')
const changedBranch = await rpc('saveRepository', {
  repository: {
    id,
    name: 'ТМС',
    git: { enabled: true, url: 'http://127.0.0.1:9/team/tms-domain', branch: 'release' },
    local: { enabled: false, path: '' },
  },
})
check('another branch drops the stale result', changedBranch.body.value.git.status === 'unknown', changedBranch.body.value.git)

console.log('a local folder never replaces an unavailable Git repository')
const localDir = path.join(home, 'local-tms')
mkdirSync(localDir, { recursive: true })
await rpc('saveRepository', {
  repository: {
    id,
    name: 'ТМС',
    role: 'code',
    git: { enabled: true, url: 'http://127.0.0.1:9/team/tms-domain', branch: 'master' },
    local: { enabled: true, path: localDir },
  },
})
const blocked = await rpc('prepare', {})
check('run blocked', blocked.body.value.ok === false, blocked.body.value.ok)
check('blocked even though the folder exists', blocked.body.value.sources.length === 0, blocked.body.value.sources)
check('problem names the repository', blocked.body.value.problems.some((problem) => problem.name === 'ТМС'), blocked.body.value.problems)

console.log('local-only repository')
await rpc('toggle', { id, target: 'git', enabled: false })
const localOnly = await rpc('prepare', {})
check('local-only prepares', localOnly.body.value.ok === true, localOnly.body.value)
check('source is local', localOnly.body.value.sources[0]?.source === 'local', localOnly.body.value.sources)
check('path resolved', localOnly.body.value.sources[0]?.path === localDir)

console.log('toggles keep settings')
await rpc('toggle', { id, target: 'git', enabled: true })
const restored = await rpc('state')
check('url survived', restored.body.value.repositories[0].git.url.includes('tms-domain'))
check('branch survived', restored.body.value.repositories[0].git.branch === 'master')

console.log('one exclusive source per card')
const toLocal = await rpc('setSource', { id, source: 'local' })
check('switched to the own folder', toLocal.body.ok === true && toLocal.body.value.local.enabled === true, toLocal.body)
check('git switched off', toLocal.body.value.git.enabled === false, toLocal.body.value.git)
check('git url kept while off', toLocal.body.value.git.url.includes('tms-domain'))
const toGit = await rpc('setSource', { id, source: 'git' })
check('switched back to Git', toGit.body.value.git.enabled === true && toGit.body.value.local.enabled === false, toGit.body.value)
check('own folder path kept while off', toGit.body.value.local.path === localDir)
check('card carries a cache path field', typeof toGit.body.value.git.cachePath === 'string', toGit.body.value.git)
check('unknown source falls back to Git', (await rpc('setSource', { id, source: 'nope' })).body.value.git.enabled === true)
check('unknown id fails cleanly', (await rpc('setSource', { id: 'nope', source: 'git' })).body.ok === false)

console.log('the role field is gone from the page, old roles survive')
await rpc('saveRepository', {
  repository: {
    id,
    name: 'ТМС',
    role: 'base-adr',
    git: { enabled: true, url: 'http://127.0.0.1:9/team/tms-domain', branch: 'master' },
    local: { enabled: false, path: localDir },
  },
})
await rpc('saveRepository', {
  repository: {
    id,
    name: 'ТМС',
    git: { enabled: true, url: 'http://127.0.0.1:9/team/tms-domain', branch: 'master' },
    local: { enabled: false, path: localDir },
  },
})
check('role kept when the save omits it', (await rpc('state')).body.value.repositories[0].role === 'base-adr')

console.log('local revision without any git client')
const fakeRepo = path.join(home, 'fake-repo')
mkdirSync(path.join(fakeRepo, '.git', 'refs', 'heads'), { recursive: true })
writeFileSync(path.join(fakeRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n')
writeFileSync(path.join(fakeRepo, '.git', 'refs', 'heads', 'main'), `${'a'.repeat(40)}\n`)
check('loose ref read', (await readLocalGitRevision(fakeRepo)) === 'a'.repeat(40))
const packedRepo = path.join(home, 'packed-repo')
mkdirSync(path.join(packedRepo, '.git'), { recursive: true })
writeFileSync(path.join(packedRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n')
writeFileSync(path.join(packedRepo, '.git', 'packed-refs'), `# pack-refs\n${'b'.repeat(40)} refs/heads/main\n`)
check('packed ref read', (await readLocalGitRevision(packedRepo)) === 'b'.repeat(40))
check('not a repository returns empty', (await readLocalGitRevision(home)) === '')

console.log('credentials')
await rpc('saveCredentials', { username: 'user', password: 'secret-value-123' })
const afterCred = await rpc('state')
check('configured', afterCred.body.value.credential.configured === true)
check('password never leaves the Host', !JSON.stringify(afterCred.body).includes('secret-value-123'))
await rpc('clearCredentials', {})
check('cleared', (await rpc('state')).body.value.credential.configured === false)

console.log('sync interval, progress and folder size')
const savedSync = await rpc('saveGitSettings', {
  engine: 'bundled',
  server: 'https://git.sbertroika.ru',
  cacheDir: path.join(home, 'cache'),
  exclusions: ['node_modules'],
  syncMinutes: 1,
})
check('sync interval saved', savedSync.body.ok === true && savedSync.body.value.git.syncMinutes === 1, savedSync.body)
const oddSync = await rpc('saveGitSettings', {
  engine: 'bundled',
  server: 'https://git.sbertroika.ru',
  cacheDir: path.join(home, 'cache'),
  exclusions: ['node_modules'],
  syncMinutes: 7,
})
check('unknown interval falls back to the default', oddSync.body.value.git.syncMinutes === 5, oddSync.body.value.git)
const progress = await rpc('progress', {})
check('progress lists tasks', Array.isArray(progress.body.value.tasks), progress.body.value)
check('progress carries the interval', progress.body.value.syncMinutes === 5, progress.body.value)

const sizedDir = path.join(home, 'sized')
mkdirSync(path.join(sizedDir, 'nested'), { recursive: true })
writeFileSync(path.join(sizedDir, 'a.txt'), 'x'.repeat(1200))
writeFileSync(path.join(sizedDir, 'nested', 'b.txt'), 'y'.repeat(800))
const measured = await directorySize(sizedDir)
check('folder size counts every file', measured.bytes === 2000 && measured.files === 2, measured)
check('missing folder measures as zero', (await directorySize(path.join(home, 'absent'))).bytes === 0)

const parsedLine = parseProgressLine('Receiving objects:  47% (123/456), 12.34 MiB | 1.20 MiB/s')
check(
  'progress line gives bytes and speed',
  parsedLine !== undefined && parsedLine.bytes === Math.round(12.34 * 1024 * 1024) && parsedLine.speed === Math.round(1.2 * 1024 * 1024),
  parsedLine,
)
check('progress line without sizes is ignored', parseProgressLine('remote: Counting objects: 5% (1/20)') === undefined)
const writeFailure = Object.assign(new Error("ENOENT: no such file or directory, open 'C:\\x\\y.kt'"), { code: 'ENOENT' })
check('a write failure is explained to the user', /свободное место|записать/i.test(describeGitFailure(writeFailure)), describeGitFailure(writeFailure))

console.log('tool surface')
const tool = tools.get('csdd_repositories_prepare')
// The tool belongs to a session now: with no choice saved, it prepares every
// enabled card, as it did before the run window existed.
const toolResult = await tool.execute({ refresh: true }, { agent: { session: { id: 'session-smoke-1' } } })
check('tool keys', Object.keys(toolResult).sort().join(',') === 'mode,ok,problems,sources,summary')
check('tool summary is text', typeof toolResult.summary === 'string' && toolResult.summary.length > 0)
check('tool render is a text block', tool.output.render({}, toolResult)[0]?.type === 'text')
check('tool blocks the run here', toolResult.ok === false, toolResult)
check('tool reports the settings mode', toolResult.mode === 'settings', toolResult.mode)

console.log('settings file')
const settingsPath = path.join(home, 'csdd-repositories.json')
check('written', existsSync(settingsPath))
const raw = readFileSync(settingsPath, 'utf8')
check('keeps the repository', raw.includes('tms-domain'))
check('keeps no password', !raw.includes('secret-value-123'))
check('uses settings version 2', JSON.parse(raw).version === 2)

check('unknown method fails cleanly', (await rpc('nope', {})).body.ok === false)

rmSync(home, { recursive: true, force: true })
console.log(failures === 0 ? 'ALL CHECKS PASSED' : `FAILURES: ${failures}`)
process.exit(failures === 0 ? 0 : 1)
