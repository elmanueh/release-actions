import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim()

const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export function updateMajorTag(tag, run = git) {
  if (!stableTag.test(tag ?? '')) throw new Error('Expected a stable release tag.')
  const major = tag.split('.')[0]
  const latest = run(['tag', '--list', `${major}.*.*`, '--sort=-version:refname'])
    .split('\n')
    .find((value) => stableTag.test(value))
  // An older workflow retry must not move consumers back to an older version.
  if (latest !== tag) {
    console.log(`Keep ${major}: ${latest ? latest + ' is the latest stable tag found.' : 'no stable tag found.'}`)
    return false
  }
  run(['push', 'origin', `+refs/tags/${tag}^{commit}:refs/tags/${major}`])
  console.log(`${major} now points to ${tag}.`)
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  updateMajorTag(process.env.RELEASE_TAG)
}
