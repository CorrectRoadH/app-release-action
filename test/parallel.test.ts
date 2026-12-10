import { afterEach, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAction } from "../src/runner.js";
import { ActionError } from "../src/model.js";
import type { Run } from "../src/process.js";

const digest = `sha256:${"c".repeat(64)}`;
const manifest = { config: { digest, size: 1 }, layers: [] };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function stubEnv(directory: string) {
  vi.stubGlobal("process", { ...process, platform: "linux" });
  for (const [key, value] of Object.entries({
    RUNNER_TEMP: directory,
    RUNNER_NAME: "test-runner",
    GITHUB_REPOSITORY: "example/open-esim",
    GITHUB_REPOSITORY_ID: "456",
    GITHUB_ACTOR: "test-actor",
    GITHUB_SHA: "e".repeat(40),
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_NUMBER: "42",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_EVENT_PATH: undefined,
    GITHUB_STEP_SUMMARY: undefined,
  })) vi.stubEnv(key, value);
}

function fetcher(): typeof fetch {
  const timestamp = "2026-01-01T00:00:00Z";
  return async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "api.github.com") {
      if (url.pathname.includes("/commits/"))
        return Response.json({ commit: { committer: { date: timestamp } } });
      if (url.pathname.endsWith("/jobs"))
        return Response.json({ jobs: [{ runner_name: "test-runner", status: "in_progress", started_at: timestamp }] });
      return Response.json({ created_at: timestamp });
    }
    expect(url.host).toBe("ghcr.io");
    if (url.pathname === "/token") return Response.json({ token: "registry-token" });
    if (init?.method === "HEAD") return new Response(null, { status: 404 });
    return Response.json(manifest);
  };
}

it("builds and pushes multiple components concurrently while preserving component order and accurate timeline spans", async () => {
  const directory = await mkdtemp(join(tmpdir(), "app-release-parallel-"));
  try {
    stubEnv(directory);
    const buildkitClientDirectory = join(directory, "buildkit-client");
    await mkdir(buildkitClientDirectory);

    let activeBuilds = 0;
    let maxConcurrentBuilds = 0;
    const bothBuilding = deferred();
    const releaseApi = deferred();
    const webPushed = deferred();
    let clockMs = Date.parse("2026-01-01T00:00:00.000Z");
    const now = () => new Date(clockMs);

    const exec: Run = async (_command, args) => {
      if (args[1] === "create") {
        expect(args).toContain("--bootstrap");
        return { stdout: "", stderr: "" };
      }
      if (args[1] === "build") {
        const file = args[args.indexOf("--file") + 1];
        const output = args[args.indexOf("--output") + 1];
        const oci = output.slice("type=oci,dest=".length, -",tar=false".length);
        activeBuilds++;
        maxConcurrentBuilds = Math.max(maxConcurrentBuilds, activeBuilds);
        if (activeBuilds === 2) bothBuilding.resolve();
        await bothBuilding.promise;
        if (file === "Dockerfile.api") {
          await releaseApi.promise;
          clockMs = Date.parse("2026-01-01T00:00:20.000Z");
        } else {
          clockMs = Date.parse("2026-01-01T00:00:05.000Z");
        }
        activeBuilds--;
        await mkdir(oci);
        await writeFile(join(oci, "index.json"), JSON.stringify(manifest));
        return { stdout: "", stderr: "" };
      }
      if (args[3] === "copy") {
        if (args[5].includes("-web:")) {
          clockMs = Date.parse("2026-01-01T00:00:08.000Z");
          webPushed.resolve();
          releaseApi.resolve();
        } else {
          await webPushed.promise;
          clockMs = Date.parse("2026-01-01T00:00:25.000Z");
        }
      }
      return { stdout: args[3] === "digest" ? digest : "", stderr: "" };
    };

    const inputs: Record<string, string> = {
      app: "open-esim",
      components: "- name: api\n  dockerfile: Dockerfile.api\n- name: web\n  dockerfile: Dockerfile.web",
      "image-prefix": "ghcr.io/example/open-esim",
      "github-token": "repository-token",
      deploy: "false",
    };
    const outputs = new Map<string, string>();
    const failed = vi.fn();
    await runAction({
      input: (key) => inputs[key] ?? "",
      output: (key, value) => { outputs.set(key, value); },
      state: vi.fn(), log: vi.fn(), failed,
      artifact: vi.fn(async () => {}),
    }, {
      buildkitClientDirectory,
      exec,
      fetch: fetcher(),
      now,
      installRegctl: async () => "regctl",
    });

    expect(failed).not.toHaveBeenCalled();
    expect(maxConcurrentBuilds).toBe(2);
    expect(outputs.get("status")).toBe("built");
    const record = JSON.parse(await readFile(outputs.get("record")!, "utf8"));
    expect(record.components.map((c: { name: string }) => c.name)).toEqual(["api", "web"]);
    expect(record.timeline.build_started).toBe("2026-01-01T00:00:00.000Z");
    expect(record.timeline.build_finished).toBe("2026-01-01T00:00:20.000Z");
    expect(record.timeline.push_started).toBe("2026-01-01T00:00:05.000Z");
    expect(record.timeline.push_finished).toBe("2026-01-01T00:00:25.000Z");
    expect(record.components[0].build_seconds).toBe(20);
    expect(record.components[1].build_seconds).toBe(5);
    expect(record.durations.build).toBe(20);
    expect(record.durations.push).toBe(20);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("waits for in-flight sibling builds to settle before cleaning up the builder on failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "app-release-parallel-fail-"));
  try {
    stubEnv(directory);
    const buildkitClientDirectory = join(directory, "buildkit-client");
    await mkdir(buildkitClientDirectory);

    const events: string[] = [];
    const bothStarted = deferred();
    const allowWebFinish = deferred();
    let started = 0;
    let webOci = "";

    const exec: Run = async (_command, args) => {
      if (args[1] === "build") {
        const file = args[args.indexOf("--file") + 1];
        const output = args[args.indexOf("--output") + 1];
        const oci = output.slice("type=oci,dest=".length, -",tar=false".length);
        started++;
        if (started === 2) bothStarted.resolve();
        await bothStarted.promise;
        if (file === "Dockerfile.api") {
          events.push("api-fail");
          setTimeout(() => allowWebFinish.resolve(), 10);
          throw new ActionError("api_build_failed", "build", "api failed");
        }
        webOci = oci;
        await allowWebFinish.promise;
        await mkdir(oci);
        await writeFile(join(oci, "index.json"), JSON.stringify(manifest));
        events.push("web-built");
        return { stdout: "", stderr: "" };
      }
      if (args[3] === "copy") events.push("web-pushed");
      if (args[1] === "rm") events.push("builder-rm");
      return { stdout: args[3] === "digest" ? digest : "", stderr: "" };
    };

    const inputs: Record<string, string> = {
      app: "open-esim",
      components: "- name: api\n  dockerfile: Dockerfile.api\n- name: web\n  dockerfile: Dockerfile.web",
      "image-prefix": "ghcr.io/example/open-esim",
      "github-token": "repository-token",
      deploy: "false",
    };
    const outputs = new Map<string, string>();
    const failed = vi.fn();
    await runAction({
      input: (key) => inputs[key] ?? "",
      output: (key, value) => { outputs.set(key, value); },
      state: vi.fn(), log: vi.fn(), failed,
      artifact: vi.fn(async () => {}),
    }, {
      buildkitClientDirectory,
      exec,
      fetch: fetcher(),
      now: () => new Date("2026-01-01T00:00:00Z"),
      installRegctl: async () => "regctl",
    });

    expect(failed).toHaveBeenCalledWith(expect.stringContaining("api_build_failed"));
    expect(events).toEqual(["api-fail", "web-built", "web-pushed", "builder-rm"]);
    expect(existsSync(webOci)).toBe(false);
    const record = JSON.parse(await readFile(outputs.get("record")!, "utf8"));
    expect(record.components.map((c: { name: string }) => c.name)).toEqual(["web"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
