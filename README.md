# Release Actions

Centralized release workflows for the elmanueh ecosystem. Public for transparency, not intended as a general-purpose release platform.

**Public entry point:** `.github/workflows/release.yml`. Semantic Release creates the exact Git tag and GitHub Release. By default, the workflow also publishes a verified Linux AMD64/ARM64 image in GHCR. Set `docker: false` for a Git-only release. The public workflow path stays stable within a major version.

Applications own their CI, with exactly two workflows: ci.yml (no inputs, validates the entire application) and release.yml (manual dispatch, calls CI once and releases components in parallel). A release watches one repository-relative directory, the root by default. Releases are manually dispatched from main after successful CI. Docker GitHub Builder handles native multi-platform builds and publishes exact version tags. Release Actions checks existing tags before building and verifies the final manifest and digest; see the documented retry limitation.

```yaml
release:
  name: Publish application
  needs: ci

  permissions:
    contents: write
    packages: write

  uses: elmanueh/release-actions/.github/workflows/release.yml@v1
```

Git-only consumers set `docker: false` and need only `contents: write`. A multi-component consumer sets `component` and `directory`; Docker context defaults to that directory, and the Dockerfile defaults to `Dockerfile` inside the context. Override `context` or `dockerfile` only when necessary. Changes to any tracked file in the selected directory can trigger a version. There are no path lists or shared-input rules.

Consumers use the reusable workflow through its major Git alias. This alias is separate from application image tags. Exact release tags remain immutable.

See [configuration and conventions](docs/configuration.md), [troubleshooting](docs/troubleshooting.md) and the three [examples](examples/). Each example's workflow files belong in the consumer's .github/workflows directory. The examples use pnpm; the multi-component example assumes independent api and worker directories, each with its own package.json (including packageManager), pnpm-lock.yaml and Dockerfile. No shared workspace is required. Consumers may use other package managers in their own CI and Dockerfiles.

## Development

Use Node.js and pnpm. Run `pnpm install --frozen-lockfile` and `pnpm test`. The tool's pipeline.yml validates pushes and pull requests, and publishes the tool and updates its major alias only on manual dispatch from main after successful CI. There are no external support or compatibility guarantees.
