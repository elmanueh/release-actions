import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const architectures = ['amd64', 'arm64']

function docker(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Docker exited with ' + result.status)
  return result.stdout
}

// Buildx's resolver reports a missing tag by its exact reference. Fetch failures
// after resolution refer to the content descriptor, not the requested tag.
export function isMissingManifest(message, reference) {
  return message === reference + ': not found' || message === 'ERROR: ' + reference + ': not found'
}

function assertDigest(digest) {
  if (!/^sha256:[a-f0-9]{64}$/.test(digest || '')) throw new Error('Invalid image digest.')
  return digest
}

function verifyArchitecture(reference, architecture, { tag, revision, source, component }, run) {
  const config = JSON.parse(run(['buildx', 'imagetools', 'inspect', reference, '--format', '{{json .Image}}']))
  const labels = config.config?.Labels || {}
  if (
    config.os !== 'linux' ||
    config.architecture !== architecture ||
    labels['org.opencontainers.image.version'] !== tag.slice(1) ||
    labels['org.opencontainers.image.revision'] !== revision ||
    labels['org.opencontainers.image.source'] !== source ||
    (labels['io.release-actions.component'] || '') !== (component || '')
  ) {
    throw new Error(
      'Existing ' + architecture + ' image does not match this release and commit; it will not be overwritten.'
    )
  }
}

// Validate the index structure separately from the immutable child configurations.
function runtimeChildren(manifest) {
  if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.manifests)) throw new Error('Expected Linux image index.')
  const runtime = manifest.manifests.filter((item) => item.platform?.os === 'linux')
  const actual = runtime.map((item) => item.platform.architecture).sort()
  if (JSON.stringify(actual) !== JSON.stringify(architectures)) {
    throw new Error(
      'Expected Linux ' + architectures.join(', ') + '; got ' + (actual.join(', ') || 'no platforms') + '.'
    )
  }
  const children = Object.fromEntries(runtime.map((item) => [item.platform.architecture, assertDigest(item.digest)]))
  if (new Set(Object.values(children)).size !== architectures.length) throw new Error('Duplicate runtime digest.')
  for (const item of manifest.manifests) {
    if (item.platform?.os === 'linux') continue
    assertDigest(item.digest)
    if (
      item.platform?.os !== 'unknown' ||
      item.platform?.architecture !== 'unknown' ||
      item.annotations?.['vnd.docker.reference.type'] !== 'attestation-manifest' ||
      !Object.values(children).includes(item.annotations?.['vnd.docker.reference.digest'])
    ) {
      throw new Error('Unexpected non-Linux manifest in the release image.')
    }
  }
  return children
}

export function inspectRelease(identity, run = docker) {
  const reference = identity.image + ':' + identity.tag
  let raw
  try {
    raw = run(['buildx', 'imagetools', 'inspect', reference, '--raw'])
  } catch (error) {
    if (isMissingManifest(error.message, reference)) return null
    throw new Error('Cannot safely inspect ' + reference + ': ' + error.message)
  }
  const digest = 'sha256:' + createHash('sha256').update(raw).digest('hex')
  const children = runtimeChildren(JSON.parse(raw))
  for (const arch of architectures) {
    verifyArchitecture(identity.image + '@' + children[arch], arch, identity, run)
  }
  return digest
}

function identity(env = process.env) {
  const component = env.COMPONENT || ''
  const tag = env.GIT_TAG?.split('/').at(-1)
  if (component && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(component)) throw new Error('Invalid component name.')
  if (
    !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag || '') ||
    env.GIT_TAG !== (component ? component + '/' : '') + tag
  )
    throw new Error('Invalid release tag.')
  return {
    image: 'ghcr.io/' + env.GITHUB_REPOSITORY.toLowerCase() + (component ? '-' + component : ''),
    component,
    tag,
    revision: env.GITHUB_SHA,
    source: env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY
  }
}

function writeResult(release, digest, state) {
  appendFileSync(process.env.GITHUB_OUTPUT, 'manifest-digest=' + (digest || '') + '\n')
  if (digest) {
    const reference = release.image + ':' + release.tag + '@' + digest
    console.log(state + ': ' + reference)
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### ' + state + '\n\n' + reference + '\n')
  }
}

export function verifyPublication(release, expected, run = docker) {
  assertDigest(expected)
  const digest = inspectRelease(release, run)
  if (digest !== expected) throw new Error('Published digest does not match Docker GitHub Builder output.')
  return digest
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const release = identity()
  if (process.argv[2] === 'verify') {
    writeResult(release, verifyPublication(release, process.env.EXPECTED_DIGEST), 'Published image')
  } else {
    const digest = inspectRelease(release)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        'image-name=' + release.image,
        'image-tag=' + release.tag,
        'version=' + release.tag.slice(1),
        'scope=' + (release.component ? 'component-' + release.component : 'global'),
        ''
      ].join('\n')
    )
    writeResult(release, digest, 'Already published')
  }
}
