/**
 * Host half of the SberTroika plugin for the CSDD analyst.
 *
 * One bundle carries the settings page, the repository service and the v7 agent
 * preset: install it once and Git works with no `git.exe` on the machine.
 *
 * Rules this file keeps:
 *  - one card is one logical repository; Git and a local folder may both be on;
 *  - when both are on, Git wins; a local folder is never a fallback;
 *  - an unavailable enabled Git repository blocks a run, and nothing is
 *    disabled or switched on the user's behalf;
 *  - the password lives in the credential store only — never in the settings
 *    file, a command line, a log or a tool result.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile, rename, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { listRemoteBranches, normalizeGitUrl, syncRepository } from './lib/git-bundled.mjs'
import {
  detectSystemGit,
  listBranchesSystem,
  syncRepositorySystem,
} from './lib/git-system.mjs'
import { readLocalGitRevision } from './lib/local-git.mjs'
import { directorySize } from './lib/fs-utils.mjs'

const ROUTE_PATH = '/csdd-repositories'
// The window above the composer keeps its own per-session choice: a route, a
// store file and the preset id it belongs to. The settings page owns the cards;
// this plugin never edits them from here.
const RUN_TARGETS_ROUTE = '/csdd-run'
const RUN_TARGETS_FILE = 'csdd-run-targets.json'
const RUN_TARGETS_LIMIT = 50
const PRESET_ID = 'csdd-analyst-v7'
const MANUAL_SUMMARY =
  'Ручной режим: репозитории задаёт человек в чате. Спроси Git URL или локальные пути и работай по ним; ' +
  'подготовку не вызывай'
const RECORD_KEY = 'dsh-csdd-sbertroika-v6/git' // сохранён от v6: под этим ключом лежат уже сохранённые учётные данные и карточки
const DEFAULT_SERVER = 'https://git.sbertroika.ru'
const ROLES = ['code', 'base-adr', 'prior-art']
const ENGINES = ['bundled', 'system']
const DEFAULT_EXCLUSIONS = ['node_modules']
const SYNC_MINUTES = [0, 1, 5, 10]
const DEFAULT_SYNC_MINUTES = 5
const SCHEDULER_TICK_MS = 30000
const CHECK_EVERY_MS = 60000
const SIZE_REFRESH_MS = 5 * 60 * 1000

/** The harness home this profile belongs to. */
function harnessHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/** The settings file owned by this plugin. */
function settingsFile() {
  return path.join(harnessHome(), 'csdd-repositories.json')
}

/** A stable cache key for one remote and branch. */
function cacheKey(url, branch) {
  return crypto.createHash('sha1').update(`${url}#${branch ?? ''}`).digest('hex').slice(0, 12)
}

/** A directory-safe name for one repository card. */
function repoDirName(repository) {
  return String(repository.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
}

/** Strip userinfo that a URL may carry, for any visible copy. */
export function publicUrl(url) {
  const text = String(url ?? '').trim()
  if (text === '') return ''
  try {
    const parsed = new URL(text)
    parsed.username = ''
    parsed.password = ''
    return parsed.toString()
  } catch {
    return text.replace(/\/\/[^/@\s]*@/g, '//')
  }
}

/** Replace known secrets and any userinfo in text a user may see. */
function sanitize(text, secrets = []) {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 3) out = out.split(secret).join('***')
  }
  return out.replace(/\/\/[^/@\s]*@/g, '//')
}

/** The settings document, created on first read. */
function emptySettings() {
  return {
    version: 2,
    git: {
      engine: 'bundled',
      executable: 'git',
      server: DEFAULT_SERVER,
      cacheDir: path.join(harnessHome(), 'csdd-repositories', 'cache'),
      exclusions: [...DEFAULT_EXCLUSIONS],
      syncMinutes: DEFAULT_SYNC_MINUTES,
    },
    repositories: [],
  }
}

/** Normalize one repository row from untrusted input. */
function normalizeRepository(input, previous) {
  const source = input && typeof input === 'object' ? input : {}
  const prior = previous && typeof previous === 'object' ? previous : {}
  const gitIn = source.git && typeof source.git === 'object' ? source.git : prior.git ?? {}
  const localIn = source.local && typeof source.local === 'object' ? source.local : prior.local ?? {}
  const name = String(source.name ?? prior.name ?? '').trim()
  if (name === '') throw new Error('Укажите название репозитория')
  if (name.length > 120) throw new Error('Название длиннее 120 символов')
  const role = String(source.role ?? prior.role ?? 'code').trim()
  if (!ROLES.includes(role)) throw new Error(`Неизвестная роль: ${role}`)
  const priorGit = prior.git && typeof prior.git === 'object' ? prior.git : {}
  const priorLocal = prior.local && typeof prior.local === 'object' ? prior.local : {}
  const nextUrl = String(gitIn.url ?? '').trim()
  const nextBranch = String(gitIn.branch ?? '').trim()
  const nextPath = String(localIn.path ?? priorLocal.path ?? '').trim()
  const gitTargetChanged = (priorGit.url !== undefined && String(priorGit.url).trim() !== nextUrl) || (priorGit.branch !== undefined && String(priorGit.branch).trim() !== nextBranch)
  const localTargetChanged = priorLocal.path !== undefined && String(priorLocal.path).trim() !== nextPath
  /** Keep the last check outcome while the source itself is unchanged. */
  const kept = (input, previousTarget, changed, key, fallback) =>
    String(input[key] ?? (changed ? fallback : previousTarget[key] ?? fallback))
  const keptNumber = (input, previousTarget, changed, key) => {
    const value = Number(input[key] ?? (changed ? 0 : previousTarget[key] ?? 0))
    return Number.isFinite(value) && value > 0 ? value : 0
  }
  const git = {
    enabled: gitIn.enabled === true,
    url: nextUrl,
    branch: nextBranch,
    status: kept(gitIn, priorGit, gitTargetChanged, 'status', 'unknown'),
    lastCheckedAt: kept(gitIn, priorGit, gitTargetChanged, 'lastCheckedAt', ''),
    lastError: kept(gitIn, priorGit, gitTargetChanged, 'lastError', ''),
    resolvedCommit: kept(gitIn, priorGit, gitTargetChanged, 'resolvedCommit', ''),
    cachePath: gitTargetChanged ? '' : String(gitIn.cachePath ?? priorGit.cachePath ?? ''),
    cacheBytes: keptNumber(gitIn, priorGit, gitTargetChanged, 'cacheBytes'),
    cacheBytesAt: kept(gitIn, priorGit, gitTargetChanged, 'cacheBytesAt', ''),
  }
  const local = {
    enabled: localIn.enabled === true,
    path: nextPath,
    status: kept(localIn, priorLocal, localTargetChanged, 'status', 'unknown'),
    lastCheckedAt: kept(localIn, priorLocal, localTargetChanged, 'lastCheckedAt', ''),
    lastError: kept(localIn, priorLocal, localTargetChanged, 'lastError', ''),
    resolvedCommit: kept(localIn, priorLocal, localTargetChanged, 'resolvedCommit', ''),
    bytes: keptNumber(localIn, priorLocal, localTargetChanged, 'bytes'),
    bytesAt: kept(localIn, priorLocal, localTargetChanged, 'bytesAt', ''),
  }
  if (git.enabled && git.url === '') throw new Error('Для репозитория с Git укажите ссылку')
  if (git.enabled && !/^https?:\/\/\S+$/i.test(git.url)) throw new Error('Поддерживается только ссылка http(s)://')
  if (local.enabled && local.path === '') throw new Error('Для локального подключения укажите путь к папке')
  if (!git.enabled && !local.enabled) throw new Error('Включите хотя бы один способ подключения')
  const id = String(source.id ?? prior.id ?? '').trim() || crypto.randomUUID()
  return { id, name, role, git, local }
}

/** Read the settings document, recovering from a damaged file. */
async function readSettings() {
  try {
    const parsed = JSON.parse(await readFile(settingsFile(), 'utf8'))
    const base = emptySettings()
    const git = parsed && typeof parsed.git === 'object' ? parsed.git : {}
    const exclusions = Array.isArray(git.exclusions) && git.exclusions.length > 0 ? git.exclusions : base.git.exclusions
    return {
      version: 2,
      git: {
        engine: ENGINES.includes(git.engine) ? git.engine : base.git.engine,
        executable: String(git.executable ?? base.git.executable),
        server: String(git.server ?? base.git.server),
        cacheDir: String(git.cacheDir ?? base.git.cacheDir),
        exclusions: exclusions.map((value) => String(value)),
        syncMinutes: SYNC_MINUTES.includes(Number(git.syncMinutes)) ? Number(git.syncMinutes) : base.git.syncMinutes,
      },
      repositories: Array.isArray(parsed?.repositories) ? parsed.repositories : [],
    }
  } catch {
    return emptySettings()
  }
}

/** Replace the settings document atomically. */
async function writeSettings(document) {
  const file = settingsFile()
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

/** One serialized mutation queue for the settings document. */
function createStore() {
  let tail = Promise.resolve()
  return {
    read: async () => {
      await tail
      return readSettings()
    },
    mutate: (change) => {
      const next = tail.then(async () => {
        const current = await readSettings()
        const updated = await change(current)
        // `undefined` means "nothing changed": no write, no timestamp churn.
        if (updated === undefined) return current
        await writeSettings(updated)
        return updated
      })
      tail = next.then(
        () => undefined,
        () => undefined,
      )
      return next
    },
  }
}

/** The file that keeps the per-session repository choice of the run window. */
function runTargetsFile() {
  return path.join(harnessHome(), RUN_TARGETS_FILE)
}

/** The choice document, created on first read. */
function emptyRunTargets() {
  return { version: 1, sessions: {} }
}

/** Read one JSON file; a missing or damaged file yields null. */
async function readJsonFile(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** Replace one JSON file atomically. */
async function writeJsonFile(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

/** Accept only a plausible session identifier as a settings key. */
function cleanSessionId(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return /^[A-Za-z0-9_.:-]{4,200}$/.test(text) ? text : ''
}

/**
 * Keep only the shape this plugin understands.
 *
 * `repos` holds card NAMES, not ids: the name is what a person sees in the
 * window and in the agent's report. Empty names and duplicates are dropped so a
 * hand-edited file cannot make a run process one repository twice.
 */
export function normalizeRunTargets(document) {
  const base = emptyRunTargets()
  const input = document && typeof document === 'object' && document.sessions && typeof document.sessions === 'object' ? document.sessions : base.sessions
  const sessions = {}
  for (const [key, value] of Object.entries(input)) {
    const source = value && typeof value === 'object' ? value : {}
    const repos = []
    for (const raw of Array.isArray(source.repos) ? source.repos : []) {
      const name = String(raw ?? '').trim()
      if (name === '' || repos.includes(name)) continue
      repos.push(name)
    }
    sessions[String(key)] = {
      repos,
      manual: source.manual === true || source.manual === 1,
      updatedAt: String(source.updatedAt ?? ''),
    }
  }
  return { version: 1, sessions }
}

/** Keep the newest sessions only: this is a window, not an archive. */
function trimRunTargets(document) {
  const ordered = Object.entries(document.sessions).sort((left, right) =>
    String(right[1].updatedAt).localeCompare(String(left[1].updatedAt)),
  )
  return { version: 1, sessions: Object.fromEntries(ordered.slice(0, RUN_TARGETS_LIMIT)) }
}

/**
 * One serialized queue for the choice document, read from disk on every call.
 *
 * No in-memory cache: the window must see a repository card added to the
 * settings page a second ago.
 */
export function createRunTargetStore() {
  let tail = Promise.resolve()
  return {
    read: async () => {
      await tail
      return normalizeRunTargets(await readJsonFile(runTargetsFile()))
    },
    mutate: (change) => {
      const next = tail.then(async () => {
        const current = normalizeRunTargets(await readJsonFile(runTargetsFile()))
        const updated = await change(current)
        // `undefined` means "nothing changed": no write, no timestamp churn.
        if (updated === undefined) return current
        const normalized = trimRunTargets(normalizeRunTargets(updated))
        await writeJsonFile(runTargetsFile(), normalized)
        return normalized
      })
      tail = next.then(
        () => undefined,
        () => undefined,
      )
      return next
    },
  }
}

/**
 * One download at a time per repository.
 *
 * A button press, the background timer and the analyst tool may all want the
 * same working copy; writing it twice at once emptied the tree under the other
 * writer and produced `ENOENT` on a file that was being recreated.
 */
function createLocks() {
  const chains = new Map()
  return {
    run(id, task) {
      const key = String(id)
      const previous = chains.get(key) ?? Promise.resolve()
      const next = previous.then(task, task)
      chains.set(
        key,
        next.then(
          () => undefined,
          () => undefined,
        ),
      )
      return next
    },
  }
}

/** The credential record, or undefined when none is saved. */
async function readCredential(ctx) {
  const service = ctx.get('credentials')
  if (service === undefined) return undefined
  try {
    const record = await service.readRecord(RECORD_KEY)
    if (!record || record.kind !== 'grant' || typeof record.payload !== 'object' || record.payload === null) {
      return undefined
    }
    const payload = record.payload
    const username = typeof payload.username === 'string' ? payload.username : ''
    const password = typeof payload.password === 'string' ? payload.password : ''
    if (username === '' || password === '') return undefined
    return { username, password }
  } catch {
    return undefined
  }
}

/** Save the Git account in the credential store. */
async function saveCredential(ctx, username, password) {
  const service = ctx.get('credentials')
  if (service === undefined) throw new Error('Хранилище учётных данных недоступно в этой сборке')
  const user = String(username ?? '').trim()
  const secret = String(password ?? '')
  if (user === '' || secret === '') throw new Error('Укажите логин и пароль')
  await service.modifyRecord(RECORD_KEY, async () => ({
    kind: 'grant',
    payload: { username: user, password: secret },
  }))
}

/** Remove the saved Git account. */
async function clearCredential(ctx) {
  const service = ctx.get('credentials')
  if (service === undefined) return
  await service.deleteRecord(RECORD_KEY)
}

/** Describe the saved account without its secret. */
async function describeCredential(ctx) {
  const credential = await readCredential(ctx)
  return credential ? { configured: true, username: credential.username } : { configured: false, username: '' }
}

/** Secrets that must never appear in an answer. */
async function secretList(ctx) {
  const credential = await readCredential(ctx)
  return credential ? [credential.password] : []
}

/** The engine facts the settings page and the tool report. */
async function engineState(settings) {
  const system = await detectSystemGit(settings.git.executable)
  let bundledVersion = 'не установлен'
  let bundledAvailable = false
  try {
    const vendor = await import('./lib/git-vendor.mjs')
    bundledAvailable = Boolean(vendor.git && vendor.http)
    bundledVersion = bundledAvailable ? (vendor.git.version ?? 'isomorphic-git (встроен)') : 'не установлен'
  } catch {
    bundledAvailable = false
  }
  return {
    engine: settings.git.engine,
    engines: ENGINES,
    bundled: { available: bundledAvailable, version: bundledVersion },
    system: { ...system, executable: settings.git.executable },
  }
}

/** Branch list for one URL through the selected engine. */
async function branchesFor(ctx, settings, url) {
  const credential = await readCredential(ctx)
  const target = normalizeGitUrl(url)
  if (settings.git.engine === 'system') {
    const system = await detectSystemGit(settings.git.executable)
    if (!system.available) throw new Error('Системный git не найден: переключите движок на встроенный')
    return listBranchesSystem({ executable: system.executable, credential, url, normalizedUrl: target })
  }
  return listRemoteBranches({ url: target, credential })
}

/** The directory one Git repository is cached in. */
function cacheDirFor(settings, repository) {
  const target = normalizeGitUrl(repository.git.url)
  return path.join(settings.git.cacheDir, repoDirName(repository), cacheKey(target, repository.git.branch))
}

/** Fast availability check: network reachability and the branch, no download. */
async function checkRepository(ctx, settings, repository) {
  const checkedAt = new Date().toISOString()
  const result = { id: repository.id, status: 'ok', problem: '', source: '', path: '', branch: '', revision: '', checkedAt }
  if (repository.git.enabled) {
    result.source = 'git'
    try {
      const remote = await branchesFor(ctx, settings, repository.git.url)
      if (repository.git.branch !== '' && !remote.branches.includes(repository.git.branch)) {
        throw new Error(`Ветка «${repository.git.branch}» не найдена на сервере`)
      }
      result.branch = repository.git.branch || remote.defaultBranch
      result.path = cacheDirFor(settings, repository)
    } catch (error) {
      result.status = 'error'
      result.problem = sanitize(error && error.message ? error.message : String(error), await secretList(ctx))
    }
    return result
  }
  if (repository.local.enabled) {
    result.source = 'local'
    if (!existsSync(repository.local.path)) {
      result.status = 'error'
      result.problem = 'Папка не найдена по указанному пути'
      return result
    }
    result.path = repository.local.path
    result.revision = await readLocalGitRevision(repository.local.path).catch(() => '')
    return result
  }
  result.status = 'disabled'
  result.problem = 'Оба способа подключения выключены'
  return result
}

/** Materialize one repository and report its revision. */
async function prepareRepository(ctx, settings, repository, onProgress) {
  const checkedAt = new Date().toISOString()
  const result = {
    id: repository.id,
    name: repository.name,
    role: repository.role,
    source: '',
    path: '',
    branch: '',
    revision: '',
    files: 0,
    excluded: 0,
    engine: settings.git.engine,
    checkedAt,
    problem: '',
    status: 'unknown',
  }
  if (repository.git.enabled) {
    const credential = await readCredential(ctx)
    try {
      const target = normalizeGitUrl(repository.git.url)
      const dir = cacheDirFor(settings, repository)
      const synced =
        settings.git.engine === 'system'
          ? await (async () => {
              const system = await detectSystemGit(settings.git.executable)
              if (!system.available) throw new Error('Системный git не найден: переключите движок на встроенный')
              return syncRepositorySystem({
                executable: system.executable,
                credential,
                url: repository.git.url,
                normalizedUrl: target,
                branch: repository.git.branch,
                dir,
                onProgress,
              })
            })()
          : await syncRepository({
              url: target,
              branch: repository.git.branch,
              dir,
              credential,
              exclusions: settings.git.exclusions,
              onProgress,
            })
      result.source = 'git'
      result.path = synced.path
      result.branch = synced.branch
      result.revision = synced.revision
      result.files = synced.files
      result.excluded = synced.excluded
      result.status = 'ok'
      return result
    } catch (error) {
      result.status = 'error'
      result.problem = sanitize(error && error.message ? error.message : String(error), await secretList(ctx))
      return result
    }
  }
  if (repository.local.enabled) {
    if (!existsSync(repository.local.path)) {
      result.status = 'error'
      result.problem = 'Папка не найдена по указанному пути'
      return result
    }
    result.source = 'local'
    result.path = repository.local.path
    result.revision = await readLocalGitRevision(repository.local.path).catch(() => '')
    result.status = 'ok'
    return result
  }
  result.status = 'disabled'
  result.problem = 'Оба способа подключения выключены'
  return result
}

/**
 * Prepare every enabled repository, or only the named ones.
 *
 * `names` comes from the session's window; `undefined` means "no choice made"
 * and keeps the old behaviour of every enabled card. A name that the settings
 * page no longer has is never silently replaced by the full list.
 */
async function prepareAll(ctx, settings, runtime, names) {
  const wanted = Array.isArray(names) ? new Set(names) : null
  const available = wanted === null ? settings.repositories : settings.repositories.filter((row) => wanted.has(row.name))
  const enabled = available.filter((row) => row.git.enabled === true || row.local.enabled === true)
  const disabled = available.filter((row) => row.git.enabled !== true && row.local.enabled !== true)
  const sources = []
  const problems = []
  for (const repository of enabled) {
    // the analyst run, a button press and the timer share one working copy
    const result = await runtime.locks.run(repository.id, () => prepareRepository(ctx, settings, repository))
    if (result.status === 'ok') {
      sources.push({
        id: result.id,
        name: result.name,
        role: result.role,
        source: result.source,
        path: result.path,
        url: result.source === 'git' ? normalizeGitUrl(publicUrl(repository.git.url)).replace(/\.git$/, '') : '',
        branch: result.branch,
        revision: result.revision,
        files: result.files,
        excluded: result.excluded,
        checkedAt: result.checkedAt,
      })
    } else {
      problems.push({ id: result.id, name: result.name, reason: result.problem, source: repository.git.enabled ? 'git' : 'local' })
    }
    const target = repository.git.enabled ? repository.git : repository.local
    target.status = result.status
    target.lastCheckedAt = result.checkedAt
    target.lastError = result.status === 'error' ? result.problem : ''
    if (result.status === 'ok' && result.revision) target.resolvedCommit = result.revision
    if (repository.git.enabled && result.status === 'ok' && result.path) repository.git.cachePath = result.path
    if (!repository.git.enabled) repository.git.status = 'disabled'
    if (!repository.local.enabled) repository.local.status = 'disabled'
  }
  // An explicit choice reports its own missing cards: the global "nothing is
  // enabled" problem would only hide the name the user picked.
  if (enabled.length === 0 && wanted === null) {
    problems.push({
      id: '',
      name: 'Все репозитории',
      reason: 'Не включён ни один источник: выберите в карточке Git или свою папку',
      source: '',
    })
  }
  return { ok: problems.length === 0, sources, problems, disabled, checkedAt: new Date().toISOString(), settings }
}

/**
 * Prepare only the repositories the session's window selected.
 *
 * A name that is no longer a usable card is a problem that blocks the run: the
 * alternative — quietly preparing the other cards — would analyse code the user
 * did not choose.
 */
async function prepareSelected(ctx, settings, runtime, names) {
  const problems = []
  for (const name of names) {
    const repository = settings.repositories.find((row) => row.name === name)
    if (repository === undefined) {
      problems.push({ id: '', name, reason: `Карточка репозитория «${name}» удалена из настроек`, source: '' })
      continue
    }
    if (repository.git.enabled !== true && repository.local.enabled !== true) {
      problems.push({ id: repository.id, name, reason: `У репозитория «${name}» не включён ни один источник`, source: '' })
    }
  }
  const snapshot = await prepareAll(ctx, settings, runtime, names)
  const all = [...problems, ...snapshot.problems]
  return { ...snapshot, ok: all.length === 0, problems: all }
}

/** One human-readable summary for a tool result. */
function summarize(snapshot) {
  if (snapshot.ok) {
    const lines = snapshot.sources.map(
      (entry) =>
        `- ${entry.name} [${entry.role}] — ${entry.source === 'git' ? 'Git' : 'своя папка'}: ${entry.path}` +
        `${entry.branch ? ` (${entry.branch})` : ''}${entry.revision ? ` @ ${entry.revision.slice(0, 12)}` : ''}` +
        `${entry.files ? `, файлов: ${entry.files}` : ''}${entry.excluded ? `, исключено поддеревьев: ${entry.excluded}` : ''}`,
    )
    return ['Источники репозиториев готовы.', ...lines, `Проверено: ${snapshot.checkedAt}`].join('\n')
  }
  return [
    'Запуск заблокирован: проверьте настройки репозиториев СберТройки.',
    ...snapshot.problems.map((problem) => `- ${problem.name}: ${problem.reason}`),
    'Автоматического переключения на свою папку нет: выберите в карточке нужный источник и повторите.',
  ].join('\n')
}

/** Remove cache folders this card no longer uses. */
async function pruneCache(settings, repository, options = {}) {
  if (options.removeAll !== true && repository.git.enabled !== true) return
  const root = path.join(settings.git.cacheDir, repoDirName(repository))
  const keep =
    options.removeAll === true
      ? ''
      : path.resolve(String(repository.git.cachePath || '') !== '' ? repository.git.cachePath : cacheDirFor(settings, repository))
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isDirectory() !== true) continue
    const full = path.join(root, entry.name)
    if (keep !== '' && path.resolve(full) === keep) continue
    await rm(full, { recursive: true, force: true }).catch(() => {})
  }
  if (keep === '') await rm(root, { recursive: true, force: true }).catch(() => {})
}

/** Drop the copies of branches this card no longer uses. */
async function pruneOldCopies(store) {
  const settings = await store.read()
  for (const repository of settings.repositories) {
    await pruneCache(settings, repository)
  }
}

/** Live download progress for the settings page. */
function createProgress() {
  const tasks = new Map()
  const publicTask = (task) => {
    const total = task.total
    const percent = total > 0 ? Math.max(0, Math.min(100, Math.round((task.loaded / total) * 100))) : null
    return {
      id: task.id,
      name: task.name,
      phase: task.phase,
      label: task.label,
      percent,
      loaded: task.loaded,
      total,
      bytes: task.bytes,
      speed: task.speed,
      startedAt: task.startedAt,
      updatedAt: task.updatedAt,
      done: task.done,
      error: task.error,
    }
  }
  return {
    start(id, name) {
      const task = {
        id,
        name,
        phase: 'prepare',
        label: '',
        loaded: 0,
        total: 0,
        bytes: 0,
        speed: 0,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        sampleAt: Date.now(),
        sampleBytes: 0,
        done: false,
        error: '',
      }
      tasks.set(id, task)
      return publicTask(task)
    },
    sink(id) {
      return (event) => {
        const task = tasks.get(id)
        if (!task || event === undefined || event === null) return
        if (typeof event.phase === 'string' && event.phase !== '') task.phase = event.phase
        if (typeof event.label === 'string' && event.label !== '') task.label = event.label
        if (Number.isFinite(event.loaded)) task.loaded = event.loaded
        if (Number.isFinite(event.total)) task.total = event.total
        if (Number.isFinite(event.bytes)) task.bytes = event.bytes
        const now = Date.now()
        if (Number.isFinite(event.speed) && event.speed > 0) {
          task.speed = Math.round(event.speed)
        } else if (Number.isFinite(event.bytes)) {
          const deltaBytes = event.bytes - task.sampleBytes
          const deltaMs = now - task.sampleAt
          if (deltaBytes > 0 && deltaMs >= 500) {
            task.speed = Math.round((deltaBytes * 1000) / deltaMs)
            task.sampleBytes = event.bytes
            task.sampleAt = now
          }
        }
        task.updatedAt = now
      }
    },
    finish(id, error) {
      const task = tasks.get(id)
      if (!task) return
      task.done = true
      task.error = String(error ?? '')
      task.updatedAt = Date.now()
      const timer = setTimeout(() => tasks.delete(id), 20000)
      if (typeof timer.unref === 'function') timer.unref()
    },
    list() {
      const now = Date.now()
      return [...tasks.values()]
        .filter((task) => task.done !== true || now - task.updatedAt < 20000)
        .map(publicTask)
    },
  }
}

/** True when a stored folder size is old enough to be measured again. */
function sizeIsStale(at) {
  const time = Date.parse(String(at ?? '')) || 0
  return time === 0 || Date.now() - time >= SIZE_REFRESH_MS
}

/** The source identity a result belongs to, so a stale write is skipped. */
function guardOf(repository) {
  return repository.git.enabled === true
    ? { url: String(repository.git.url), branch: String(repository.git.branch) }
    : { path: String(repository.local.path) }
}

/** Measure the folders a card uses, outside the settings queue. */
async function measureSizes(repository, options = {}) {
  const sizes = {}
  const gitDir = String(options.gitPath || '')
  if (gitDir !== '' && (options.downloaded === true || options.sizes === true)) {
    if (options.downloaded === true || sizeIsStale(repository.git.cacheBytesAt)) {
      sizes.cacheBytes = (await directorySize(gitDir)).bytes
    }
  }
  if (options.sizes === true && repository.local.enabled === true && repository.local.path !== '') {
    if (sizeIsStale(repository.local.bytesAt)) sizes.bytes = (await directorySize(repository.local.path)).bytes
  }
  return sizes
}

/** Persist one check outcome and the measured folder size. */
async function recordCheck(store, id, result, options = {}) {
  await store.mutate((document) => {
    const row = document.repositories.find((entry) => entry.id === id)
    if (!row) return undefined
    const kind = result.source === 'git' ? 'git' : 'local'
    const target = row[kind]
    if (!target || target.enabled !== true) return undefined
    if (options.guard !== undefined) {
      const same =
        kind === 'git'
          ? String(target.url) === options.guard.url && String(target.branch) === options.guard.branch
          : String(target.path) === options.guard.path
      // the card may have been edited or removed while the request ran
      if (!same) return undefined
    }
    const before = JSON.stringify(row)
    target.status = result.status
    target.lastCheckedAt = result.checkedAt
    target.lastError = result.status === 'error' ? result.problem : ''
    if (result.status === 'ok' && result.revision) target.resolvedCommit = result.revision
    if (kind === 'git') {
      if (options.downloaded === true && result.status === 'ok' && result.path) row.git.cachePath = result.path
      else if (row.git.cachePath && !existsSync(row.git.cachePath)) row.git.cachePath = ''
    }
    if (!row.git.enabled) row.git.status = 'disabled'
    if (!row.local.enabled) row.local.status = 'disabled'
    if (options.sizes !== undefined) {
      if (options.sizes.cacheBytes !== undefined) {
        row.git.cacheBytes = options.sizes.cacheBytes
        row.git.cacheBytesAt = new Date().toISOString()
      }
      if (options.sizes.bytes !== undefined) {
        row.local.bytes = options.sizes.bytes
        row.local.bytesAt = new Date().toISOString()
      }
    }
    return JSON.stringify(row) === before ? undefined : document
  })
}

/** Remember the copies a preparation run really materialized. */
async function persistPrepared(store, snapshot) {
  const ready = (snapshot.sources || []).filter((source) => source.source === 'git')
  if (ready.length === 0) return
  await store.mutate((document) => {
    for (const source of ready) {
      const row = document.repositories.find((entry) => entry.id === source.id)
      if (!row || !row.git?.enabled) continue
      row.git.status = 'ok'
      row.git.lastCheckedAt = source.checkedAt
      row.git.lastError = ''
      if (source.revision) row.git.resolvedCommit = source.revision
      if (source.path) row.git.cachePath = source.path
    }
    return document
  })
}

/** The settings operations the browser page may call. */
async function dispatch(ctx, store, runtime, method, args) {
  const { progress, active } = runtime
  if (method === 'state') {
    const settings = await store.read()
    return {
      git: { ...settings.git, ...(await engineState(settings)) },
      credential: await describeCredential(ctx),
      route: ROUTE_PATH,
      settingsFile: settingsFile(),
      repositories: settings.repositories,
    }
  }
  if (method === 'saveGitSettings') {
    const engine = ENGINES.includes(args.engine) ? args.engine : 'bundled'
    const executable = String(args.executable ?? '').trim() || 'git'
    const server = String(args.server ?? '').trim() || DEFAULT_SERVER
    const cacheDir = String(args.cacheDir ?? '').trim() || path.join(harnessHome(), 'csdd-repositories', 'cache')
    const exclusions = (Array.isArray(args.exclusions) ? args.exclusions : DEFAULT_EXCLUSIONS)
      .map((value) => String(value).trim())
      .filter((value) => value !== '')
    const syncMinutes = SYNC_MINUTES.includes(Number(args.syncMinutes)) ? Number(args.syncMinutes) : DEFAULT_SYNC_MINUTES
    const document = await store.mutate((current) => ({
      ...current,
      git: { engine, executable, server, cacheDir, syncMinutes, exclusions: exclusions.length > 0 ? exclusions : [...DEFAULT_EXCLUSIONS] },
    }))
    return { git: { ...document.git, ...(await engineState(document)) } }
  }
  if (method === 'saveCredentials') {
    await saveCredential(ctx, args.username, args.password)
    return describeCredential(ctx)
  }
  if (method === 'clearCredentials') {
    await clearCredential(ctx)
    return describeCredential(ctx)
  }
  if (method === 'saveRepository') {
    let saved
    await store.mutate((current) => {
      const incoming = args.repository
      const id = String(incoming?.id ?? '').trim()
      const index = id === '' ? -1 : current.repositories.findIndex((row) => row.id === id)
      const normalized = normalizeRepository(incoming, index >= 0 ? current.repositories[index] : undefined)
      saved = normalized
      if (index >= 0) {
        const next = current.repositories.slice()
        next[index] = normalized
        return { ...current, repositories: next }
      }
      return { ...current, repositories: [...current.repositories, normalized] }
    })
    await pruneOldCopies(store)
    return saved
  }
  if (method === 'deleteRepository') {
    const id = String(args.id ?? '')
    await store.mutate((current) => ({
      ...current,
      repositories: current.repositories.filter((row) => row.id !== id),
    }))
    await pruneCache(await store.read(), { id }, { removeAll: true })
    return { deleted: id }
  }
  // Legacy rows may still carry both switches on; the page switches sources
  // exclusively through `setSource`, and `toggle` stays for those old rows.
  if (method === 'toggle') {
    const id = String(args.id ?? '')
    const target = args.target === 'local' ? 'local' : 'git'
    const enabled = args.enabled === true
    let updated
    await store.mutate((current) => ({
      ...current,
      repositories: current.repositories.map((row) => {
        if (row.id !== id) return row
        const next = { ...row, [target]: { ...row[target], enabled } }
        next[target].status = enabled ? 'unknown' : 'disabled'
        next[target].lastError = ''
        updated = next
        return next
      }),
    }))
    if (!updated) throw new Error('Репозиторий не найден')
    return updated
  }
  if (method === 'setSource') {
    const id = String(args.id ?? '')
    const source = args.source === 'local' ? 'local' : 'git'
    const settings = await store.read()
    const current = settings.repositories.find((row) => row.id === id)
    if (!current) throw new Error('Репозиторий не найден')
    if (source === 'git' && String(current.git?.url ?? '') === '') {
      throw new Error('У карточки нет ссылки Git: откройте «Изменить» и укажите её')
    }
    if (source === 'local' && String(current.local?.path ?? '') === '') {
      throw new Error('У карточки нет пути к своей папке: откройте «Изменить» и укажите его')
    }
    let updated
    await store.mutate((document) => ({
      ...document,
      repositories: document.repositories.map((row) => {
        if (row.id !== id) return row
        const flip = (target, enabled) => {
          const next = { ...row[target], enabled }
          if (enabled) {
            if (next.status === 'disabled') next.status = 'unknown'
            return next
          }
          next.status = 'disabled'
          next.lastError = ''
          return next
        }
        const next = {
          ...row,
          git: flip('git', source === 'git'),
          local: flip('local', source === 'local'),
        }
        updated = next
        return next
      }),
    }))
    if (!updated) throw new Error('Репозиторий не найден')
    return updated
  }
  if (method === 'listBranches') {
    const settings = await store.read()
    return branchesFor(ctx, settings, String(args.url ?? '').trim())
  }
  if (method === 'progress') {
    return { tasks: progress.list(), syncMinutes: (await store.read()).git.syncMinutes }
  }
  if (method === 'checkRepository') {
    const settings = await store.read()
    const repository = settings.repositories.find((row) => row.id === String(args.id ?? ''))
    if (!repository) throw new Error('Репозиторий не найден')
    const result = await checkRepository(ctx, settings, repository)
    const sizes = await measureSizes(repository, { sizes: true, gitPath: repository.git.enabled ? repository.git.cachePath : '' })
    await recordCheck(store, repository.id, result, { sizes, guard: guardOf(repository) })
    return result
  }
  if (method === 'syncRepository') {
    const settings = await store.read()
    const repository = settings.repositories.find((row) => row.id === String(args.id ?? ''))
    if (!repository) throw new Error('Репозиторий не найден')
    return runtime.locks.run(repository.id, async () => {
      active.add(repository.id)
      progress.start(repository.id, repository.name)
      try {
        const result = await prepareRepository(ctx, settings, repository, progress.sink(repository.id))
        const sizes = await measureSizes(repository, { downloaded: true, gitPath: result.path })
        await recordCheck(store, repository.id, result, { downloaded: true, sizes, guard: guardOf(repository) })
        progress.finish(repository.id, result.status === 'error' ? result.problem : '')
        return result
      } catch (error) {
        progress.finish(repository.id, String(error && error.message ? error.message : error))
        throw error
      } finally {
        active.delete(repository.id)
      }
    })
  }
  if (method === 'prepare') {
    const settings = await store.read()
    const snapshot = await prepareAll(ctx, settings, runtime)
    await persistPrepared(store, snapshot)
    return {
      ok: snapshot.ok,
      sources: snapshot.sources,
      problems: snapshot.problems,
      disabled: snapshot.disabled,
      checkedAt: snapshot.checkedAt,
      engine: settings.git.engine,
      summary: summarize(snapshot),
    }
  }
  throw new Error(`Неизвестная операция: ${method}`)
}

/** The repository cards the run window offers, reduced from the settings rows. */
function runTargetCards(settings) {
  const cards = []
  for (const row of settings.repositories) {
    if (!row || typeof row !== 'object') continue
    const name = String(row.name ?? '').trim()
    if (name === '') continue
    const git = row.git && typeof row.git === 'object' ? row.git : {}
    const local = row.local && typeof row.local === 'object' ? row.local : {}
    const gitOn = git.enabled === true
    const localOn = local.enabled === true
    let detail = 'Источник не включён'
    let source = 'none'
    let where = ''
    let branch = ''
    if (gitOn) {
      branch = String(git.branch ?? '').trim()
      where = publicUrl(git.url)
      detail = `Git ${where}${branch === '' ? '' : ` · ${branch}`}`
      source = 'git'
    } else if (localOn) {
      where = String(local.path ?? '').trim()
      detail = `Локальная папка ${where}`
      source = 'local'
    }
    cards.push({
      id: String(row.id ?? ''),
      name,
      role: String(row.role ?? 'code'),
      enabled: gitOn || localOn,
      source,
      detail,
      /** The bare address the window prints: a Git URL or a folder path. */
      path: where,
      branch,
    })
  }
  return cards
}

/**
 * Validate the names the window submits against the current cards.
 *
 * The browser is not the authority: a name that is unknown or has no enabled
 * source is refused here, with the same wording the settings page uses.
 */
function normalizeSelection(input, cards) {
  const rows = Array.isArray(input) ? input : []
  const byName = new Map(cards.map((card) => [card.name, card]))
  const selected = []
  for (const raw of rows) {
    const name = String(raw ?? '').trim()
    if (name === '') throw new Error('Не указано имя репозитория')
    const card = byName.get(name)
    if (card === undefined) throw new Error(`Репозиторий «${name}» не найден во вкладке «Настройка репозиториев СберТройки»`)
    if (!card.enabled) throw new Error(`У репозитория «${name}» не включён ни один источник`)
    if (selected.includes(name)) throw new Error(`Репозиторий «${name}» выбран дважды`)
    selected.push(name)
  }
  return selected
}

/** The choice operations the run window may call. */
export async function dispatchRunTargets(ctx, settingsStore, runStore, method, args) {
  if (method === 'state') {
    const cards = runTargetCards(await settingsStore.read())
    const sessionId = cleanSessionId(args.sessionId)
    const document = await runStore.read()
    const entry = sessionId === '' ? undefined : document.sessions[sessionId]
    return {
      presetId: PRESET_ID,
      cards,
      selected: entry && Array.isArray(entry.repos) ? entry.repos : [],
      manual: entry ? entry.manual === true : false,
      updatedAt: entry ? String(entry.updatedAt ?? '') : '',
      files: { settings: settingsFile(), targets: runTargetsFile() },
    }
  }
  if (method === 'save') {
    const sessionId = cleanSessionId(args.sessionId)
    if (sessionId === '') throw new Error('Не указана сессия')
    const cards = runTargetCards(await settingsStore.read())
    const selected = normalizeSelection(args.repos, cards)
    const manual = args.manual === true
    const updatedAt = new Date().toISOString()
    await runStore.mutate((current) => ({
      ...current,
      sessions: { ...current.sessions, [sessionId]: { repos: selected, manual, updatedAt } },
    }))
    return { sessionId, selected, manual, updatedAt }
  }
  if (method === 'clear') {
    const sessionId = cleanSessionId(args.sessionId)
    if (sessionId === '') throw new Error('Не указана сессия')
    await runStore.mutate((current) => {
      const sessions = { ...current.sessions }
      delete sessions[sessionId]
      return { ...current, sessions }
    })
    return { sessionId, cleared: true }
  }
  throw new Error(`Неизвестная операция: ${method}`)
}

/** Read at most `limit` bytes of a request body. */
function readBody(request, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        request.destroy()
        reject(new Error('Слишком большой запрос'))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

/** Write one JSON response, never letting a second write reach the socket. */
function sendJson(response, status, value) {
  if (response.headersSent || response.writableEnded) return
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  response.end(body)
}

/**
 * Answer one settings request.
 *
 * This is a Node HTTP route, not a `WebResourceRoute`: a resource route is
 * served for GET and HEAD only, and the browser speaks POST here.
 */
function createHandler(ctx, store, runtime) {
  return async (request, response) => {
    try {
      const connection = ctx?.get?.('connection')
      if (connection !== undefined && connection !== null) {
        const rejection = connection.requestRejection({ headers: request.headers })
        if (rejection !== undefined) {
          sendJson(response, rejection, { error: { code: 'unauthorized', message: 'Требуется вход в панель' } })
          return
        }
      }
      if (request.method !== 'POST') {
        if (!response.headersSent) response.setHeader('allow', 'POST')
        sendJson(response, 405, { error: { code: 'method', message: 'Только POST' } })
        return
      }
      let payload
      try {
        payload = JSON.parse(await readBody(request))
      } catch {
        sendJson(response, 400, { error: { code: 'body', message: 'Некорректный JSON' } })
        return
      }
      const method = typeof payload?.method === 'string' ? payload.method : ''
      const args = payload?.args && typeof payload.args === 'object' ? payload.args : {}
      try {
        sendJson(response, 200, { ok: true, value: await dispatch(ctx, store, runtime, method, args) })
      } catch (error) {
        const message = sanitize(error && error.message ? error.message : String(error), await secretList(ctx))
        sendJson(response, 200, { ok: false, error: { code: 'operation', message } })
      }
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      sendJson(response, 500, { ok: false, error: { code: 'internal', message } })
    }
  }
}

/**
 * Answer one run-window request.
 *
 * The same envelope and the same guard as the settings route: this is a second
 * Node HTTP route of the plugin, not a `WebResourceRoute`.
 */
function createRunTargetHandler(ctx, settingsStore, runStore) {
  return async (request, response) => {
    try {
      const connection = ctx?.get?.('connection')
      if (connection !== undefined && connection !== null) {
        const rejection = connection.requestRejection({ headers: request.headers })
        if (rejection !== undefined) {
          sendJson(response, rejection, { error: { code: 'unauthorized', message: 'Требуется вход в панель' } })
          return
        }
      }
      if (request.method !== 'POST') {
        if (!response.headersSent) response.setHeader('allow', 'POST')
        sendJson(response, 405, { error: { code: 'method', message: 'Только POST' } })
        return
      }
      let payload
      try {
        payload = JSON.parse(await readBody(request))
      } catch {
        sendJson(response, 400, { error: { code: 'body', message: 'Некорректный JSON' } })
        return
      }
      const method = typeof payload?.method === 'string' ? payload.method : ''
      const args = payload?.args && typeof payload.args === 'object' ? payload.args : {}
      try {
        sendJson(response, 200, { ok: true, value: await dispatchRunTargets(ctx, settingsStore, runStore, method, args) })
      } catch (error) {
        const message = error && error.message ? error.message : String(error)
        sendJson(response, 200, { ok: false, error: { code: 'operation', message } })
      }
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      sendJson(response, 500, { ok: false, error: { code: 'internal', message } })
    }
  }
}

/**
 * Keep the cards fresh in the background.
 *
 * Availability is checked once a minute; a Git copy is refreshed at the
 * interval chosen on the settings page. Both run one repository at a time and
 * never overlap with a button the user pressed, so a slow download cannot be
 * started twice and the settings file is not rewritten concurrently.
 */
function startScheduler(ctx, store, runtime) {
  const { progress, active } = runtime
  const lastSync = new Map()
  let ticking = false
  const tick = async () => {
    if (ticking) return
    ticking = true
    try {
      const settings = await store.read()
      const minutes = Number(settings.git.syncMinutes ?? 0)
      for (const repository of settings.repositories) {
        if (repository.git.enabled !== true && repository.local.enabled !== true) continue
        if (active.has(repository.id)) continue
        const now = Date.now()
        const target = repository.git.enabled === true ? repository.git : repository.local
        const checkedAt = Date.parse(String(target.lastCheckedAt ?? '')) || 0
        if (now - checkedAt >= CHECK_EVERY_MS - 5000) {
          try {
            const result = await checkRepository(ctx, settings, repository)
            const sizes = await measureSizes(repository, {
              sizes: true,
              gitPath: repository.git.enabled === true ? repository.git.cachePath : '',
            })
            await recordCheck(store, repository.id, result, { sizes, guard: guardOf(repository) })
          } catch {
            // a background check must never stop the scheduler
          }
        }
        if (minutes > 0 && repository.git.enabled === true) {
          const syncedAt = lastSync.get(repository.id) ?? 0
          if (Date.now() - syncedAt >= minutes * 60000) {
            lastSync.set(repository.id, Date.now())
            await runtime.locks.run(repository.id, async () => {
              active.add(repository.id)
              progress.start(repository.id, repository.name)
              try {
                const result = await prepareRepository(ctx, settings, repository, progress.sink(repository.id))
                const sizes = await measureSizes(repository, { downloaded: true, gitPath: result.path })
                await recordCheck(store, repository.id, result, { downloaded: true, sizes, guard: guardOf(repository) })
                progress.finish(repository.id, result.status === 'error' ? result.problem : '')
              } catch (error) {
                progress.finish(repository.id, String(error && error.message ? error.message : error))
              } finally {
                active.delete(repository.id)
              }
            })
          }
        }
      }
    } finally {
      ticking = false
    }
  }
  const timer = setInterval(() => {
    tick().catch(() => {})
  }, SCHEDULER_TICK_MS)
  if (typeof timer.unref === 'function') timer.unref()
  return () => clearInterval(timer)
}

/** Register the repository tool and the settings route. */
export function apply(ctx) {
  const store = createStore()
  const runStore = createRunTargetStore()
  const runtime = { progress: createProgress(), active: new Set(), locks: createLocks() }

  const disposeTool = ctx.tools.register({
    name: 'csdd_repositories_prepare',
    description:
      'Prepare the repository sources of a CSDD run from the SberTroika repository settings. ' +
      'Downloads the enabled Git repositories at their selected branches into a managed cache and returns the ' +
      'exact path, file count and revision to compare against. When the session chose repositories in the run ' +
      'window, only those are prepared; a chosen card that is gone or has no enabled source blocks the run. ' +
      'Returns ok=false with the list of problems when any prepared Git repository is unavailable: the run must ' +
      'then stop and the user must fix the settings or the window. A local folder is never used as a fallback for ' +
      'an unavailable Git repository. In manual mode (mode="manual") nothing is prepared and no Git is touched: ' +
      'ask the human for Git URLs or local paths and work by them.',
    parameters: {
      refresh: {
        type: 'boolean',
        description: 'Re-check and re-synchronize every prepared source. Defaults to true.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'summary', 'sources', 'problems'],
        properties: {
          ok: { type: 'boolean' },
          summary: { type: 'string' },
          mode: {
            type: 'string',
            description: 'How the sources were chosen: "settings" or "manual".',
          },
          sources: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'role', 'source', 'path'],
              properties: {
                name: { type: 'string' },
                role: { type: 'string' },
                source: { type: 'string' },
                path: { type: 'string' },
                branch: { type: 'string' },
                revision: { type: 'string' },
                files: { type: 'number' },
                excluded: { type: 'number' },
              },
            },
          },
          problems: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'reason'],
              properties: { name: { type: 'string' }, reason: { type: 'string' } },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    execute: async (_input, exec) => {
      const session = exec && exec.agent && exec.agent.session ? exec.agent.session : undefined
      const sessionId = String(session ? session.id ?? '' : '')
      if (sessionId === '') throw new Error('csdd_repositories_prepare вызывается только из сессии агента')
      const document = await runStore.read()
      const entry = document.sessions[sessionId]
      if (entry && entry.manual === true) {
        return { ok: true, summary: MANUAL_SUMMARY, sources: [], problems: [], mode: 'manual' }
      }
      const settings = await store.read()
      const names = entry && Array.isArray(entry.repos) && entry.repos.length > 0 ? entry.repos : undefined
      const snapshot =
        names === undefined ? await prepareAll(ctx, settings, runtime) : await prepareSelected(ctx, settings, runtime, names)
      await persistPrepared(store, snapshot)
      return {
        ok: snapshot.ok,
        summary: summarize(snapshot),
        mode: 'settings',
        sources: snapshot.sources.map((entry) => ({
          name: entry.name,
          role: entry.role,
          source: entry.source,
          path: entry.path,
          branch: entry.branch,
          revision: entry.revision,
          files: entry.files,
          excluded: entry.excluded,
        })),
        problems: snapshot.problems.map((problem) => ({ name: problem.name, reason: problem.reason })),
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Подготовка репозиториев', kind: 'other' }),
    timeoutMs: 1800000,
  })
  ctx.effect(() => () => disposeTool())

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() =>
      webCtx.webServer.register({ kind: 'exact', path: ROUTE_PATH, handler: createHandler(webCtx, store, runtime) }),
    )
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: RUN_TARGETS_ROUTE,
        handler: createRunTargetHandler(webCtx, store, runStore),
      }),
    )
  })

  const stopScheduler = startScheduler(ctx, store, runtime)
  ctx.effect(() => () => stopScheduler())
}

/** The Cordis plugin name. */
export const name = 'dsh-csdd-analyst-v7'

/** Hard services this plugin cannot work without. */
export const inject = ['tools']
