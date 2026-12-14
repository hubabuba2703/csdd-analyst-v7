/**
 * Optional system-Git engine, kept as an escape hatch for a machine where the
 * corporate setup needs the native client (custom CA, credential helper, proxy
 * configuration). The bundled engine is the default and needs no installation.
 *
 * Authorization travels through the Git `http.extraHeader` environment
 * variables, so the password never appears in the process command line.
 */
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { parseProgressLine } from './git-bundled.mjs'

const TIMEOUT_MS = 900000
const MAX_PACKS = 6

/** How many packfiles repeated fetches have already left in the clone. */
async function packCount(dir) {
  try {
    const files = await fsp.readdir(path.join(dir, '.git', 'objects', 'pack'))
    return files.filter((name) => name.endsWith('.pack')).length
  } catch {
    return 0
  }
}

/** Run one command without a shell. */
function run(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        env: options.env ?? process.env,
        timeout: options.timeoutMs ?? TIMEOUT_MS,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          message: error ? String(error.message ?? error) : '',
        })
      },
    )
  })
}

/**
 * Run one command and hand every stderr line to a callback.
 *
 * `git clone/fetch --progress` reports percentages and speed on stderr, and
 * `execFile` only returns it at the end, so the download needs a streaming run.
 */
function runStreaming(file, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: options.cwd, env: options.env ?? process.env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let pending = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, stdout, stderr, message: 'Превышено время ожидания Git' })
    }, options.timeoutMs ?? TIMEOUT_MS)
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      stderr += text
      pending += text
      const lines = pending.split(/[\r\n]+/)
      pending = lines.pop() ?? ''
      if (typeof options.onStderrLine === 'function') for (const line of lines) options.onStderrLine(line)
    })
    child.on('error', (error) => {
      finish({ ok: false, stdout, stderr, message: String(error?.message ?? error) })
    })
    child.on('close', (code) => {
      if (pending !== '' && typeof options.onStderrLine === 'function') options.onStderrLine(pending)
      finish({ ok: code === 0, stdout, stderr, message: code === 0 ? '' : `git завершился с кодом ${code}` })
    })
  })
}

/** Environment carrying the HTTPS authorization header. */
export function gitEnvironment(credential) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: 'echo' }
  if (credential && credential.username && credential.password) {
    const basic = Buffer.from(`${credential.username}:${credential.password}`, 'utf8').toString('base64')
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = 'http.extraHeader'
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`
  }
  return env
}

/** Detect the configured executable. */
export async function detectSystemGit(executable) {
  const target = String(executable ?? '').trim() || 'git'
  const probe = await run(target, ['--version'], { timeoutMs: 15000 })
  if (!probe.ok) {
    return { available: false, executable: target, version: '', reason: 'Исполняемый файл git не найден' }
  }
  return { available: true, executable: target, version: probe.stdout.trim().split('\n')[0] ?? '', reason: '' }
}

/** Branch list and default branch of one remote. */
export async function listBranchesSystem({ executable, credential, url, normalizedUrl }) {
  const env = gitEnvironment(credential)
  const target = normalizedUrl || url
  const heads = await run(executable, ['ls-remote', '--heads', '--quiet', target], { env, timeoutMs: 60000 })
  if (!heads.ok) throw new Error(heads.stderr.split('\n')[0] || heads.message || 'Не удалось получить список веток')
  const branches = []
  for (const line of heads.stdout.split('\n')) {
    const match = /^[0-9a-f]{7,}\s+refs\/heads\/(\S+)$/.exec(line.trim())
    if (match) branches.push(match[1])
  }
  branches.sort((left, right) => left.localeCompare(right))
  const symref = await run(executable, ['ls-remote', '--symref', target, 'HEAD'], { env, timeoutMs: 60000 })
  const head = /ref:\s+refs\/heads\/(\S+)\s+HEAD/.exec(symref.stdout)
  return { branches, defaultBranch: head ? head[1] : '' }
}

/** Clone or refresh one repository with the native client. */
export async function syncRepositorySystem({ executable, credential, url, normalizedUrl, branch, dir, onProgress }) {
  const env = gitEnvironment(credential)
  const target = normalizedUrl || url
  await fsp.mkdir(path.dirname(dir), { recursive: true })
  const notify = (event) => {
    if (typeof onProgress !== 'function') return
    try {
      onProgress(event)
    } catch {
      // a broken progress sink must never fail a download
    }
  }
  const onStderrLine = (line) => {
    const counts = /(\d+)%\s*\((\d+)\/(\d+)\)/.exec(String(line))
    const sized = parseProgressLine(line)
    if (counts !== null) {
      notify({ phase: 'fetch', loaded: Number(counts[2]), total: Number(counts[3]), ...(sized ?? {}) })
      return
    }
    if (sized !== undefined) notify({ phase: 'fetch', ...sized })
  }
  const common = ['-c', 'core.longpaths=true']
  let isClone = fs.existsSync(path.join(dir, '.git'))
  if (isClone && (await packCount(dir)) > MAX_PACKS) {
    // shallow fetches leave one pack each; past a few of them the clone is
    // started again, so the cache does not grow without bound
    await fsp.rm(dir, { recursive: true, force: true })
    await fsp.mkdir(path.dirname(dir), { recursive: true })
    isClone = false
  }
  if (!isClone) {
    const args = [...common, 'clone', '--progress', '--depth', '1', '--no-tags', '--single-branch']
    if (branch) args.push('--branch', branch)
    args.push(target, dir)
    const cloned = await runStreaming(executable, args, { env, onStderrLine })
    if (!cloned.ok) throw new Error(cloned.stderr.split('\n').slice(-2).join(' ').trim() || cloned.message)
  } else {
    notify({ phase: 'fetch', loaded: 0, total: 0, label: 'fetch' })
    const fetched = await runStreaming(executable, [...common, 'fetch', '--progress', '--depth', '1', '--no-tags', 'origin', branch || 'HEAD'], {
      cwd: dir,
      env,
      onStderrLine,
    })
    if (!fetched.ok) throw new Error(fetched.stderr.split('\n').slice(-2).join(' ').trim() || fetched.message)
    const current = await run(executable, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir })
    const name = branch || (current.ok ? current.stdout.trim() : '') || 'HEAD'
    const moved =
      name === 'HEAD'
        ? await run(executable, ['reset', '--hard', '--quiet', 'FETCH_HEAD'], { cwd: dir })
        : await run(executable, ['checkout', '--quiet', '-B', name, 'FETCH_HEAD'], { cwd: dir })
    if (!moved.ok) throw new Error(moved.stderr.split('\n').slice(0, 2).join(' ').trim() || moved.message)
  }
  const revision = await run(executable, ['rev-parse', 'HEAD'], { cwd: dir })
  if (!revision.ok) throw new Error('Не удалось определить ревизию после синхронизации')
  const currentBranch = await run(executable, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir })
  const files = await run(executable, ['ls-files'], { cwd: dir })
  return {
    path: dir,
    branch: branch || (currentBranch.ok ? currentBranch.stdout.trim() : ''),
    revision: revision.stdout.trim(),
    files: files.ok ? files.stdout.split('\n').filter((line) => line !== '').length : 0,
    symlinks: 0,
    excluded: 0,
    excludedNames: [],
    changed: true,
    materializeMs: 0,
  }
}

/** Revision of a local folder when it is a checkout. */
export async function localRevisionSystem({ executable, dir }) {
  const result = await run(executable, ['rev-parse', 'HEAD'], { cwd: dir, timeoutMs: 20000 })
  return result.ok ? result.stdout.trim() : ''
}
