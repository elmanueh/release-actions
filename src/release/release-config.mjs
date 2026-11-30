import { createRequire } from 'node:module'
import createPreset, { DEFAULT_COMMIT_TYPES } from 'conventional-changelog-conventionalcommits'

const require = createRequire(import.meta.url)

// Resolve from the tool, not the isolated temporary directory or the consumer.
export const conventionalConfig = {
  config: require.resolve('conventional-changelog-conventionalcommits')
}

export const analyzerOptions = {
  ...conventionalConfig,
  releaseRules: [{ breaking: true, release: 'major' }, { type: 'feat', release: 'minor' }, { release: 'patch' }]
}

export const notesOptions = {
  ...conventionalConfig,
  // The plugin's config loader does not forward presetConfig.
  writerOpts: createPreset({
    types: [
      ...DEFAULT_COMMIT_TYPES.map((type) => ({
        ...type,
        hidden: false,
        section: ['feat', 'feature', 'fix'].includes(type.type) ? type.section : 'Other Changes'
      })),
      { type: '', section: 'Other Changes', hidden: false }
    ]
  }).writer
}

export const githubPlugin = [
  require.resolve('@semantic-release/github'),
  { successCommentCondition: false, failCommentCondition: false }
]
