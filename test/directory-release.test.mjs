import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import {
  analyzeCommits,
  directoryCommits,
  generateNotes,
  validateDirectory
} from '../src/release/directory-release.mjs'
import { createRelease, isolatedRelease } from '../src/release/release.mjs'
import semanticRelease from 'semantic-release'

const logger = { log() {}, error() {}, warn() {}, success() {} }

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'directory-release-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git(['init', '--quiet', '--initial-branch=main'])
  git(['config', 'user.name', 'Release Tests'])
  git(['config', 'user.email', 'release@example.com'])
  git(['config', 'commit.gpgsign', 'false'])
  const commit = (message, files) => {
    for (const file of files) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true })
      writeFileSync(join(cwd, file), message)
    }
    git(['add', '.'])
    git(['commit', '--quiet', '-m', message])
    return { hash: git(['rev-parse', 'HEAD']), message }
  }
  return { cwd, git, commit }
}

test('only commits in the selected directory affect the version; root includes everything', async (t) => {
  const { cwd, commit } = repository(t)
  const options = { worktree: cwd, directory: 'api' }
  const first = commit('chore: initial source', ['api/src/index.js'])
  const fix = commit('fix: update nested source', ['api/src/deep/index.js'])
  const other = commit('feat!: unrelated change', ['api-other/src/index.js', 'worker/src/index.js'])
  const docs = commit('docs: update README', ['README.md'])
  const maintenance = commit('chore: update dependencies', ['api/package.json'])
  const feature = commit('feat: add endpoint', ['api/src/index.js'])
  const breaking = commit('fix!: change interface', ['api/src/index.js'])
  const type = (commits, selected = options) => analyzeCommits(selected, { commits, logger, env: process.env })
  assert.equal(await type([first]), 'patch')
  assert.equal(await type([fix, other, docs]), 'patch')
  assert.equal(await type([other, docs]), null)
  assert.equal(await type([maintenance]), 'patch')
  assert.equal(await type([feature]), 'minor')
  assert.equal(await type([feature, breaking]), 'major')
  assert.equal(await type([docs], { ...options, directory: '.' }), 'patch')
  assert.deepEqual(directoryCommits([fix, other, docs, maintenance], options), [fix, maintenance])
})

test('official preset generates scoped notes and includes maintenance and non-conventional changes', async (t) => {
  const { cwd, commit } = repository(t)
  const feature = commit('feat(api): add endpoint', ['api/main.js'])
  const breaking = commit('fix(api)!: replace interface', ['api/main.js'])
  const docs = commit('docs: explain setup', ['api/README.md'])
  const plain = commit('Update configuration', ['api/config.json'])
  const other = commit('feat: unrelated worker', ['worker/main.js'])
  const isolated = mkdtempSync(join(tmpdir(), 'preset-notes-'))
  t.after(() => rmSync(isolated, { recursive: true, force: true }))
  const result = await generateNotes(
    { worktree: cwd, directory: 'api' },
    {
      cwd: isolated,
      commits: [other, plain, docs, breaking, feature],
      options: { repositoryUrl: 'https://github.com/example/app.git' },
      lastRelease: {},
      nextRelease: { version: '1.0.0', gitTag: 'api/v1.0.0', gitHead: other.hash },
      env: process.env,
      logger
    }
  )
  assert.match(result, /add endpoint/)
  assert.match(result, /replace interface/)
  assert.match(result, /BREAKING CHANGES/i)
  assert.match(result, /explain setup/)
  assert.match(result, /### Other Changes/)
  assert.match(result, /Update configuration/)
  assert.ok(result.includes('https://github.com/example/app/commit/' + plain.hash))
  assert.doesNotMatch(result, /unrelated worker/)
})

test('native notes show all standard types and keep the official revert filter', async (t) => {
  const { cwd, git, commit } = repository(t)
  const earlier = commit('feat: previously released feature', ['api/old.js'])
  git(['revert', '--no-edit', earlier.hash])
  const olderRevert = { hash: git(['rev-parse', 'HEAD']), message: git(['log', '-1', '--format=%B']) }
  const transient = commit('feat: temporary payment', ['api/payment.js'])
  git(['revert', '--no-edit', transient.hash])
  const reverted = { hash: git(['rev-parse', 'HEAD']), message: git(['log', '-1', '--format=%B']) }
  const categories = [
    ['feat', 'Features'],
    ['feature', 'Features'],
    ['fix', 'Bug Fixes'],
    ['perf', 'Other Changes'],
    ['docs', 'Other Changes'],
    ['style', 'Other Changes'],
    ['chore', 'Other Changes'],
    ['refactor', 'Other Changes'],
    ['test', 'Other Changes'],
    ['build', 'Other Changes'],
    ['ci', 'Other Changes']
  ]
  const changes = categories.map(([type]) => commit(type + ': retained ' + type, ['api/' + type + '.js']))
  const plain = commit('Update configuration', ['api/config.json'])
  const unknown = commit('custom: unknown change', ['api/custom.js'])
  const isolated = mkdtempSync(join(tmpdir(), 'preset-notes-'))
  t.after(() => rmSync(isolated, { recursive: true, force: true }))
  const result = await generateNotes(
    { worktree: cwd, directory: 'api' },
    {
      cwd: isolated,
      commits: [unknown, plain, ...changes.reverse(), reverted, transient, olderRevert],
      options: { repositoryUrl: 'https://github.com/example/app.git' },
      lastRelease: { gitHead: earlier.hash, gitTag: 'api/v1.0.0' },
      nextRelease: { version: '1.1.0', gitTag: 'api/v1.1.0', gitHead: unknown.hash },
      env: process.env,
      logger
    }
  )
  const sections = Object.fromEntries(
    Array.from(result.matchAll(/^### (.+)\r?\n([\s\S]*?)(?=^### |(?![\s\S]))/gm), ([, title, body]) => [title, body])
  )
  assert.deepEqual(Object.keys(sections), ['Features', 'Bug Fixes', 'Other Changes'])
  for (const [type, section] of categories) {
    assert.ok(sections[section].includes('retained ' + type + ' ('), type)
  }
  assert.match(sections['Other Changes'], /previously released feature/)
  assert.match(sections['Other Changes'], /Update configuration/)
  assert.doesNotMatch(result, /temporary payment|unknown change/)
  assert.ok(!result.includes(transient.hash))
  assert.ok(!result.includes(reverted.hash))
  assert.ok(result.includes('https://github.com/example/app/commit/' + olderRevert.hash))
  assert.ok(result.includes('https://github.com/example/app/commit/' + plain.hash))
})

test('directory is a literal repository-relative folder, not a glob or path list', () => {
  for (const value of ['.', 'api', 'services/api', 'folder with spaces']) assert.equal(validateDirectory(value), value)
  for (const value of [
    '',
    '/absolute',
    '../other',
    'a/../b',
    'a/**',
    'a\nb',
    ':(exclude)api',
    'C:\\app',
    'a?b',
    'a[b]'
  ]) {
    assert.throws(() => validateDirectory(value), /repository-relative/)
  }
})

test('an existing tag is not recovered when Semantic Release returns no version', async (t) => {
  const { cwd, git, commit } = repository(t)
  commit('feat: initial', ['api/main.js'])
  git(['tag', 'api/v1.2.0'])
  assert.equal(
    await createRelease({
      cwd,
      env: {},
      component: 'api',
      directory: 'api',
      run: async () => false
    }),
    undefined
  )
})

test('real Semantic Release versions directories independently, including components sharing one directory', async (t) => {
  const { cwd, git, commit } = repository(t)
  const remote = mkdtempSync(join(tmpdir(), 'directory-release-remote-'))
  t.after(() => rmSync(remote, { recursive: true, force: true }))
  execFileSync('git', ['init', '--bare', '--quiet', '--initial-branch=main', remote])
  git(['remote', 'add', 'origin', remote])
  commit('chore: initial source', ['api/service.js', 'worker/service.js'])
  git(['push', '--quiet', '-u', 'origin', 'main'])
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(GITHUB_|CI$|CONTINUOUS_INTEGRATION$|TF_BUILD$|BUILD_NUMBER$|RUN_ID$)/.test(key)
    )
  )
  const release = async (component, directory) => {
    const result = await isolatedRelease({
      gitDirectory: git(['rev-parse', '--absolute-git-dir']),
      worktree: cwd,
      env: {
        ...env,
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: git(['rev-parse', 'HEAD']),
        GITHUB_WORKSPACE: cwd,
        GIT_AUTHOR_NAME: 'Release Tests',
        GIT_AUTHOR_EMAIL: 'release@example.com',
        GIT_COMMITTER_NAME: 'Release Tests',
        GIT_COMMITTER_EMAIL: 'release@example.com'
      },
      repositoryUrl: pathToFileURL(remote).href,
      component,
      directory,
      run: (config, context) =>
        semanticRelease(
          {
            ...config,
            plugins: [config.plugins[0]]
          },
          context
        )
    })
    return result?.nextRelease?.gitTag
  }
  const push = () => git(['push', '--quiet', 'origin', 'main'])
  assert.equal(await release('api', 'api'), 'api/v1.0.0')
  assert.equal(await release('api-secondary', 'api'), 'api-secondary/v1.0.0')
  assert.equal(await release('worker', 'worker'), 'worker/v1.0.0')
  assert.equal(await release('', '.'), 'v1.0.0')
  assert.equal(git(['rev-parse', 'v1.0.0']), git(['rev-parse', 'HEAD']))
  assert.equal(git(['ls-remote', '--tags', 'origin', 'refs/tags/v1.0.0']).split('\t')[0], git(['rev-parse', 'HEAD']))

  commit('chore: update API configuration', ['api/config.json'])
  push()
  assert.equal(await release('api', 'api'), 'api/v1.0.1')
  assert.equal(await release('api-secondary', 'api'), 'api-secondary/v1.0.1')
  assert.equal(await release('worker', 'worker'), undefined)
  assert.equal(await release('', '.'), 'v1.0.1')

  const transient = commit('feat: temporary change', ['api/service.js'])
  git(['revert', '--no-edit', transient.hash])
  push()
  assert.equal(await release('api', 'api'), undefined)
  assert.equal(await release('', '.'), undefined)

  commit('docs: update root README', ['README.md'])
  push()
  assert.equal(await release('api', 'api'), undefined)
  assert.equal(await release('worker', 'worker'), undefined)
  assert.equal(await release('', '.'), 'v1.0.2')
})

test('scoped commit detection handles cross-directory renames, deletion and first-parent merges', (t) => {
  const { cwd, git, commit } = repository(t)
  const root = commit('chore: initial source', ['api/main.js', 'worker/main.js'])
  const outside = commit('feat: update worker', ['worker/main.js'])
  const both = commit('fix: shared change', ['api/main.js', 'worker/main.js'])
  git(['mv', 'api/main.js', 'worker/moved.js'])
  git(['commit', '--quiet', '-m', 'refactor: move file'])
  const renamed = { hash: git(['rev-parse', 'HEAD']), message: 'refactor: move file' }
  const restored = commit('fix: restore API', ['api/main.js'])
  git(['checkout', '--quiet', '-b', 'feature'])
  const side = commit('feat: worker feature', ['worker/feature.js'])
  git(['checkout', '--quiet', 'main'])
  const main = commit('fix: main branch API', ['api/main.js'])
  git(['merge', '--no-ff', '--no-commit', 'feature'])
  writeFileSync(join(cwd, 'api/main.js'), 'merge resolution')
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'fix: merge with API resolution'])
  const merge = { hash: git(['rev-parse', 'HEAD']), message: 'fix: merge with API resolution' }
  git(['checkout', '--quiet', '-b', 'worker-only'])
  const sideOnly = commit('feat: another worker feature', ['worker/another.js'])
  git(['checkout', '--quiet', 'main'])
  git(['merge', '--no-ff', '--quiet', 'worker-only', '-m', 'chore: worker-only merge'])
  const mergeOnly = { hash: git(['rev-parse', 'HEAD']), message: 'chore: worker-only merge' }
  git(['rm', '--quiet', 'api/main.js'])
  git(['commit', '--quiet', '-m', 'fix: remove final API file'])
  const deleted = { hash: git(['rev-parse', 'HEAD']), message: 'fix: remove final API file' }
  git(['commit', '--quiet', '--allow-empty', '-m', 'chore: empty'])
  const empty = { hash: git(['rev-parse', 'HEAD']), message: 'chore: empty' }
  const commits = [empty, deleted, mergeOnly, sideOnly, merge, main, side, restored, renamed, both, outside, root]

  assert.deepEqual(directoryCommits(commits, { directory: 'api', worktree: cwd }), [
    deleted,
    merge,
    main,
    restored,
    renamed,
    both,
    root
  ])
  assert.deepEqual(directoryCommits(commits, { directory: 'worker', worktree: cwd }), [
    mergeOnly,
    sideOnly,
    merge,
    side,
    renamed,
    both,
    outside,
    root
  ])
  assert.deepEqual(directoryCommits(commits, { directory: 'missing', worktree: cwd }), [])
  assert.deepEqual(directoryCommits(commits, { directory: '.', worktree: cwd }), commits)
})

test('net change detection skips equal trees, detects final deletion and rejects Git errors', async (t) => {
  const { cwd, git, commit } = repository(t)
  const first = commit('feat: initial API', ['api/main.js'])
  const outside = commit('feat: unrelated worker', ['worker/main.js'])
  const options = { directory: 'api', worktree: cwd }
  const context = { commits: [outside], logger, env: process.env, lastRelease: { gitHead: first.hash } }

  assert.equal(await analyzeCommits(options, context), null)
  git(['rm', '--quiet', 'api/main.js'])
  git(['commit', '--quiet', '-m', 'fix: delete final API file'])
  const deleted = { hash: git(['rev-parse', 'HEAD']), message: 'fix: delete final API file' }
  assert.equal(await analyzeCommits(options, { ...context, commits: [deleted, outside] }), 'patch')
  await assert.rejects(
    analyzeCommits(options, { ...context, lastRelease: { gitHead: 'not-a-real-commit' } }),
    /git diff|bad revision|unknown revision|invalid object/i
  )
})

test('oversized release notes omit entire commits including multiline breaking notes', async () => {
  const commits = Array.from({ length: 400 }, (_, index) => {
    const id = String(index).padStart(4, '0')
    return {
      hash: (index + 1).toString(16).padStart(40, '0'),
      message: 'fix!: subject-' + id + '\n\nBREAKING CHANGE: first-' + id + '\n' + 'é word '.repeat(60) + '\nlast-' + id
    }
  })
  const head = commits[0].hash
  const context = {
    cwd: process.cwd(),
    commits,
    options: { repositoryUrl: 'https://github.com/example/app.git' },
    lastRelease: {},
    nextRelease: { version: '1.0.0', gitTag: 'v1.0.0', gitHead: head },
    env: process.env,
    logger
  }
  const result = await generateNotes({ directory: '.', worktree: process.cwd() }, context)
  assert.ok(Buffer.byteLength(result, 'utf8') <= 120000)
  assert.match(result, /subject-0000/)
  assert.doesNotMatch(result, /subject-0399/)
  for (let index = 0; index < commits.length; index++) {
    const id = String(index).padStart(4, '0')
    const included = result.includes('subject-' + id)
    assert.equal(result.includes('first-' + id), included)
    assert.equal(result.includes('last-' + id), included)
  }
  assert.ok(result.includes('https://github.com/example/app/commits/' + head))
})
