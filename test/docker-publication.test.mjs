import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { inspectRelease, isMissingManifest, verifyPublication } from '../src/docker/registry.mjs'
import { contextDockerfile } from '../src/release/release.mjs'

const architectures = ['amd64', 'arm64']
const digest = (character) => `sha256:${character.repeat(64)}`

const release = {
  image: 'ghcr.io/example/app',
  tag: 'v1.2.3',
  revision: 'commit-a',
  source: 'https://github.com/example/app'
}

const children = Object.fromEntries(architectures.map((arch, index) => [arch, digest(String(index + 1))]))

const manifest = {
  schemaVersion: 2,
  mediaType: 'application/vnd.oci.image.index.v1+json',
  manifests: [
    ...architectures.map((arch) => ({ digest: children[arch], platform: { os: 'linux', architecture: arch } })),
    {
      digest: digest('b'),
      platform: { os: 'unknown', architecture: 'unknown' },
      annotations: {
        'vnd.docker.reference.type': 'attestation-manifest',
        'vnd.docker.reference.digest': children.amd64
      }
    }
  ]
}
manifest.digest = `sha256:${createHash('sha256').update(JSON.stringify(manifest)).digest('hex')}`

function registry({
  exists = false,
  inspectionError,
  configRevision = release.revision,
  configVersion = release.tag.slice(1),
  configSource = release.source,
  configComponent,
  descriptor = manifest
} = {}) {
  const calls = []

  const run = (args) => {
    calls.push(args)
    if (args[2] === 'create') throw new Error('Unexpected registry write')
    if (args[5] === '{{json .Image}}') {
      const arch = architectures.find((candidate) => args[3].endsWith(children[candidate]))
      return JSON.stringify({
        os: 'linux',
        architecture: arch,
        config: {
          Labels: {
            'org.opencontainers.image.version': configVersion,
            'org.opencontainers.image.revision': configRevision,
            'org.opencontainers.image.source': configSource,
            'io.release-actions.component': configComponent
          }
        }
      })
    }
    if (inspectionError) throw new Error(inspectionError)
    if (!exists) throw new Error(`ERROR: ${release.image}:${release.tag}: not found`)

    const { digest: ignored, ...raw } = descriptor
    return JSON.stringify(raw)
  }
  return { run, calls }
}

test('only explicit missing-manifest responses authorize publication', () => {
  const reference = `${release.image}:${release.tag}`

  for (const message of [`ERROR: ${reference}: not found`, `${reference}: not found`]) {
    assert.equal(isMissingManifest(message, reference), true)
  }

  for (const message of [
    'unauthorized',
    'denied: manifest unknown',
    'dial tcp: no such host',
    'TLS certificate error',
    'HTTP status code: 503 manifest unknown',
    'timeout',
    'not found',
    'repository does not exist or may require authorization',
    'failed to read Docker configuration',
    'manifest unknown: manifest unknown',
    'no such manifest',
    'failed fetching manifest: manifest unknown',
    `ERROR: ${release.image}@${children.amd64}: not found`,
    `could not fetch content descriptor ${children.amd64} (application/vnd.oci.image.index.v1+json) from remote: not found`,
    `rejecting 41943041 byte manifest for ${reference}: not found`,
    `ERROR: ${reference}: not found\nHTTP 503`,
    `HTTP 403\nERROR: ${reference}: not found`,
    `ERROR: ${reference}: not found\n`,
    'ERROR: ghcr.io/example/another:v1.2.3: not found'
  ]) {
    assert.equal(isMissingManifest(message, reference), false, message)
  }
})

test('only confirmed absence of the requested tag returns the build signal', () => {
  assert.equal(inspectRelease(release, registry().run), null)
})

for (const inspectionError of [
  'unauthorized',
  'network timeout',
  'HTTP 500',
  'unexpected registry error',
  'manifest unknown: manifest unknown',
  'no such manifest',
  `could not fetch content descriptor ${children.amd64} (application/vnd.oci.image.index.v1+json) from remote: not found`,
  `ERROR: ${release.image}:${release.tag}: not found\nHTTP 503`
]) {
  test(`registry failure ${inspectionError} never triggers a manifest write`, () => {
    const mock = registry({ inspectionError })

    assert.throws(() => inspectRelease(release, mock.run), /Cannot safely inspect/)
    assert.ok(!mock.calls.some((args) => args[2] === 'create'))
  })
}

test('a matching existing release is reused without any registry write', () => {
  const mock = registry({ exists: true })
  assert.equal(inspectRelease(release, mock.run), manifest.digest)
  assert.ok(!mock.calls.some((args) => args[2] === 'create'))
})

for (const [name, options] of [
  ['wrong commit', { configRevision: 'another-commit' }],
  ['wrong version', { configVersion: '9.9.9' }],
  ['wrong source', { configSource: 'https://github.com/another/repository' }],
  ['missing platform', { descriptor: { ...manifest, manifests: manifest.manifests.slice(0, 1) } }],
  ['duplicate platform', { descriptor: { ...manifest, manifests: [...manifest.manifests, manifest.manifests[0]] } }]
]) {
  test(`existing release with ${name} is rejected without writing`, () => {
    const mock = registry({ exists: true, ...options })

    assert.throws(() => inspectRelease(release, mock.run), /does not match|Expected Linux/)
    assert.ok(!mock.calls.some((args) => args[2] === 'create'))
  })
}

test('a non-Linux runtime manifest is rejected without writing', () => {
  const mock = registry({
    exists: true,
    descriptor: {
      ...manifest,
      manifests: [...manifest.manifests, { digest: digest('c'), platform: { os: 'windows', architecture: 'amd64' } }]
    }
  })

  assert.throws(() => inspectRelease(release, mock.run), /Unexpected non-Linux/)
  assert.ok(!mock.calls.some((args) => args[2] === 'create'))
})

test('builder output matches the verified published manifest', () => {
  const mock = registry({ exists: true })
  assert.equal(verifyPublication(release, manifest.digest, mock.run), manifest.digest)
})

test('verification rejects a different or missing manifest', () => {
  assert.throws(
    () => verifyPublication(release, digest('c'), registry({ exists: true }).run),
    /Published digest does not match/
  )
  assert.throws(() => verifyPublication(release, manifest.digest, registry().run), /Published digest does not match/)
  assert.throws(() => verifyPublication(release, '', registry({ exists: true }).run), /Invalid image digest/)
})

test('verification rejects incompatible runtime images even if the digest matches', () => {
  assert.throws(
    () => verifyPublication(release, manifest.digest, registry({ exists: true, configRevision: 'other' }).run),
    /does not match/
  )
})

test('Dockerfile path is translated to the remote Git context', () => {
  assert.equal(contextDockerfile('.', 'Dockerfile'), 'Dockerfile')
  assert.equal(contextDockerfile('.'), 'Dockerfile')
  assert.equal(contextDockerfile('api', ''), 'Dockerfile')
  assert.equal(contextDockerfile('services/api'), 'Dockerfile')
  assert.equal(contextDockerfile('services', 'services/api/Custom.Dockerfile'), 'api/Custom.Dockerfile')
  assert.equal(contextDockerfile('api', 'api/Dockerfile'), 'Dockerfile')
  assert.equal(contextDockerfile('services', 'services/api/Dockerfile'), 'api/Dockerfile')
  assert.throws(() => contextDockerfile('api', 'worker/Dockerfile'), /inside/)
  for (const value of ['../shared', 'api/../shared', '/absolute', 'C:/app', 'api\\other', 'api\nother', 'api\rother']) {
    assert.throws(() => contextDockerfile(value), /repository-relative/)
    assert.throws(() => contextDockerfile('.', value), /repository-relative/)
  }
  assert.equal(contextDockerfile('folder with spaces'), 'Dockerfile')
})

test('malformed registry responses cannot be mistaken for absent images', () => {
  assert.throws(() => inspectRelease(release, () => 'not JSON manifest unknown'), SyntaxError)
})

test('an existing tag with a missing child is rejected and never overwritten', () => {
  const mock = registry({ exists: true })

  const original = mock.run
  mock.run = (args) => {
    if (args[5] === '{{json .Image}}') throw new Error('failed fetching child: manifest unknown')
    return original(args)
  }
  assert.throws(() => inspectRelease(release, mock.run), /failed fetching child/)
  assert.ok(!mock.calls.some((args) => args[2] === 'create'))
})

test('existing manifest is fetched once and children are inspected by digest', () => {
  const mock = registry({ exists: true })

  const result = inspectRelease(release, mock.run)

  assert.equal(result, manifest.digest)
  assert.equal(mock.calls.filter((args) => args[4] === '--raw').length, 1)
  for (const architecture of architectures) {
    assert.ok(
      mock.calls.some(
        (args) => args[3] === `${release.image}@${children[architecture]}` && args[5] === '{{json .Image}}'
      )
    )
  }
})

test('published component must match the requested component', () => {
  const componentRelease = { ...release, component: 'api', image: release.image + '-api' }
  const matching = registry({ exists: true, configComponent: 'api' })
  assert.equal(inspectRelease(componentRelease, matching.run), manifest.digest)
  for (const configComponent of [undefined, 'worker']) {
    const mock = registry({ exists: true, configComponent })
    assert.throws(() => inspectRelease(componentRelease, mock.run), /does not match/)
    assert.ok(!mock.calls.some((args) => args[2] === 'create'))
  }
})

test('global images reject an unexpected component label', () => {
  assert.throws(() => inspectRelease(release, registry({ exists: true, configComponent: 'api' }).run), /does not match/)
})

test('a Windows descriptor cannot masquerade as an attestation', () => {
  const bad = { ...manifest.manifests[2], platform: { os: 'windows', architecture: 'amd64' } }
  assert.throws(
    () =>
      inspectRelease(
        release,
        registry({ exists: true, descriptor: { ...manifest, manifests: [...manifest.manifests.slice(0, 2), bad] } }).run
      ),
    /Unexpected non-Linux/
  )
})
