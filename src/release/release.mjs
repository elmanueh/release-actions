import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, writeFileSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import semanticRelease from 'semantic-release'
import { githubPlugin } from './release-config.mjs'
import { generateNotes, validateDirectory } from './directory-release.mjs'

// Builder uses a remote Git context; its Dockerfile is relative to that context.
function repositoryPath(value) {
  if (
    !value ||
    /[\\\x00-\x1f\x7f]/.test(value) ||
    posix.isAbsolute(value) ||
    /^[A-Za-z]:/.test(value) ||
    value.split('/').includes('..')
  ) {
    throw new Error('Docker paths must be repository-relative and single-line.')
  }
  return posix.normalize(value).replace(/\/$/, '')
}

export function contextDockerfile(context, file = '') {
  context = repositoryPath(context)
  file = repositoryPath(file || posix.join(context, 'Dockerfile'))
  const relative = posix.relative(context, file)
  if (!relative || relative === '..' || relative.startsWith('../')) {
    throw new Error('Dockerfile must be inside the Docker build context.')
  }
  return relative
}

export function validateDockerPaths(cwd, context, file = '') {
  const dockerfile = contextDockerfile(context, file)
  context = repositoryPath(context)
  // Check the committed tree, not untracked files or symlinks on the runner.
  const entry = (path) =>
    execFileSync('git', ['ls-tree', '-z', 'HEAD', '--', ':(literal)' + path], { cwd, encoding: 'utf8' })
  if (context !== '.' && !entry(context).startsWith('040000 tree ')) {
    throw new Error('Docker build context does not exist in the release commit: ' + context)
  }
  const fullPath = posix.join(context, dockerfile)
  if (!/^100(?:644|755) blob /.test(entry(fullPath))) {
    throw new Error('Dockerfile must be a regular file in the release commit: ' + fullPath)
  }
  return { context, dockerfile }
}

export async function isolatedRelease({
  gitDirectory,
  worktree,
  env,
  repositoryUrl,
  component = '',
  directory = '.',
  run = semanticRelease
}) {
  validateDirectory(directory)
  const temporary = mkdtempSync(join(tmpdir(), 'central-semantic-release-'))
  const configFile = join(temporary, '.releaserc.json')
  const gitFile = join(temporary, '.git')
  try {
    writeFileSync(configFile, '{}')
    writeFileSync(gitFile, 'gitdir: ' + gitDirectory + '\n')
    return await run(
      {
        tagFormat: (component ? component + '/' : '') + 'v${version}',
        plugins: [
          [fileURLToPath(new URL('./directory-release.mjs', import.meta.url)), { directory, worktree }],
          githubPlugin
        ],
        branches: ['main'],
        repositoryUrl,
        dryRun: false
      },
      { cwd: temporary, env: { ...env, GIT_DIR: gitDirectory, GIT_WORK_TREE: worktree } }
    )
  } finally {
    rmSync(configFile, { force: true })
    rmSync(gitFile, { force: true })
    rmdirSync(temporary)
  }
}

// Recover only the latest stable component tag at the validated checkout.
// Publishing a tag from an older SHA would build the wrong Docker image.
export async function recoverRelease({ cwd, env, component, directory, request = fetch }) {
  const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim()
  const prefix = component ? component + '/' : ''
  const stable = new RegExp('^' + prefix + 'v(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$')
  const tags = git(['tag', '--merged', 'HEAD', '--sort=-version:refname'])
    .split('\n')
    .filter((tag) => stable.test(tag))
  const [tag, previous] = tags
  const head = git(['rev-parse', 'HEAD'])
  if (!tag || git(['rev-parse', tag + '^{commit}']) !== head) return undefined

  const api = env.GITHUB_API_URL || 'https://api.github.com'
  const endpoint = api + '/repos/' + env.GITHUB_REPOSITORY + '/releases'
  const headers = {
    Authorization: 'Bearer ' + env.GITHUB_TOKEN,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json'
  }
  const response = await request(endpoint + '/tags/' + encodeURIComponent(tag), { headers, redirect: 'error' })
  if (response.status === 404) {
    // Reconstruct the same scoped changelog from the immutable tagged tree.
    const lastRelease = previous ? { gitTag: previous, gitHead: git(['rev-parse', previous + '^{commit}']) } : {}
    const range = previous ? previous + '..' + head : head
    const raw = git(['log', '-z', '--format=%H%x00%B', range])
    const fields = raw.split('\0')
    const commits = []
    for (let i = 0; i + 1 < fields.length; i += 2) {
      commits.push({ hash: fields[i], message: fields[i + 1] })
    }
    const version = tag.slice(prefix.length + 1)
    const body = await generateNotes(
      { directory, worktree: cwd },
      {
        cwd: fileURLToPath(new URL('../../', import.meta.url)),
        env,
        commits,
        lastRelease,
        nextRelease: { gitTag: tag, gitHead: head, version },
        options: { repositoryUrl: env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY + '.git' },
        logger: console
      }
    )
    const created = await request(endpoint, {
      method: 'POST',
      headers,
      redirect: 'error',
      body: JSON.stringify({ tag_name: tag, target_commitish: head, name: tag, body, draft: false, prerelease: false })
    })
    if (!created.ok) throw new Error('Cannot recover GitHub release ' + tag + ': HTTP ' + created.status)
    console.log('Recovered GitHub release: ' + tag)
    return tag
  }
  if (!response.ok) throw new Error('Cannot inspect GitHub release ' + tag + ': HTTP ' + response.status)
  const release = await response.json()
  if (release.tag_name !== tag || release.draft || release.prerelease)
    throw new Error('Unexpected GitHub release state for ' + tag)
  // Reuse the existing registry verification/build workflow; it never overwrites
  // a published image and checks the revision and both architectures.
  return env.DOCKER === 'true' ? tag : false
}

export async function createRelease({
  run = isolatedRelease,
  cwd = process.cwd(),
  env = process.env,
  component = env.COMPONENT || '',
  directory = env.RELEASE_DIRECTORY ?? '.',
  recover = run === isolatedRelease ? recoverRelease : undefined
} = {}) {
  const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  if (component && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(component)) throw new Error('Invalid component name.')
  if (env.GITHUB_SHA && git(['rev-parse', 'HEAD']) !== env.GITHUB_SHA)
    throw new Error('Checkout does not match the validated SHA.')
  validateDirectory(directory)
  if (recover) {
    const recovered = await recover({ cwd, env, component, directory })
    if (recovered !== undefined) return recovered || undefined
  }
  const result = await run({
    gitDirectory: git(['rev-parse', '--absolute-git-dir']),
    worktree: cwd,
    env,
    repositoryUrl: env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY + '.git',
    component,
    directory
  })
  const tag = result?.nextRelease?.gitTag
  if (
    tag &&
    !new RegExp('^' + (component ? component + '/' : '') + 'v(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$').test(tag)
  )
    throw new Error('Expected a stable release tag.')
  return tag
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || process.env.GITHUB_REF !== 'refs/heads/main')
    throw new Error('Dispatch releases manually from main.')
  if (!process.env.GITHUB_WORKSPACE) throw new Error('Missing consumer workspace.')
  const cwd = process.env.GITHUB_WORKSPACE
  const paths =
    process.env.DOCKER === 'true'
      ? validateDockerPaths(
          cwd,
          process.env.BUILD_CONTEXT || process.env.RELEASE_DIRECTORY || '.',
          process.env.DOCKERFILE
        )
      : { context: '', dockerfile: '' }
  const tag = (await createRelease({ cwd })) || ''
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    ['tag=' + tag, 'context=' + paths.context, 'dockerfile=' + paths.dockerfile, ''].join('\n')
  )
  if (!tag) console.log('No release needed.')
}
