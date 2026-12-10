import { constants } from "node:fs";
import { access, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { type Inputs, imageName } from "./inputs.js";
import {
  type ComponentRecord,
  type ReleaseRecord,
  ActionError,
  durations,
  failure,
} from "./model.js";
import { type Run } from "./process.js";
import { type Fetch, oidc } from "./http.js";
import { readManifest, cacheStats, classifyLayers } from "./oci.js";
import { Registry } from "./registry.js";
import { keptReleases, pruneVersions } from "./prune.js";
import { deploy, preflight, type IncrementalRelease } from "./client.js";
import { installRegctl, prepareTailscale } from "./tools.js";
import { connectTailscale, existingTailscale } from "./tailscale.js";
import { metadata } from "./github.js";
import { buildSecretOptions } from "./build-secrets.js";
import { collectBuilds, createPlan, readPlan, type Plan, type Stage } from "./stages.js";

export const UPSTREAM_REVISION_LABEL =
  "io.github.correctroadh.app-release-action.upstream-revision";
export interface Dependencies {
  buildkitClientDirectory?: string;
  exec: Run;
  fetch: Fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  state: (key: string, value: string) => void;
  log: (message: string) => void;
  existingTailscale: typeof existingTailscale;
  installRegctl: typeof installRegctl;
  prepareTailscale: typeof prepareTailscale;
}
export async function execute(
  inputs: Inputs,
  record: ReleaseRecord,
  token: string,
  directory: string,
  deps: Dependencies,
  stage: Stage = "release",
  stageInputs: { plan: string; component: string; results: string } = { plan: "", component: "", results: "" },
): Promise<Plan | undefined> {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch))
    throw new ActionError(
      "unsupported_runner",
      "setup",
      "Linux x64 or arm64 runners are required",
    );
  if (!token)
    throw new ActionError("missing_token", "setup", "github-token is required");
  if (stage === "build") {
    const plan = readPlan(stageInputs.plan, inputs, record);
    const component = inputs.components.find(({ name }) => name === stageInputs.component && plan.names.includes(name));
    if (!component)
      throw new ActionError("invalid_stage_input", "inputs", "build-component must be in the plan");
    await build(inputs, [component], record, token, directory, deps);
    record.result.status = "built";
    return;
  }
  if (!inputs.deploy && stage !== "release")
    throw new ActionError("invalid_stage_input", "inputs", "plan and finalize require deploy=true");
  if (stage === "finalize") {
    const plan = readPlan(stageInputs.plan, inputs, record);
    collectBuilds(stageInputs.results, plan, inputs, record);
    await connect(inputs, directory, deps);
    await submit(inputs, record, token, deps, plan.incremental);
    return;
  }

  let buildComponents = inputs.components;
  let incremental: IncrementalRelease | undefined;
  if (inputs.deploy) {
    await connect(inputs, directory, deps);
    const componentNames = inputs.components.map((component) => component.name);
    const baseline = await preflight(
      inputs.app, componentNames, inputs.deployerUrl, inputs.timeoutMs, client(deps),
    );
    if (baseline && baseline.revision === inputs.incrementalBase && inputs.changedComponents?.length) {
      const changed = new Set(inputs.changedComponents);
      const updated = inputs.components.filter((component) => changed.has(component.name));
      const retain = componentNames.filter((name) => !changed.has(name));
      if (updated.length === inputs.changedComponents.length && retain.length > 0) {
        buildComponents = updated;
        incremental = { ...baseline, retain };
      }
    }
  }
  if (stage === "plan") {
    await readMetadata(record, token, deps);
    record.result.status = "planned";
    return createPlan(record, buildComponents.map(({ name }) => name), incremental);
  }
  await build(inputs, buildComponents, record, token, directory, deps, true);
  record.durations = durations(record.timeline);
  if (inputs.deploy) await submit(inputs, record, token, deps, incremental);
  else record.result.status = "built";
}

function client(deps: Dependencies) {
  return {
    fetch: deps.fetch,
    token: () => oidc("app-deployer", deps.fetch),
    now: () => deps.now().getTime(),
    sleep: deps.sleep,
  };
}

async function connect(inputs: Inputs, directory: string, deps: Dependencies): Promise<void> {
  if (inputs.network === "direct") return;
  const tailscaleDir = join(directory, "tailscale");
  await mkdir(tailscaleDir, { recursive: true });
  await deps.prepareTailscale(tailscaleDir, deps.exec, deps.fetch);
  deps.state("tailscale", tailscaleDir);
  await connectTailscale(tailscaleDir, inputs, deps.exec, deps.existingTailscale);
}

async function readMetadata(record: ReleaseRecord, token: string, deps: Dependencies): Promise<void> {
  try {
    await metadata(record, token, process.env, deps.fetch);
  } catch (error) {
    throw failure(error, "metadata");
  }
}

function updateTimeline(
  timeline: ReleaseRecord["timeline"],
  key: "build_started" | "build_finished" | "push_started" | "push_finished",
  iso: string,
  mode: "min" | "max",
): void {
  const current = timeline[key];
  if (!current || (mode === "min" ? iso < current : iso > current))
    timeline[key] = iso;
}

async function build(
  inputs: Inputs,
  buildComponents: Inputs["components"],
  record: ReleaseRecord,
  token: string,
  directory: string,
  deps: Dependencies,
  includeMetadata = false,
): Promise<void> {
  const clientDirectory = deps.buildkitClientDirectory ?? "/etc/buildkit-client";
  const endpointPath = join(clientDirectory, "endpoint");
  let endpoint: string | undefined;
  try {
    endpoint = (await readFile(endpointPath, "utf8")).trim();
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw new ActionError("invalid_buildkit_endpoint", "setup", `Cannot read BuildKit endpoint file at ${endpointPath}`);
  }
  const remote = endpoint !== undefined;
  let driverArgs = [
    "--driver",
    "docker-container",
    ...(buildComponents.length > 1 ? ["--bootstrap"] : []),
  ];
  if (remote) {
    if (!endpoint)
      throw new ActionError("invalid_buildkit_endpoint", "setup", `BuildKit endpoint file at ${endpointPath} must not be empty`);
    const tlsFiles = {
      cacert: join(clientDirectory, "ca.crt"),
      cert: join(clientDirectory, "tls.crt"),
      key: join(clientDirectory, "tls.key"),
    };
    for (const path of Object.values(tlsFiles)) {
      try {
        await access(path, constants.R_OK);
      } catch {
        throw new ActionError("buildkit_tls_unavailable", "setup", `Remote BuildKit requires a readable TLS file at ${path}`);
      }
    }
    const options = Object.entries(tlsFiles).map(([key, path]) => `${key}=${path}`);
    driverArgs = ["--driver", "remote", "--driver-opt", options.join(","), endpoint];
  }
  const tools = join(directory, "tools");
  const regctl = await deps.installRegctl(tools, process.arch, deps.fetch);
  if (includeMetadata) await readMetadata(record, token, deps);
  const builder = `app-release-${randomUUID()}`;
  deps.state("builder", builder);
  try {
    await deps.exec(
      "docker",
      ["buildx", "create", "--name", builder, ...driverArgs],
      { phase: "setup" },
    );
    const auth = [
      "--host",
      `reg=ghcr.io,user=${record.source.actor},pass=${token}`,
    ];
    const componentRecords: (ComponentRecord | undefined)[] = Array(buildComponents.length);
    const settled = await Promise.allSettled(
      buildComponents.map(async (component, index) => {
        const image = imageName(
          inputs.imagePrefix,
          component.name,
          inputs.components.length,
        );
        const registry = new Registry(
          image.slice("ghcr.io/".length),
          record.source.actor,
          token,
          deps.fetch,
        );
        const directoryOCI = join(directory, `oci-${component.name}`);
        const buildStart = deps.now();
        const buildStartIso = buildStart.toISOString();
        const labels: Record<string, string> = {
          "org.opencontainers.image.revision": record.source.revision,
          "org.opencontainers.image.source": `https://github.com/${record.source.repository}`,
          "org.opencontainers.image.version": record.version,
          "org.opencontainers.image.created": buildStartIso,
        };
        if (inputs.upstreamRevision)
          labels[UPSTREAM_REVISION_LABEL] = inputs.upstreamRevision;
        updateTimeline(record.timeline, "build_started", buildStartIso, "min");
        let stats = { cache_hit_steps: 0, cache_miss_steps: 0 };
        let buildEndIso: string;
        try {
          deps.log(`Building ${component.name}`);
          const buildSecrets = inputs.buildSecrets ?? [];
          const secretOptions = buildSecretOptions(buildSecrets, process.env);
          const args = [
            "buildx",
            "build",
            "--builder",
            builder,
            "--platform",
            inputs.platform,
            "--file",
            component.dockerfile,
            "--output",
            `type=oci,dest=${directoryOCI},tar=false`,
            "--progress=rawjson",
            "--provenance=false",
            ...(remote ? [] : [
              "--cache-from",
              `type=gha,scope=${inputs.app}-${component.name}`,
              "--cache-to",
              `type=gha,mode=max,scope=${inputs.app}-${component.name}`,
            ]),
            ...Object.entries(labels).flatMap(([k, v]) => [
              "--label",
              `${k}=${v}`,
            ]),
            ...component.buildArgs.flatMap((arg) => ["--build-arg", arg]),
            ...secretOptions.args,
            ...(component.target ? ["--target", component.target] : []),
            component.context,
          ];
          const output = await deps.exec("docker", args, {
            phase: "build",
            env: secretOptions.env,
            suppressFailureDetail: buildSecrets.length > 0,
          });
          stats = cacheStats(`${output.stdout}\n${output.stderr}`);
        } catch (error) {
          if (error instanceof ActionError && error.detail && !inputs.buildSecrets?.length)
            deps.log(
              `::group::Build output for ${component.name} (last lines)\n${error.detail}\n::endgroup::`,
            );
          throw failure(error, "build");
        } finally {
          buildEndIso = deps.now().toISOString();
          updateTimeline(record.timeline, "build_finished", buildEndIso, "max");
        }
        const buildSeconds = Math.max(
          0,
          (Date.parse(buildEndIso) - buildStart.getTime()) / 1000,
        );
        try {
          const manifest = await readManifest(directoryOCI, inputs.platform);
          const layerStats = await classifyLayers(manifest.layers, (digest) =>
            registry.exists(digest),
          );
          await registry.assertNewTag(record.version);
          const c: ComponentRecord = {
            name: component.name,
            image,
            digest: "",
            platform: inputs.platform,
            ...layerStats,
            ...stats,
            build_seconds: buildSeconds,
            push_seconds: 0,
          };
          componentRecords[index] = c;
          const pushStart = deps.now();
          const pushStartIso = pushStart.toISOString();
          updateTimeline(record.timeline, "push_started", pushStartIso, "min");
          deps.log(`Pushing ${component.name}`);
          let pushEndIso: string;
          try {
            await deps.exec(
              regctl,
              [
                ...auth,
                "image",
                "copy",
                `ocidir://${directoryOCI}`,
                `${image}:${record.version}`,
              ],
              { phase: "push" },
            );
          } finally {
            pushEndIso = deps.now().toISOString();
            updateTimeline(record.timeline, "push_finished", pushEndIso, "max");
            c.push_seconds = Math.max(
              0,
              (Date.parse(pushEndIso) - pushStart.getTime()) / 1000,
            );
          }
          const result = await deps.exec(
            regctl,
            [...auth, "image", "digest", `${image}:${record.version}`],
            { phase: "push", timeoutMs: 60000 },
          );
          c.digest = result.stdout.trim();
          if (!/^sha256:[a-f0-9]{64}$/.test(c.digest))
            throw new ActionError(
              "invalid_digest",
              "push",
              "GHCR returned an invalid digest",
            );
          const remoteManifest = await registry.manifest(c.digest, inputs.platform);
          if (
            remoteManifest.layers.length !== manifest.layers.length ||
            remoteManifest.layers.some(
              (l, i) =>
                l.digest !== manifest.layers[i].digest ||
                l.size !== manifest.layers[i].size,
            )
          )
            throw new ActionError(
              "manifest_mismatch",
              "push",
              "Pushed layers differ from the exported image",
            );
          c.image_bytes = remoteManifest.layers.reduce((sum, l) => sum + l.size, 0);
          c.layers = remoteManifest.layers.length;
        } catch (error) {
          throw failure(error, "push");
        } finally {
          await rm(directoryOCI, { recursive: true, force: true });
        }
      }),
    );
    for (const entry of componentRecords) {
      if (entry) record.components.push(entry);
    }
    const rejected = settled.find((result) => result.status === "rejected");
    if (rejected) throw rejected.reason;
  } finally {
    await deps.exec("docker", ["buildx", "rm", "--force", builder], {
      phase: "builder_cleanup",
      timeoutMs: 60000,
    });
    deps.state("builder", "");
  }
}

async function submit(
  inputs: Inputs,
  record: ReleaseRecord,
  token: string,
  deps: Dependencies,
  incremental: IncrementalRelease | undefined,
): Promise<void> {
  await deploy(
    record,
    inputs.deployerUrl,
    inputs.timeoutMs,
    client(deps),
    (r) => {
      record.release_id = r.release_id;
      Object.assign(record.timeline, r.timeline);
      record.result = {
        status: r.status,
        infra_commit: r.infra_commit,
        error: r.error,
      };
    },
    incremental,
  );
  // deploy() returns only for healthy or noop releases; trim older images now.
  await Promise.all(
    record.components.map(async (component) => {
      try {
        const registry = new Registry(
          component.image.slice("ghcr.io/".length),
          record.source.actor,
          token,
          deps.fetch,
        );
        const deleted = await pruneVersions(
          component.image,
          keptReleases,
          token,
          registry,
          deps.fetch,
        );
        if (deleted)
          deps.log(`Deleted ${deleted} old versions of ${component.image}`);
      } catch (error) {
        deps.log(
          `::warning::Could not delete old versions of ${component.image}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),
  );
}
