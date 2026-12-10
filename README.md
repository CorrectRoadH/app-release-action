# Application release action

Build OCI images, push versioned images to GHCR, and request an application release from `app-deployer` over Tailscale. This JavaScript action runs on Node.js 24, with its bundled runtime committed in `dist/`.

The action talks to a self-hosted `app-deployer` service. The deployer authenticates GitHub OIDC identity and validates registered repositories, workflows, images, platforms, and revisions before writing infrastructure changes.

This repository is prepared for local review. No stable `v1` tag is published yet; pin a reviewed commit SHA until the end-to-end deployment has been accepted.

## Usage

Run from the source repository's `main` branch on a fresh Linux GitHub-hosted x64 or arm64 runner with Docker Buildx. Match the build platform to the runner architecture, or configure emulation before this step. The application must already be registered in the deployer. Its components are derived from the application kustomization `images[]` in it-infra main; deployment registration does not list components. The deployer defaults `image_prefix` to `ghcr.io/correctroadh/<app>`; when using another prefix, configure the same prefix in the deployer registration and this action's `image-prefix` input.

```yaml
name: Release
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
  actions: read
  packages: write
  id-token: write
concurrency:
  group: release
  cancel-in-progress: false
jobs:
  release:
    runs-on: ubuntu-24.04-arm
    steps:
      - uses: actions/checkout@v7.0.1
      - uses: CorrectRoadH/app-release-action@<reviewed-commit-sha>
        with:
          app: reader
          tailscale-client-id: ${{ vars.APP_RELEASE_TS_CLIENT_ID }}
          tailscale-audience: ${{ vars.APP_RELEASE_TS_AUDIENCE }}
          deployer-url: ${{ vars.APP_RELEASE_DEPLOYER_URL }}
          components: |
            - name: api
              dockerfile: api/Dockerfile
            - name: web
              dockerfile: web/Dockerfile
              target: runtime
```

`APP_RELEASE_TS_CLIENT_ID` and `APP_RELEASE_TS_AUDIENCE` are public repository variables for the dedicated application-release OIDC trust credential. Both inputs are required when `deploy=true`; missing values fail before building. The token defaults to `${{ github.token }}`; no long-lived secret is required. GHCR packages must grant Actions access to the source repository.

The permissions allow checking out source and reading commit timestamps (`contents: read`), reading run and current-job timestamps (`actions: read`), pushing the source repository's packages (`packages: write`), and requesting short-lived OIDC identities (`id-token: write`).

Build-only credentials such as a Sentry sourcemap upload token are optional. Pass
`secrets: |` with `SENTRY_AUTH_TOKEN=${{ secrets.SENTRY_AUTH_TOKEN }}` under it.
The Dockerfile consumes this as `RUN --mount=type=secret,id=SENTRY_AUTH_TOKEN`;
never copy the mounted file into a layer or pass the value as a build argument.
The action sends values only in the buildx child environment, masks them in
GitHub Actions, and suppresses raw failed-build output when secrets are present.
Secrets are not stored in the release record or temporary files. Dockerfiles
remain trusted code and must not deliberately persist or transmit credentials.

## Inputs

| Input                 | Default                      | Meaning                                                                                        |
| --------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------- |
| `app`                 | Required                     | Registered application name, lowercase letters, digits and hyphens                             |
| `components`          | Required                     | Complete YAML list of the application's components                                              |
| `incremental-base`    | None                         | Full lowercase GitHub commit SHA used as the base for the caller's change calculation          |
| `changed-components`  | None                         | JSON array of unique names from `components` that need rebuilding, e.g. `["web"]`              |
| `secrets`             | Empty                        | Multiline `ID=VALUE` BuildKit secrets for this build; empty values are skipped. Use GitHub Actions secrets, never component build arguments. |
| `platform`            | `linux/arm64`                | Single platform matching deployment registration                                               |
| `image-prefix`        | `ghcr.io/<repository owner>/<app>` | Repository prefix; normally use the registered value                                           |
| `deployer-url`        | None                         | Deployer HTTP(S) origin reachable through the Tailnet; required for deployment |
| `network`             | `tailscale`                  | `tailscale` joins the Tailnet with OIDC; `direct` skips it when the runner already reaches the deployer (for example an in-cluster runner) |
| `tailscale-client-id` | None                         | Public OIDC client ID; required for deployment                                                 |
| `tailscale-audience`  | None                         | Public OIDC audience; required for deployment                                                  |
| `github-token`        | `${{ github.token }}`        | Repository token for GHCR and metadata APIs                                                    |
| `upstream-revision`   | None                         | Full upstream source SHA; separate from the workflow repository revision                       |
| `deploy`              | `true`                       | Set to `false` to build, push, and record without joining Tailscale or contacting the deployer |
| `timeout`             | `15m`                        | Deployment request and polling deadline, up to `24h`; e.g. `30s`, `15m`, `1h`                  |

Each component has `name`, optional `context` (default `.`), `dockerfile` (default `<context>/Dockerfile`), `target`, and multiline `build-args` (`KEY=VALUE`). Do not pass credentials through build arguments or image labels.

Images use `<image-prefix>-<component>`, except a single component named `app`, which uses `<image-prefix>`. Tags are `<UTC year>.<month>.<day>-<run_number>.<run_attempt>`, without date zero padding. Existing tags are rejected; reruns get a new attempt number. GHCR tags should only be written by the authorized release workflow.

After a healthy or noop deployment, the action deletes older versions of each image it pushed in that run, keeping the newest three ordinary tagged versions. Any version with a tag starting with `keep-` is retained outside those three slots. Manifests referenced by protected indexes, including attestations, are also retained. Versions newer than the oldest retained ordinary release are left alone. GHCR has no retention policy, so this keeps private package storage from filling the account's shared storage quota. A failed cleanup only logs a warning; the release result is unchanged. Runs with `deploy: false` do not delete anything. Deletion uses `github-token`, so the workflow needs `packages: write` and the package must grant the repository Admin access (packages first published by the repository's workflow have it).

Every image carries `org.opencontainers.image.revision` (the workflow repository SHA), `source`, `version`, and `created` labels. `io.github.correctroadh.app-release-action.upstream-revision` is included only when supplied; it never replaces the workflow repository revision.

When `deploy=true`, after connecting to the deployer and before building or pushing any image, the action calls `POST /v1/releases/check` with the application and component names. This also applies to `network=direct`. A failed check fails the action immediately and reports the error code; `components_mismatch` includes `missing` (deployed components omitted by the workflow) and `unexpected` (workflow components absent from the kustomization). `deploy=false` skips this check. Deploy the new app-deployer endpoint before updating action consumers.

For incremental deployment, pass both `incremental-base` and `changed-components` alongside the complete `components` list. When preflight returns a valid baseline for that commit, the action builds and pushes the requested subset. The release request names the remaining components in `incremental.retain`, so the deployer retains their pinned images and can reject a stale baseline with `base_changed`.

The action builds every component when either optional input is omitted, the deployer has no valid matching baseline, `deploy=false`, or `changed-components` is empty or lists every component. Workflows that determine there is nothing to release should skip invoking the action. Invalid SHAs, malformed JSON, duplicate names, and unknown names fail input validation.

## Parallel builds

The default `stage: release` runs the complete workflow in one job and builds and
pushes multiple components concurrently against the configured BuildKit builder.
For a release that also needs separate runners, per-component build secrets, or
concurrent test jobs before deployment, pass the same complete component
configuration to each stage and chain the following jobs in the same workflow run.

1. `stage: plan` uses the release connection settings to run deployment preflight.
   It sets one version for the attempt and outputs `plan` plus `build-components`
   (a JSON array of names). Pass the incremental inputs here to use a matching
   deployment baseline. Use `fromJSON` on `build-components` for the build matrix.
2. `stage: build` accepts `plan` and one `build-component` name. It builds and pushes
   that component with the planned version, using its own BuildKit cache scope.
   Give this job GHCR write permission and any build secrets it needs. It skips
   the release connection and emits `build-result`. Use a distinct workflow job
   output for each matrix component to carry its JSON result forward.
3. `stage: finalize` accepts `plan` and a `build-results` JSON array containing
   every planned build result. Run it only after the entire matrix succeeds.
   It validates the release attempt, component coverage, and image metadata,
   then submits one request and waits for the terminal state using the release
   connection settings. It produces the normal release outputs and artifact.

The plan and build results are job outputs. Only the final stage uploads
`app-release-record`. The plan's UTC date is shared across jobs even if a build
crosses midnight. If a release attempt fails, use **Re-run all jobs** to generate
a new plan and immutable image tags for the new attempt.

## Outputs and records

| Output         | Meaning                                                                   |
| -------------- | ------------------------------------------------------------------------- |
| `version`      | Generated version tag                                                     |
| `release-id`   | Release identifier; empty when `deploy=false`                             |
| `status`       | `healthy`, `noop`, `superseded`, `failed`, `built`, or `planned` |
| `infra-commit` | Deployer write-back commit, or empty before write-back                    |
| `digests`      | JSON object mapping newly built and pushed components to SHA-256 digests  |
| `record`       | `$RUNNER_TEMP/app-release/record.json`                                    |

`healthy`, `noop`, `built`, and `planned` represent successful stages. Superseded releases, failures, API errors, and timeouts fail the step. Failure records contain the error code and phase. Unreached timestamps and durations are `null`.

If the deployer returns HTTP 422 with `invalid_kustomization` during validation, check the app's Kustomization `images` entries in `it-infra` and remove any `newName` fields.

The action retries deployer connection failures, interrupted successful responses, and HTTP 5xx responses during preflight, submission, and polling. Each call gets up to six attempts with delays of 1, 2, 4, 8, and 16 seconds, within two minutes and the configured deadline. Each attempt obtains a fresh OIDC token. Repeated submissions use the same release ID and payload. Client errors and terminal failure receipts end the step immediately.

The release record lists only component builds from this run.

The release and finalize stages upload `app-release-record` with `record.json` and `digests.json` (14-day retention). On reruns, download `app-release-record-attempt-<run_attempt>` for the attempt you want to inspect. `digests.json` matches the `digests` output.

The action adds version, final status, infrastructure commit, stage durations, pushed bytes, reused layers, and failure details to `$GITHUB_STEP_SUMMARY`, including on failure. If GitHub explicitly reports exhausted artifact storage quota, the action warns and preserves the complete `app-release/v1` JSON in the job summary without changing the release result. Other upload errors, or inability to write that fallback summary, fail the action. Download the artifact or expand the full record in the workflow summary to inspect component details.

BuildKit cache hits and misses count unique completed rawjson vertices. Layer reuse comes from individual GHCR blob HEAD requests before pushing; only `404` means absent. `image_bytes` sums compressed manifest layer sizes; `pushed_bytes` sums missing compressed blobs, excluding config/manifest bytes and protocol overhead. Durations use the total first-start to last-finish spans for builds and pushes, so sequential multi-component spans include intervening work, as defined by the contract.

## Runtime and credentials

Each component exports an OCI directory using Buildx, classifies compressed layers, then pushes using `regctl image copy`. The remote digest and layer descriptors are read back before deployment. Temporary OCI directories and the action-owned Buildx builder are cleaned up on success and failure. A post hook provides fallback cleanup after cancellation.

Mount `/etc/buildkit-client/endpoint` on the runner to use a remote BuildKit daemon and its resident cache. The action trims surrounding whitespace from the address (for example, `tcp://buildkitd.ci-buildkit.svc.cluster.local:1234`). Setup fails if the endpoint file is empty or unreadable, or if any of the mTLS files in the same directory (`ca.crt`, `tls.crt`, and `tls.key`) is missing or unreadable. If the endpoint file is absent, the action uses a `docker-container` builder with GHA cache scope `<app>-<component>`. Remote builder cleanup removes the local Buildx registration and leaves the daemon running.

`regctl v0.11.7` Linux amd64/arm64 binaries are downloaded over HTTPS and checked against architecture-specific SHA-256 values committed in `src/tools.ts`. Registry authentication is passed in memory and subprocess arguments, with all subprocess output suppressed; the action does not run Docker/regctl login or write registry credentials to disk.

Registry GET/HEAD requests retry transport failures and HTTP 429/500/502/503/504 up to three attempts, with bounded backoff. Authentication denials and invalid manifests remain failures; redirects are rejected. Image pushes run once.

For deployment, this Node action downloads and verifies the official `tailscale/github-action v4.4.0` archive at commit `064b10558093f38325e838ddea35486bdc6b1d5c`, then executes its declared `dist/index.js` and `dist/logout/index.js` entrypoints under Node 24. This preserves the official OIDC handshake and ephemeral `tag:ci` daemon lifecycle while keeping the public action a JavaScript action. Tailscale itself is pinned to `1.104.5` with architecture-specific checksums. Deployment requires a fresh runner, passwordless sudo, and no existing Tailscale daemon. The official daemon uses in-memory state. Logs from both official entrypoints are suppressed even in debug mode to avoid echoing credentials.

The GitHub OIDC request credential is read only when requesting a token. Every deployer request obtains a new `aud=app-deployer` token; polling is every five seconds. Tokens are never added to records, summaries, or credential files. Artifact uploads also run in an isolated subprocess with SDK output suppressed, including debug and error messages. Untrusted process, network, and server error messages are replaced with an error code and phase so a remote service cannot echo bearer credentials into logs.

## Development and validation

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run check-dist
# With actionlint v1.7.12 on PATH:
actionlint -shellcheck=''
```

CI runs these checks and verifies that committed bundles match source. `.github/workflows/e2e.yml` runs only through `workflow_dispatch`; it builds a minimal scratch image, pushes it with `deploy: false`, checks outputs and the record, and uploads the record. It does not request deployment. A deployment end-to-end workflow can be connected after the deployer is ready. Local tests fake Docker/regctl processes, tool installation, GHCR, GitHub API, the deployer, and OIDC rather than accessing production services.
