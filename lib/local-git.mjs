/**
 * Read a checkout's revision without any Git client.
 *
 * A local folder is used read-only, so the revision must come from its own
 * `.git` files. A worktree, a bare repository and a packed refs file are all
 * handled; anything unreadable simply reports no revision.
 */
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

/** Resolve the Git directory of a checkout, or '' when it is not one. */
async function gitDirOf(directory) {
  const dotGit = path.join(directory, '.git')
  try {
    const info = await stat(dotGit)
    if (info.isDirectory()) return dotGit
    const text = await readFile(dotGit, 'utf8')
    const match = /^gitdir:\s*(.+)$/m.exec(text)
    return match ? path.resolve(directory, match[1].trim()) : ''
  } catch {
    return ''
  }
}

/** Look one ref up in `packed-refs`. */
async function packedRef(gitDir, ref) {
  try {
    const text = await readFile(path.join(gitDir, 'packed-refs'), 'utf8')
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('^')) continue
      const [oid, name] = trimmed.split(' ')
      if (name === ref) return oid
    }
    return ''
  } catch {
    return ''
  }
}

/** Read one ref, preferring the loose file. */
async function readRef(gitDir, ref) {
  try {
    const text = (await readFile(path.join(gitDir, ref), 'utf8')).trim()
    return text.startsWith('ref: ') ? readRef(gitDir, text.slice(5).trim()) : text
  } catch {
    return packedRef(gitDir, ref)
  }
}

/** The commit a local checkout points at, or '' when it cannot be read. */
export async function readLocalGitRevision(directory) {
  if (typeof directory !== 'string' || directory === '') return ''
  const gitDir = await gitDirOf(directory)
  if (gitDir === '') return ''
  try {
    const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
    if (head.startsWith('ref: ')) return await readRef(gitDir, head.slice(5).trim())
    return /^[0-9a-f]{7,40}$/i.test(head) ? head : ''
  } catch {
    return ''
  }
}
