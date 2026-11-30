import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { parse } from 'yaml'

const yaml = (path) => parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'))
const workflowCall = (workflow) => workflow.on && Object.hasOwn(workflow.on, 'workflow_call')
const workflowFiles = (directory) =>
  readdirSync(new URL('../' + directory + '/', import.meta.url)).filter((name) => /\.ya?ml$/.test(name))
const release = yaml('.github/workflows/release.yml')
const contract = release.on.workflow_call
const needs = (job) => [job.needs ?? []].flat()

test('release.yml is the only public reusable workflow and preserves its input and output contract', () => {
  const publicNames = workflowFiles('.github/workflows').filter((name) =>
    workflowCall(yaml('.github/workflows/' + name))
  )
  assert.deepEqual(publicNames, ['release.yml'])
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(contract.inputs).map(([name, spec]) => [
        name,
        { type: spec.type, default: spec.default, required: spec.required ?? false }
      ])
    ),
    {
      docker: { type: 'boolean', default: true, required: false },
      component: { type: 'string', default: '', required: false },
      directory: { type: 'string', default: '.', required: false },
      context: { type: 'string', default: '', required: false },
      dockerfile: { type: 'string', default: '', required: false }
    }
  )
  assert.deepEqual(Object.keys(contract.outputs).sort(), ['image-name', 'manifest-digest', 'tag'])
  for (const output of Object.values(contract.outputs)) assert.ok(output.value)
})

test('Git-only callers do not need permissions beyond contents write', () => {
  const grants = [release.permissions, ...Object.values(release.jobs).map((job) => job.permissions)]
  for (const grant of grants) {
    if (grant === undefined) continue
    assert.equal(typeof grant, 'object')
    for (const [scope, access] of Object.entries(grant)) {
      assert.ok(scope === 'contents' || access === 'none', 'Unexpected permission: ' + scope)
    }
  }
  assert.ok(grants.some((grant) => grant?.contents === 'write'))
})

test('Docker publication retains native Linux AMD64 and ARM64 and exact version tags', () => {
  const entry = Object.entries(release.jobs).find(([, job]) => job.uses?.startsWith('docker/github-builder/'))
  assert.ok(entry, 'Expected the configured Docker builder')
  const [builderId, builder] = entry
  assert.deepEqual(builder.with.platforms.split(',').sort(), ['linux/amd64', 'linux/arm64'])
  assert.match(builder.with.runner, /linux\/arm64=ubuntu-.*-arm/)
  assert.equal(builder.with.push, true)
  assert.match(builder.with['meta-flavor'], /latest=false/)
  assert.match(builder.with['meta-tags'], /^type=raw,value=/)
  assert.match(builder.if, /manifest-digest\s*==\s*''/)
  assert.match(builder.uses, /@[a-f0-9]{40}$/)
  const preflight = needs(builder)
    .map((id) => release.jobs[id])
    .find((job) => job?.outputs?.['manifest-digest'])
  assert.ok(preflight, 'Docker build must depend on a registry preflight')
  assert.match(preflight.if, /inputs\.docker/)
  assert.match(preflight.if, /outputs\.tag\s*!=\s*''/)
  const verification = Object.values(release.jobs).find(
    (job) => needs(job).includes(builderId) && job.outputs?.['manifest-digest']
  )
  assert.ok(verification, 'The published image must be verified after the build')
  assert.ok(
    verification.steps.some((step) =>
      Object.values(step.env ?? {}).some(
        (value) => typeof value === 'string' && value.includes('needs.' + builderId + '.outputs.digest')
      )
    ),
    'Verification must receive the digest produced by the builder'
  )
})

test('the tool publishes itself only after CI on a manual main run', () => {
  const workflows = workflowFiles('.github/workflows').map((file) => yaml('.github/workflows/' + file))
  const caller = workflows.find((workflow) =>
    Object.values(workflow.jobs).some((job) => job.uses === './.github/workflows/release.yml')
  )
  assert.ok(caller)
  assert.ok(Object.hasOwn(caller.on, 'workflow_dispatch'))
  const [publicationId, publication] = Object.entries(caller.jobs).find(
    ([, job]) => job.uses === './.github/workflows/release.yml'
  )
  assert.equal(publication.with?.docker, false)
  assert.match(publication.if, /workflow_dispatch/)
  assert.match(publication.if, /refs\/heads\/main/)
  assert.ok(
    needs(publication).some((id) => caller.jobs[id]?.steps?.length),
    'Publication must depend on CI'
  )
  assert.ok(
    Object.values(caller.jobs).some(
      (job) =>
        needs(job).includes(publicationId) &&
        job.permissions?.contents === 'write' &&
        /outputs\.tag\s*!=\s*''/.test(job.if ?? '')
    ),
    'A generated release must gate the major alias update'
  )
})

test('consumer examples use the public contract and gate publication on read-only CI', () => {
  const examples = readdirSync(new URL('../examples/', import.meta.url), { withFileTypes: true }).filter((entry) =>
    entry.isDirectory()
  )
  const modes = new Set()
  for (const { name } of examples) {
    const prefix = 'examples/' + name + '/'
    const workflows = workflowFiles('examples/' + name).map((file) => [file, yaml(prefix + file)])
    const callers = workflows.flatMap(([, workflow]) =>
      Object.values(workflow.jobs)
        .filter((job) => /release-actions\/\.github\/workflows\/release\.yml@v1$/.test(job.uses ?? ''))
        .map((job) => ({ workflow, job }))
    )
    assert.ok(callers.length, name + ' must demonstrate the public release workflow')
    for (const { workflow, job } of callers) {
      assert.deepEqual(typeof workflow.on === 'string' ? [workflow.on] : Object.keys(workflow.on), [
        'workflow_dispatch'
      ])
      const inputs = job.with ?? {}
      for (const input of Object.keys(inputs)) assert.ok(Object.hasOwn(contract.inputs, input), input)
      assert.equal((job.permissions ?? workflow.permissions)?.contents, 'write')
      const docker = inputs.docker ?? contract.inputs.docker.default
      modes.add(docker ? (inputs.component ? 'components' : 'docker') : 'git')
      if (docker) assert.equal((job.permissions ?? workflow.permissions)?.packages, 'write')
      else assert.notEqual((job.permissions ?? workflow.permissions)?.packages, 'write')
      const prerequisites = needs(job).map((id) => workflow.jobs[id])
      const validation = prerequisites.find((prerequisite) => prerequisite?.uses?.startsWith('./.github/workflows/'))
      assert.ok(validation, 'Publication must depend on CI')
      const filename = validation.uses.split('/').at(-1)
      const ci = workflows.find(([file]) => file === filename)?.[1]
      assert.ok(ci && workflowCall(ci), 'CI must be reusable')
      assert.equal(ci.permissions?.contents, 'read')
      assert.ok(!Object.keys(ci.on.workflow_call?.inputs ?? {}).length, 'CI must not depend on release inputs')
      assert.match([job.if, validation.if].join(' '), /refs\/heads\/main/)
    }
  }
  assert.deepEqual([...modes].sort(), ['components', 'docker', 'git'])
})
