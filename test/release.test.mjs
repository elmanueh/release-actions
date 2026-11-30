import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, rmdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import getConfig from '../node_modules/semantic-release/lib/get-config.js'
import { isolatedRelease } from '../src/release/release.mjs'
import { createRelease, validateDockerPaths } from '../src/release/release.mjs'

import { analyzeCommits } from '@semantic-release/commit-analyzer'
import { analyzerOptions, githubPlugin } from '../src/release/release-config.mjs'
import githubSuccess from '../node_modules/@semantic-release/github/lib/success.js'
import githubFail from '../node_modules/@semantic-release/github/lib/fail.js'

const analyze = (messages) =>
  analyzeCommits(analyzerOptions, {
    cwd: process.cwd(),
    commits: messages.map((message, index) => ({ message, hash: String(index) })),
    logger: { log() {} }
  })

for (const [name, messages, expected] of [
  ['fix creates a patch', ['fix: repair health check'], 'patch'],
  ['perf creates a patch', ['perf: optimize health check'], 'patch'],
  ['feat creates a minor', ['feat(api): add endpoint'], 'minor'],
  ['breaking feat header creates a major', ['feat!: replace response format'], 'major'],
  ['breaking scoped fix creates a major', ['fix(api)!: change authentication'], 'major'],
  ['breaking footer creates a major', ['feat: replace API\n\nBREAKING CHANGE: old endpoints removed'], 'major'],
  ['exclamation mark in subject is not breaking', ['fix: handle wow!: internally'], 'patch'],
  ['hyphenated breaking footer creates a major', ['fix: remove field\n\nBREAKING-CHANGE: incompatible field'], 'major'],
  ['maintenance commits create a patch', ['docs: explain installation', 'chore: update tooling'], 'patch'],
  ['highest change wins', ['fix: repair request', 'feat: add route', 'feat!: remove old route'], 'major']
]) {
  test(name, async () => {
    const result = await analyze(messages)

    assert.equal(result, expected)
  })
}

test('application dryRun, extensions and executable config cannot affect centralized release', async () => {
  const caller = mkdtempSync(join(tmpdir(), 'release-config-caller-'))
  writeFileSync(
    join(caller, 'package.json'),
    JSON.stringify({ release: { dryRun: true, extends: ['missing-module'] } })
  )
  writeFileSync(join(caller, '.releaserc.cjs'), 'throw new Error("Application release config must not execute")')

  const gitDirectory = resolve(execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim())

  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

  let isolatedDirectory
  let observed

  try {
    await isolatedRelease({
      gitDirectory,
      worktree: caller,
      env: process.env,
      repositoryUrl: 'https://github.com/example/app.git',
      run: async (options, context) => {
        isolatedDirectory = context.cwd
        const loaded = await getConfig(
          { ...context, logger: { log() {}, success() {}, error() {}, warn() {} } },
          options
        )
        // Execute semantic-release's real prepare pipeline, which reads HEAD
        // without forwarding context.env to Git.
        await loaded.plugins.prepare({ ...context, nextRelease: { gitHead: head } })
        observed = {
          options: loaded.options,
          worktree: context.env.GIT_WORK_TREE,
          head: execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: context.cwd,
            env: context.env,
            encoding: 'utf8'
          }).trim()
        }
      }
    })

    assert.notEqual(isolatedDirectory, caller)
    assert.equal(observed.options.dryRun, false)
    assert.deepEqual(observed.options.branches, ['main'])
    assert.equal(observed.worktree, caller)
    assert.equal(observed.head, head)
    assert.equal(existsSync(isolatedDirectory), false)
  } finally {
    rmSync(join(caller, 'package.json'))
    rmSync(join(caller, '.releaserc.cjs'))
    rmdirSync(caller)
  }
})

test('release process runs from the tools, not the consumer with cosmiconfig metaconfiguration', (t) => {
  const caller = mkdtempSync(join(tmpdir(), 'release-meta-caller-'))
  t.after(() => rmSync(caller, { recursive: true, force: true }))
  const git = (args) => execFileSync('git', args, { cwd: caller, encoding: 'utf8' }).trim()
  git(['init', '--quiet', '--initial-branch=main'])
  git(['config', 'user.name', 'Release Tests'])
  git(['config', 'user.email', 'release@example.com'])
  git(['config', 'commit.gpgsign', 'false'])
  git(['remote', 'add', 'origin', 'https://github.com/example/app.git'])
  mkdirSync(join(caller, '.config'))
  writeFileSync(join(caller, '.config/config.cjs'), 'throw new Error("Consumer metaconfiguration executed")')
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'feat: initial application'])

  const head = git(['rev-parse', 'HEAD'])
  const tools = fileURLToPath(new URL('../', import.meta.url))
  const script = `
    import assert from 'node:assert/strict'
    import { execFileSync } from 'node:child_process'
    import { createRelease, isolatedRelease } from '${new URL('../src/release/release.mjs', import.meta.url).href}'
    import getConfig from '${new URL('../node_modules/semantic-release/lib/get-config.js', import.meta.url).href}'
    const tag = await createRelease({
      cwd: process.env.GITHUB_WORKSPACE,
      run: (args) => isolatedRelease({
        ...args,
        run: async (options, context) => {
          const loaded = await getConfig(
            { ...context, logger: { log() {}, success() {}, error() {}, warn() {} } },
            options
          )
          assert.equal(loaded.options.dryRun, false)
          assert.equal(context.env.GIT_WORK_TREE, process.env.GITHUB_WORKSPACE)
          assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: context.cwd, env: context.env, encoding: 'utf8'
          }).trim(), process.env.GITHUB_SHA)
          return { nextRelease: { gitTag: 'v1.0.0' } }
        }
      })
    })
    assert.equal(tag, 'v1.0.0')
  `
  const run = (cwd) =>
    spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_WORKSPACE: caller,
        GITHUB_SHA: head,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'example/app'
      }
    })

  // Reproduce the previous action's actual working directory.
  const previous = run(caller)
  assert.notEqual(previous.status, 0)
  assert.match(previous.stderr, /Consumer metaconfiguration executed/)

  // The action now launches Node from its own tools directory.
  const isolated = run(tools)
  assert.equal(isolated.status, 0, isolated.stderr)
})

test('the isolated release boundary rejects invalid directories before invoking Semantic Release', async () => {
  const gitDirectory = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim()
  await assert.rejects(
    isolatedRelease({
      gitDirectory,
      worktree: process.cwd(),
      env: {},
      directory: '../outside',
      run: async () => assert.fail('Semantic Release must not run for an invalid directory')
    }),
    /repository-relative/
  )
  await assert.rejects(createRelease({ env: {}, directory: '../outside' }), /repository-relative/)
})

test('createRelease returns exact Git tag and propagates publication errors', async () => {
  assert.equal(
    await createRelease({
      component: 'api',
      directory: 'src',
      run: async () => ({ nextRelease: { gitTag: 'api/v1.2.3' } })
    }),
    'api/v1.2.3'
  )
  assert.equal(await createRelease({ run: async () => false }), undefined)
  await assert.rejects(
    createRelease({
      run: async () => {
        throw new Error('GitHub publish failed')
      }
    }),
    /GitHub publish failed/
  )
})

test('Docker paths must exist in the selected committed tree before creating a release', (t) => {
  const caller = mkdtempSync(join(tmpdir(), 'release-docker-paths-'))
  t.after(() => rmSync(caller, { recursive: true, force: true }))
  const git = (args) => execFileSync('git', args, { cwd: caller, encoding: 'utf8' }).trim()
  git(['init', '--quiet', '--initial-branch=main'])
  git(['config', 'user.name', 'Release Tests'])
  git(['config', 'user.email', 'release@example.com'])
  git(['config', 'commit.gpgsign', 'false'])
  mkdirSync(join(caller, 'folder with spaces', 'api'), { recursive: true })
  writeFileSync(join(caller, 'Dockerfile'), 'FROM scratch\n')
  writeFileSync(join(caller, 'folder with spaces', 'Dockerfile'), 'FROM scratch\n')
  writeFileSync(join(caller, 'folder with spaces', 'api', 'Custom.Dockerfile'), 'FROM scratch\n')
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'feat: initial application'])
  writeFileSync(join(caller, 'Untracked.Dockerfile'), 'FROM scratch\n')

  assert.deepEqual(validateDockerPaths(caller, '.'), { context: '.', dockerfile: 'Dockerfile' })
  assert.deepEqual(validateDockerPaths(caller, './folder with spaces/'), {
    context: 'folder with spaces',
    dockerfile: 'Dockerfile'
  })
  assert.deepEqual(validateDockerPaths(caller, 'folder with spaces', 'folder with spaces/api/Custom.Dockerfile'), {
    context: 'folder with spaces',
    dockerfile: 'api/Custom.Dockerfile'
  })
  assert.throws(() => validateDockerPaths(caller, 'missing'), /context does not exist/)
  assert.throws(() => validateDockerPaths(caller, 'Dockerfile'), /context does not exist/)
  assert.throws(() => validateDockerPaths(caller, '.', 'Untracked.Dockerfile'), /regular file/)
  assert.throws(() => validateDockerPaths(caller, '.', 'folder with spaces'), /regular file/)

  const output = join(caller, 'output.txt')
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/release/release.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_WORKSPACE: caller,
      GITHUB_SHA: git(['rev-parse', 'HEAD']),
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_OUTPUT: output,
      DOCKER: 'true',
      BUILD_CONTEXT: '.',
      DOCKERFILE: 'Missing.Dockerfile'
    }
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Dockerfile must be a regular file in the release commit/)
  assert.equal(git(['tag', '--list']), '')
  assert.equal(existsSync(output), false)
})

test('GitHub plugin skips issue and pull request writes without deprecated options', async () => {
  const requests = []
  const warnings = []
  class Octokit {
    async request(route) {
      requests.push(route)
      assert.equal(route, 'GET /repos/{owner}/{repo}')
      return { data: { full_name: 'example/app' } }
    }
  }
  const context = {
    env: { GITHUB_TOKEN: 'test-token' },
    options: { repositoryUrl: 'https://github.com/example/app.git' },
    commits: [{ hash: 'abc123', message: 'fix: repair login (closes #1)' }],
    nextRelease: { version: '1.0.1', notes: 'Fix login' },
    releases: [],
    branch: { name: 'main' },
    errors: [new Error('Publication failed')],
    logger: { log() {}, warn: (message) => warnings.push(message) }
  }

  await githubSuccess(githubPlugin[1], context, { Octokit })
  assert.deepEqual(requests, ['GET /repos/{owner}/{repo}'])
  await githubFail(githubPlugin[1], context, { Octokit })
  assert.deepEqual(requests, ['GET /repos/{owner}/{repo}'])
  assert.deepEqual(warnings, [])
})
