import { execFileSync, spawnSync } from 'node:child_process'
import { analyzeCommits as analyze } from '@semantic-release/commit-analyzer'
import { generateNotes as notes } from '@semantic-release/release-notes-generator'
import { analyzerOptions, notesOptions } from './release-config.mjs'

export function validateDirectory(directory) {
  if (directory === '.') return directory
  if (
    typeof directory !== 'string' ||
    !directory ||
    /[\\:*?[\]\r\n]/.test(directory) ||
    directory.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error('Directory must be a repository-relative folder or ".".')
  }
  return directory
}

function pathspec(directory) {
  return directory === '.' ? [] : [':(literal)' + directory]
}

export function directoryCommits(commits, { directory, worktree }, env = process.env) {
  if (directory === '.' || !commits.length) return commits
  const result = execFileSync(
    'git',
    [
      'diff-tree',
      '--stdin',
      '--root',
      '--no-renames',
      '--diff-merges=first-parent',
      '-r',
      '--no-patch',
      '--format=%H',
      '--',
      ...pathspec(directory)
    ],
    {
      cwd: worktree,
      env,
      encoding: 'utf8',
      input: commits.map(({ hash }) => hash).join('\n') + '\n',
      maxBuffer: 32 * 1024 * 1024
    }
  )
  const changed = new Set(result.trim().split(/\s+/))
  return commits.filter(({ hash }) => changed.has(hash))
}

export async function analyzeCommits(options, context) {
  const { directory, worktree } = options
  const gitOptions = { cwd: worktree, env: context.env, encoding: 'utf8', input: '' }
  const previous =
    context.lastRelease?.gitHead || execFileSync('git', ['hash-object', '-t', 'tree', '--stdin'], gitOptions).trim()
  const diff = spawnSync(
    'git',
    ['diff', '--quiet', '--no-renames', previous, 'HEAD', '--', ...pathspec(directory)],
    gitOptions
  )
  if (diff.error) throw diff.error
  if (diff.status === 0) return null
  if (diff.status !== 1) throw new Error('git diff failed: ' + (diff.stderr.trim() || diff.signal || diff.status))

  const commits = directoryCommits(context.commits, options, context.env)
  if (!commits.length) return null
  return (await analyze(analyzerOptions, { ...context, commits })) || 'patch'
}

export async function generateNotes(options, context) {
  const commits = directoryCommits(context.commits, options, context.env)
  const scoped = { ...context, commits }
  const body = await notes(notesOptions, scoped)
  // Leave headroom below GitHub's 125,000-character limit, including Unicode.
  const limit = 120000
  if (Buffer.byteLength(body, 'utf8') <= limit) return body

  const repository = new URL(context.options.repositoryUrl.replace(/\.git$/i, ''))
  repository.username = ''
  repository.password = ''
  const previous = context.lastRelease.gitHead
  const current = context.nextRelease.gitHead
  const history = previous
    ? repository.href + '/compare/' + previous + '...' + current
    : repository.href + '/commits/' + current
  const suffix = '\n\n---\n\nRelease notes shortened to fit GitHub. [Complete commit history](' + history + ').\n'

  // Keep the newest commits as complete entries. Filter at the writer stage,
  // after the official revert filter, so omitted commits cannot resurrect
  // reverted changes. Breaking notes and their commit are removed together.
  const render = (count) => {
    const included = new Set(commits.slice(0, count).map(({ hash }) => hash))
    const transform = notesOptions.writerOpts.transform
    return notes(
      {
        ...notesOptions,
        writerOpts: {
          ...notesOptions.writerOpts,
          transform: (commit, writerContext) =>
            included.has(commit.hash) ? transform(commit, writerContext) : undefined
        }
      },
      scoped
    )
  }

  let low = 0
  let high = commits.length - 1
  let best = ''
  while (low <= high) {
    const count = Math.floor((low + high) / 2)
    const candidate = (await render(count)).trimEnd() + suffix
    if (Buffer.byteLength(candidate, 'utf8') <= limit) {
      best = candidate
      low = count + 1
    } else {
      high = count - 1
    }
  }
  return best || suffix.trimStart()
}
