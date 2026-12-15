#!/usr/bin/env node
// Adds a release of this plugin to orca-catalog.json, pinned to a commit and to the content hash
// Orca computes when it installs that commit (see Orca's plugin-content-hash.ts: a sorted,
// length-framed SHA-256 of every tracked file, root .git excluded).
//
//   node tools/catalog-release.mjs [commit] [--changelog "text"]
//
// Run it after committing a version bump, then commit orca-catalog.json. Orca installs exactly
// the files of that commit; users with automatic updates get it 12 hours after it is listed.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, lstatSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const changelogAt = args.indexOf('--changelog')
const changelog = changelogAt >= 0 ? args.splice(changelogAt, 2)[1] : undefined
const commitArg = args[0] || 'HEAD'

const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim()
const commit = git('rev-parse', '--verify', `${commitArg}^{commit}`)
const committedAt = git('show', '-s', '--format=%cI', commit)

/** Orca's hashPluginTree, for a directory holding exactly the commit's files. */
export function hashPluginTree(root) {
  const files = []
  const walk = (dir) => {
    // Plain code-unit order, as Orca sorts (not localeCompare).
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      if (dir === root && e.name === '.git') continue
      const full = join(dir, e.name)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) throw new Error(`symlink not allowed: ${relative(root, full)}`)
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) files.push({ full, size: st.size })
    }
  }
  walk(root)
  const hash = createHash('sha256')
  hash.update('orca-plugin-tree-v1\0')
  const len = (n) => {
    const b = Buffer.alloc(8)
    b.writeBigUInt64BE(BigInt(n))
    hash.update(b)
  }
  for (const f of files) {
    const rel = relative(root, f.full).replaceAll('\\', '/')
    len(Buffer.byteLength(rel, 'utf8'))
    hash.update(rel, 'utf8')
    len(f.size)
    hash.update(readFileSync(f.full))
  }
  return { hash: hash.digest('hex'), files: files.length }
}

// The commit's files exactly as Git stores them (no line-ending conversion), like Orca's install.
const dir = mkdtempSync(join(tmpdir(), 'orca-release-'))
try {
  const archive = execFileSync('git', ['-C', repo, '-c', 'core.autocrlf=false', 'archive', '--format=tar', commit])
  execFileSync('tar', ['-x', '-C', dir], { input: archive })
  const manifest = JSON.parse(readFileSync(join(dir, 'orca-plugin.json'), 'utf8'))
  const { hash, files } = hashPluginTree(dir)
  const minimumOrca = String(manifest.engines?.orca || '').replace(/^>=/, '')
  if (!minimumOrca || minimumOrca === manifest.engines?.orca) throw new Error('engines.orca must be ">=x.y.z"')

  const catalogPath = join(repo, 'orca-catalog.json')
  const catalog = existsSync(catalogPath)
    ? JSON.parse(readFileSync(catalogPath, 'utf8'))
    : {
        $schema: 'https://raw.githubusercontent.com/stablyai/orca/main/docs/schemas/plugins/orca-catalog.v2.schema.json',
        catalogVersion: 2,
        name: 'heychs plugins',
        owner: 'heychs',
        plugins: []
      }
  const id = `heychs.${manifest.id}`
  let entry = catalog.plugins.find((p) => p.id === id)
  if (!entry) {
    entry = {
      id,
      source: { kind: 'git', url: 'https://github.com/heychs/orca-git-graph.git', ref: 'main' },
      description: manifest.description,
      categories: ['git', 'source-control'],
      releases: []
    }
    catalog.plugins.push(entry)
  }
  if (entry.releases.some((r) => r.version === manifest.version)) {
    throw new Error(`version ${manifest.version} is already listed; bump "version" in orca-plugin.json first`)
  }
  const release = {
    version: manifest.version,
    commit,
    contentHash: hash,
    execution: manifest.execution,
    minimumOrca,
    name: manifest.name,
    license: manifest.license,
    repository: 'https://github.com/heychs/orca-git-graph',
    updatedAt: committedAt,
    ...(changelog ? { changelog: changelog.slice(0, 2000) } : {})
  }
  entry.description = manifest.description
  // Newest first; Orca keeps at most 32.
  entry.releases = [release, ...entry.releases].slice(0, 32)
  writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`)
  console.log(`${id} ${manifest.version} → ${commit.slice(0, 10)} (${files} files) ${hash}`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
