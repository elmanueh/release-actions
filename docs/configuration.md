# Release conventions

## 1. General

GitHub Actions, main, the automatic GITHUB_TOKEN, GHCR, native GitHub-hosted Linux AMD64 and ARM64 runners, Semantic Versioning and Conventional Commits. Consumers use the reusable workflow through its major Git alias. Breaking changes to the public contract require a new major.

## 2. Versioning

Semantic Release runs in an isolated configuration. First relevant release is v1.0.0. Global tags are v1.2.3; component tags are component/v1.2.3. Components version independently. No prereleases or manual version selection.

One repository-relative directory determines release impact; "." means the entire repository. All tracked files under that directory count, including documentation and configuration. No path globs, shared dependency classification, framework defaults or automatic paths outside the directory.

| Relevant change                        | Increment |
| -------------------------------------- | --------- |
| fix / perf                             | patch     |
| feat                                   | minor     |
| breaking                               | major     |
| other change in the selected directory | patch     |
| outside the directory or no net change | none      |

The highest applicable increment wins. The versioning plugin filters commits to the directory and checks net changes since the previous release. Semantic Release generates release notes for the current release only, grouping standard Conventional Commits into Features, Bug Fixes and Other Changes (including messages without a parsed type). Breaking changes retain their dedicated section. Recognized commit/revert pairs are filtered by the official generator. Unrecognized custom types are not listed unless the preset includes them or they qualify for an exception such as a breaking change. Multiple components may watch the same directory; they each release when that directory changes since their own last tag. This intentionally favors simplicity over minimal rebuilds.

## 3. CI

Consumers own ci.yml, with push, pull_request and workflow_call; release.yml calls it first. Run existing tests and lint, build Docker on both native architectures without publishing. CI has no inputs and always validates the entire application, using static matrices for native Docker builds. Run source checks in separate jobs, once per source tree. Docker builds validate compilation on both architectures without a redundant host build. No change detection, release history checkout, dynamic matrices or intermediate component workflows. The official Buildx and Build Push actions suffice for CI without a separate builder prepare/finalize workflow. CI runs independently for each event without canceling earlier runs. Disable Docker build record artifact uploads in CI. CI has read-only contents permissions and cannot publish tags or packages. Cache scopes match release, separated by component and architecture.

## 4. Releases

Manual workflow_dispatch from main only. CI is a prerequisite in consumer workflows. Publish independent components in parallel with fail-fast disabled. All components share the same CI gate: any failed check blocks publication of every component. After successful CI, Release Actions independently determines which directories have changed and which components need releases. Do not start overlapping publications of the same repository and component. Publication is manually coordinated; concurrent runs can calculate the same version or conflict when writing tags or images. No deployment responsibility.

## 5. Docker

Image names are ghcr.io/owner/repository or ghcr.io/owner/repository-component. Only exact version tags, never latest or aliases. The official Docker GitHub Builder workflow is pinned to a full commit SHA and owns native AMD64/ARM64 builds, digest transfer and manifest creation. Signing and SBOM are not enabled. BuildKit provenance and any internal build records are managed by Docker, not this repository.

Before building, inspect the exact tag. A matching existing image is reused; an incompatible image or an unexpected registry response stops the workflow. After publication, verify the index, both runtime platform configurations and their OCI version, revision, source and component labels, and compare the digest with the builder output. Attestation descriptors must refer to a valid runtime child. The builder itself can write the version tag without repeating our preflight check; assume one writer per image and see the retry limitation below. GHCR does not provide an atomic create-only tag operation through this workflow.

CI and release cache scopes are image-global-linux-ARCH or image-component-NAME-linux-ARCH (Docker GitHub Builder appends the platform suffix). Dockerfile inputs are repository-relative at our public interface and converted to paths relative to the remote Git build context for Docker GitHub Builder. When Docker publication is enabled, the version job validates repository-relative, single-line paths and checks the committed Git tree before creating a release. The context must be a directory and the Dockerfile a tracked regular file inside it. The builder receives these validated paths. No application-specific build options, no image cleanup, no custom artifact transfer. Digest identifies the published artifact; byte-for-byte rebuild reproducibility is not required.

## 6. Errors

Use Re-run failed jobs after a successful version job if the build failed before publishing, or if only the verification job failed. If Docker GitHub Builder fails during or after manifest creation, first inspect the exact tag manually: the external workflow can retry its manifest write without rerunning our preflight check. Do not blindly retry a potentially published tag. No historical recovery, custom retries or persistent release state. A tag without a GitHub Release is handled manually. Older incomplete releases do not block new releases. Assume a single writer for each GHCR image. See troubleshooting.

## 7. Public workflow

The only public entry point is `.github/workflows/release.yml`. Keep this path stable within a major version.

| Input      | Default                   | Applies to |
| ---------- | ------------------------- | ---------- |
| docker     | true                      | both       |
| component  | empty                     | both       |
| directory  | .                         | both       |
| context    | directory                 | Docker     |
| dockerfile | Dockerfile inside context | Docker     |

All inputs are optional. A single-image repository with a Dockerfile at its root needs no inputs. Set `docker: false` to publish only the Git tag and GitHub Release. The release directory defaults to the entire repository and remains independent of the Docker context if overridden. Explicit Dockerfile paths are repository-relative and must be inside the effective context.

Outputs: tag (exact Git tag), image-name and manifest-digest. Docker outputs are empty when Docker is disabled or no release is generated. All outputs are empty when no release is generated. Docker uses the final segment of the Git tag. Caller grants contents: write, plus packages: write only for Docker. The version job explicitly limits its token to contents: write; conditional Docker jobs inherit the caller's token permissions so Git-only callers need no package access. GitHub does not allow a reusable workflow to elevate permissions. No token input, external configuration or secrets inheritance. Internal actions are not public interfaces.

## 8. Internals

Node.js, .mjs and pnpm. Official actions for checkout, setup and builds. An internal version action resolves at the workflow's exact SHA using GitHub's self-repository syntax. Registry scripts are checked out at the same workflow SHA and never included in application build contexts. Versioning and GHCR inspection are separate jobs so successful version outputs survive failed-job retries. Keep minimal dependencies, meaningful behavior and integration tests and essential integrity validations.

## 9. Documentation

English code and documentation. Give every workflow job and step a descriptive name, separate steps and logical blocks with blank lines, and avoid compact syntax that harms readability. Examples are generic and cover Git-only, single image and independent components. The repository is public for transparency, intended for the elmanueh ecosystem only. No external support promises.
