/**
 * Filesystem helpers shared by the Git engines and the settings page.
 *
 * The page shows how much disk a repository copy takes, so the walk lives here
 * instead of being repeated in every caller. Sizes are best effort: a missing
 * directory is zero, and a file that disappears mid-walk is skipped.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

const DEFAULT_MAX_ENTRIES = 200000

/** Sum of the file sizes under one directory, in bytes. */
export async function directorySize(dir, options = {}) {
  const root = String(dir ?? '').trim()
  if (root === '') return { bytes: 0, files: 0, truncated: false }
  const limit = Number.isFinite(options.maxEntries) ? options.maxEntries : DEFAULT_MAX_ENTRIES
  const stack = [root]
  let bytes = 0
  let files = 0
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(child)
        continue
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      try {
        const stat = await fsp.lstat(child)
        bytes += stat.size
        files += 1
      } catch {
        // a file that vanished mid-walk must not fail the whole measurement
      }
      if (files >= limit) return { bytes, files, truncated: true }
    }
  }
  return { bytes, files, truncated: false }
}
