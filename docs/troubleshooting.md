# Troubleshooting

| Failure                                                       | Action                                                                                                               |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| CI fails                                                      | Fix the affected component; no release is generated.                                                                 |
| Version job fails before tag creation                         | Re-run failed jobs.                                                                                                  |
| Git tag exists but GitHub Release is missing                  | Verify the tag and commit, then create the release manually.                                                         |
| Version job fails after tag creation but before output        | Manual intervention or a later legitimate release; no historical recovery.                                           |
| GHCR check or build fails before manifest publication         | Re-run failed jobs, retaining the successful version output.                                                         |
| Docker GitHub Builder fails during or after manifest creation | Inspect the exact tag before retrying; the external finalize job can write it again without repeating our preflight. |
| Existing image has incompatible labels or platforms           | Stop and investigate. Never overwrite the published tag.                                                             |
| Verification alone fails after successful builder publication | Re-run the failed verification job; it only reads the published image.                                               |
| Tool major alias job fails                                    | Re-run only the failed job; older retries cannot move the alias backwards.                                           |

Registry authentication, transport and unexpected responses fail closed. Only Buildx's exact `ERROR: <image>:<tag>: not found` (or the same message without `ERROR: `) for the requested reference allows a new builder invocation. Generic `manifest unknown`, descriptor fetch errors and other ambiguous responses do not authorize publication. A registry may deny access to a package that does not yet exist; do not treat a denial as proof of absence. Native retries inside the external builder do not necessarily repeat that check. Do not blindly retry after possible manifest publication. A new dispatch or re-running all jobs may report no new release after partial publication. GitHub limits re-runs to its supported retention window. No automatic repairs of historical releases. The Git tag and GitHub Release are created before the Docker image; incomplete versions are possible. Avoid overlapping publications of the same component. Do not manually write tags for images owned by Release Actions.

## Recovering a failed Docker publication

Docker GitHub Builder can retry its final manifest write without repeating our preflight check. We intentionally do not introduce candidate images or automatic promotion. Assume one writer per GHCR image. Exact version tags must not be overwritten, but this convention is not enforced atomically by the registry.

If the builder fails during or after finalization:

1. Open the failed workflow run. Record the exact Git tag, consumer commit SHA, image name and the builder's published digest, if available in its outputs or logs. For a component tag such as `api/v1.2.3`, the Docker tag is `v1.2.3`.
2. Authenticate Docker to GHCR with read access to the package if required. Inspect the exact image tag (replace the example values):

   ```bash
   IMAGE=ghcr.io/owner/repository
   TAG=v1.2.3

   docker buildx imagetools inspect "$IMAGE:$TAG"
   docker buildx imagetools inspect "$IMAGE:$TAG" --raw
   ```

3. Choose the recovery path based on the result:

   | Result                                                  | Manual action                                                                                  |
   | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
   | Exact tag is confirmed absent                           | Re-run failed jobs. Keep the successful version job and its original tag.                      |
   | Authentication, network or ambiguous inspection failure | Resolve the inspection problem first. Do not retry the builder until the tag's state is known. |
   | Exact tag exists                                        | Do not retry the builder. Validate the published image as described below.                     |

4. For an existing image, confirm that the index contains exactly the Linux AMD64 and ARM64 runtime platforms (BuildKit attestation manifests may also appear). Copy each runtime child's digest from the raw index and inspect its configuration:

   ```bash
   docker buildx imagetools inspect "$IMAGE@sha256:<child-digest>" --format '{{json .Image}}'
   ```

   Check each child's OS, architecture and OCI labels: `org.opencontainers.image.version` (without the leading v), `org.opencontainers.image.revision` (the original consumer SHA), `org.opencontainers.image.source` (the consumer repository URL) and `io.release-actions.component` (the component name, or absent/empty for a global image). Compare the index digest reported by inspect against the original builder output if available.

5. If the image is valid and the recorded digest matches, keep the existing publication. If the builder itself is marked failed, the workflow may remain failed even though the image is usable. Record the manual verification in the run's associated issue or operational notes; do not rerun the failed builder just to obtain a green result. If no original digest is available, record that limitation: matching metadata alone cannot establish that the first published digest was preserved.
6. If any platform, label or known digest differs, stop and investigate. Do not delete, retag or overwrite the exact version. If a replacement is required, publish a subsequent legitimate release with a new version.

If the builder succeeded and only the separate verification job failed, re-run failed jobs: that verification only reads the existing image and compares its digest. Do not re-run all jobs to recover an incomplete publication, because the existing Git tag may cause versioning to return no new release.
