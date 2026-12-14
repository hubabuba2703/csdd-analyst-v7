/**
 * Bundled Git engine: a pure-JavaScript Git client, so the plugin works on a
 * machine with no `git.exe` installed.
 *
 * The server it talks to is an on-premise GitLab behind a reverse proxy that
 * only routes `git-upload-pack` POSTs when the repository URL carries the
 * `.git` suffix, so every URL is normalized here.
 *
 * A checkout is never delegated to the Git client: the client would create the
 * symlinks a repository may contain, and Windows refuses that without extra
 * privileges. The tree is materialized here instead, symlinks are written as
 * the text of their target, and `node_modules` subtrees are skipped.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const MARKER = '.csdd-cache.json'
const DEFAULT_EXCLUSIONS = ['node_modules']
const WRITE_CONCURRENCY = 8
const WRITE_ATTEMPTS = 3
const MAX_PACKS = 6

/** Parse one sideband progress line: "Receiving objects: 47% (12/25), 1.2 MiB | 300 KiB/s". */
export function parseProgressLine(line) {
  const text = String(line ?? '')
  const units = { b: 1, kib: 1024, mib: 1024 * 1024, gib: 1024 * 1024 * 1024 }
  const found = /([\d.]+)\s*(B|KiB|MiB|GiB)\s*\|\s*([\d.]+)\s*(B|KiB|MiB|GiB)\/s/i.exec(text)
  if (found === null) return undefined
  return {
    bytes: Math.round(Number(found[1]) * (units[found[2].toLowerCase()] ?? 1)),
    speed: Math.round(Number(found[3]) * (units[found[4].toLowerCase()] ?? 1)),
  }
}

/** Wait between two write attempts. */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Create the parent directory and write one file.
 *
 * Windows occasionally drops the first attempt when several workers create the
 * same new directory at once, so a write is retried before it is reported.
 */
async function writeFileSafe(target, data) {
  let lastError
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true })
      await fsp.writeFile(target, data)
      return
    } catch (error) {
      lastError = error
      if (attempt < WRITE_ATTEMPTS) await delay(40 * attempt)
    }
  }
  throw lastError
}

/** How many packfiles a fetch has already left in the clone. */
async function packCount(dir) {
  try {
    const files = await fsp.readdir(path.join(dir, '.git', 'objects', 'pack'))
    return files.filter((name) => name.endsWith('.pack')).length
  } catch {
    return 0
  }
}

/**
 * Load the Git client lazily so a broken bundle cannot break activation.
 *
 * The client is shipped as one bundled file inside this package, so the plugin
 * has no runtime dependency to install and works on a machine that never saw
 * npm or git.exe.
 */
async function loadGit() {
  try {
    const vendor = await import('./git-vendor.mjs')
    if (!vendor.git || !vendor.http) throw new Error('vendor bundle is incomplete')
    return { git: vendor.git, http: vendor.http }
  } catch (error) {
    throw new Error(
      `Встроенный Git-движок повреждён (lib/git-vendor.mjs): ${error && error.message ? error.message : error}. Переустановите плагин.`,
    )
  }
}

/** Add the `.git` suffix the corporate proxy requires for POST requests. */
export function normalizeGitUrl(rawUrl) {
  const text = String(rawUrl ?? '').trim()
  if (text === '') return ''
  const withoutHash = text.replace(/[?#].*$/, '')
  if (/\/\.git$/i.test(withoutHash)) return `${withoutHash.slice(0, -5)}.git`
  if (/\.git$/i.test(withoutHash)) return withoutHash
  return `${withoutHash.replace(/\/+$/, '')}.git`
}

/** Turn a Git client failure into a reason a user can act on. */
export function describeGitFailure(error) {
  const message = String(error && error.message ? error.message : error)
  const code = String((error && error.code) || '')
  const status = (error && error.data && error.data.statusCode) || 0
  if (status === 401 || /401|Authentication failed|could not read Username|Access denied/i.test(message)) {
    return 'Git отклонил учётные данные: проверьте логин и пароль (или токен) в настройках репозиториев'
  }
  if (status === 403 || /403|not authorized|insufficient scope/i.test(message)) {
    return 'Нет прав на репозиторий: проверьте доступ учётной записи'
  }
  if (status === 404 || /404|not found|Repository not found/i.test(message)) {
    return 'Репозиторий не найден: проверьте ссылку и права доступа'
  }
  if (status === 422) {
    return 'Сервер Git отклонил запрос (422): проверьте ссылку на репозиторий и настройки прокси'
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(`${code} ${message}`)) {
    return 'Сервер Git не найден по имени: проверьте VPN и адрес сервера'
  }
  if (/ECONNREFUSED|ECONNRESET|EPIPE|socket hang up/i.test(`${code} ${message}`)) {
    return 'Сервер Git недоступен: проверьте VPN и адрес сервера'
  }
  if (/CERT|SSL|self.signed|unable to verify|UNABLE_TO_VERIFY_LEAF_SIGNATURE/i.test(`${code} ${message}`)) {
    return 'Ошибка TLS: сертификат сервера Git не доверен этой машине'
  }
  if (/Timeout|ETIMEDOUT|timed out/i.test(`${code} ${message}`)) {
    return 'Сервер Git не ответил вовремя: проверьте VPN и повторите'
  }
  if (/Remote branch .* not found|Could not find ref|no such ref/i.test(message)) {
    return 'Ветка не найдена на сервере: выберите другую ветку'
  }
  if (/EPERM|EACCES|EBUSY/i.test(`${code} ${message}`)) {
    return `Нет доступа к файлам копии (${message}): закройте программы, которые держат эти файлы, и повторите загрузку`
  }
  if (/ENOENT/i.test(`${code} ${message}`)) {
    return `Не удалось записать файл копии (${message}): проверьте свободное место и права на каталог кэша и повторите загрузку`
  }
  return message.split('\n').filter((line) => line.trim() !== '').slice(0, 2).join(' ').slice(0, 300)
}

/** Ask the server for its branches and its default branch. */
export async function listRemoteBranches({ url, credential }) {
  const { git, http } = await loadGit()
  const target = normalizeGitUrl(url)
  if (target === '') throw new Error('Укажите ссылку на репозиторий')
  try {
    const info = await git.getRemoteInfo({
      http,
      url: target,
      onAuth: () => ({ username: credential?.username ?? '', password: credential?.password ?? '' }),
      timeout: 60000,
    })
    const branches = Object.keys(info.refs?.heads ?? {}).sort((left, right) => left.localeCompare(right))
    const head = typeof info.HEAD === 'string' ? info.HEAD.replace('refs/heads/', '') : ''
    return { branches, defaultBranch: head }
  } catch (error) {
    throw new Error(describeGitFailure(error))
  }
}

/** True when the checkout is present and was written for this revision. */
function readMarker(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Write the marker only after a complete materialization. */
async function writeMarker(dir, value) {
  await fsp.writeFile(path.join(dir, MARKER), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** Remove everything except the Git directory, so no stale file survives. */
async function clearWorktree(dir) {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue
    await fsp.rm(path.join(dir, entry.name), { recursive: true, force: true })
  }
}

/** Collect every blob of one tree, skipping excluded subtrees. */
async function collectTree(git, dir, oid, prefix, exclusions, output) {
  const { tree } = await git.readTree({ fs, dir, oid })
  for (const entry of tree) {
    if (exclusions.has(entry.path)) {
      output.excluded += 1
      continue
    }
    const relative = prefix === '' ? entry.path : `${prefix}/${entry.path}`
    if (entry.type === 'tree') {
      await collectTree(git, dir, entry.oid, relative, exclusions, output)
    } else if (entry.type === 'blob') {
      output.blobs.push({ relative, oid: entry.oid, mode: entry.mode })
    }
  }
}

/** Write the collected blobs into the worktree. */
async function writeBlobs(git, dir, blobs, onProgress) {
  let index = 0
  let files = 0
  let symlinks = 0
  let written = 0
  let bytes = 0
  let lastReport = 0
  const total = blobs.length
  const report = (force) => {
    if (typeof onProgress !== 'function') return
    const now = Date.now()
    if (force !== true && now - lastReport < 250) return
    lastReport = now
    onProgress({ phase: 'write', loaded: written, total, bytes })
  }
  async function worker() {
    while (index < blobs.length) {
      const current = blobs[index]
      index += 1
      const target = path.join(dir, current.relative)
      const { blob } = await git.readBlob({ fs, dir, oid: current.oid })
      const buffer = Buffer.from(blob)
      if (current.mode === '120000') {
        await writeFileSafe(target, buffer.toString('utf8'))
        symlinks += 1
      } else {
        await writeFileSafe(target, buffer)
        files += 1
      }
      written += 1
      bytes += buffer.length
      report(written === total)
    }
  }
  const workers = Math.max(1, Math.min(WRITE_CONCURRENCY, blobs.length))
  await Promise.all(Array.from({ length: workers }, () => worker()))
  return { files, symlinks, bytes, written }
}

/**
 * Make one repository available on disk and report its revision.
 *
 * An unchanged remote revision costs one `fetch` and no rewriting; a changed
 * one rebuilds the worktree from the tree, so the directory always matches the
 * reported revision exactly.
 */
export async function syncRepository({ url, branch, dir, credential, exclusions, onProgress }) {
  const { git, http } = await loadGit()
  const target = normalizeGitUrl(url)
  if (target === '') throw new Error('Ссылка на репозиторий не задана')
  const notify = (event) => {
    if (typeof onProgress !== 'function') return
    try {
      onProgress(event)
    } catch {
      // a broken progress sink must never fail a download
    }
  }
  const skip = new Set(
    (Array.isArray(exclusions) && exclusions.length > 0 ? exclusions : DEFAULT_EXCLUSIONS)
      .map((value) => String(value).trim())
      .filter((value) => value !== ''),
  )
  const onAuth = () => ({ username: credential?.username ?? '', password: credential?.password ?? '' })
  await fsp.mkdir(dir, { recursive: true })

  // A shallow fetch leaves one packfile per update; past a few of them the
  // clone is started again from scratch, so the cache never grows forever.
  let isClone = fs.existsSync(path.join(dir, '.git'))
  let recycled = false
  if (isClone && (await packCount(dir)) > MAX_PACKS) {
    await fsp.rm(dir, { recursive: true, force: true })
    await fsp.mkdir(dir, { recursive: true })
    isClone = false
    recycled = true
  }

  const onMessage = (line) => {
    const sized = parseProgressLine(line)
    if (sized !== undefined) notify({ phase: 'fetch', bytes: sized.bytes, speed: sized.speed })
  }
  const onObjectProgress = (event) => notify({ phase: 'fetch', loaded: event.loaded, total: event.total, label: event.phase })

  let revision = ''
  try {
    if (!isClone) {
      notify({ phase: 'fetch', loaded: 0, total: 0, bytes: 0, label: 'clone' })
      await git.clone({
        fs,
        http, dir, url: target,
        ...(branch ? { ref: branch } : {}),
        singleBranch: true,
        depth: 1,
        noCheckout: true,
        onAuth,
        onProgress: onObjectProgress,
        onMessage,
        timeout: 900000,
      })
      revision = await git.resolveRef({ fs, dir, ref: 'HEAD' })
    } else {
      notify({ phase: 'fetch', loaded: 0, total: 0, label: 'fetch' })
      const fetchRef = branch || 'HEAD'
      await git.fetch({ fs, http, dir, ref: fetchRef, singleBranch: true, depth: 1, prune: true, onAuth, onProgress: onObjectProgress, onMessage, timeout: 900000 })
      // An explicit branch and the default one both have to move: a fetch alone
      // only writes remote refs, so the checked-out branch would stay behind.
      const branchName = branch || (await git.currentBranch({ fs, dir, fullname: false }).catch(() => '')) || ''
      if (branchName !== '') {
        const remote = `refs/remotes/origin/${branchName}`
        const remoteOid = await git.resolveRef({ fs, dir, ref: remote }).catch(() => '')
        if (remoteOid !== '') {
          const localOid = await git.resolveRef({ fs, dir, ref: `refs/heads/${branchName}` }).catch(() => '')
          if (localOid !== remoteOid) {
            await git.writeRef({ fs, dir, ref: `refs/heads/${branchName}`, value: remoteOid, force: true })
          }
        }
      }
      revision = await git.resolveRef({ fs, dir, ref: 'HEAD' })
    }
  } catch (error) {
    throw new Error(describeGitFailure(error))
  }

  const effectiveBranch = branch || (await git.currentBranch({ fs, dir, fullname: false }).catch(() => '')) || ''
  const marker = readMarker(dir)
  const exclusionsMatch =
    Array.isArray(marker?.excludedNames) &&
    marker.excludedNames.length === skip.size &&
    marker.excludedNames.every((name) => skip.has(String(name)))
  if (marker && marker.revision === revision && typeof marker.files === 'number' && exclusionsMatch && fs.existsSync(path.join(dir, marker.sample))) {
    return {
      path: dir,
      branch: effectiveBranch,
      revision,
      files: marker.files,
      symlinks: marker.symlinks ?? 0,
      excluded: marker.excluded ?? 0,
      excludedNames: marker.excludedNames ?? [...skip],
      changed: false,
      recycled,
      materializeMs: 0,
    }
  }

  try {
    const started = Date.now()
    await clearWorktree(dir)
    const collected = { blobs: [], excluded: 0 }
    const { commit } = await git.readCommit({ fs, dir, oid: revision })
    await collectTree(git, dir, commit.tree, '', skip, collected)
    notify({ phase: 'write', loaded: 0, total: collected.blobs.length, bytes: 0 })
    const { files, symlinks } = await writeBlobs(git, dir, collected.blobs, notify)
    await writeMarker(dir, {
      revision,
      files,
      symlinks,
      excluded: collected.excluded,
      excludedNames: [...skip],
      sample: collected.blobs[0]?.relative ?? '.git',
      materializedAt: new Date().toISOString(),
    })
    return {
      path: dir,
      branch: effectiveBranch,
      revision,
      files,
      symlinks,
      excluded: collected.excluded,
      excludedNames: [...skip],
      changed: true,
      recycled,
      materializeMs: Date.now() - started,
    }
  } catch (error) {
    // Never leave half a tree behind: the next run starts from a clean state.
    await clearWorktree(dir).catch(() => {})
    throw new Error(describeGitFailure(error))
  }
}
