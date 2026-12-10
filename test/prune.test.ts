import { it, expect } from "vitest";
import { pruneVersions } from "../src/prune.js";

type Version = { id: number; name: string; created_at: string; metadata: { container: { tags: string[] } } };
const version = (id: number, minute: number, tags: string[] = []): Version => ({
  id,
  name: `sha256:${String(id).padStart(64, "0")}`,
  created_at: new Date(Date.UTC(2026, 10, 29, 0, minute)).toISOString(),
  metadata: { container: { tags } },
});

function github(versions: Version[], ownerType = "User") {
  const deleted: number[] = [];
  const urls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    urls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/users/acme")) return Response.json({ type: ownerType });
    if (init?.method === "DELETE") {
      deleted.push(Number(url.split("/").pop()));
      return new Response(null, { status: 204 });
    }
    return Response.json(new URL(url).searchParams.get("page") === "1" ? versions : []);
  };
  return { fetcher, deleted, urls };
}

it("keeps the newest three tagged releases and deletes older versions", async () => {
  const versions = [1, 2, 3, 4, 5].map((n) => version(n, n, [`v${n}`])).concat(version(6, 0));
  const { fetcher, deleted, urls } = github(versions);
  const count = await pruneVersions("ghcr.io/acme/app-api", 3, "token", { children: async () => [] }, fetcher);
  expect(count).toBe(3);
  expect(deleted.sort()).toEqual([1, 2, 6]);
  expect(urls.some((u) => u.includes("/users/acme/packages/container/app-api/versions?"))).toBe(true);
});

it("keeps manifests referenced by a kept index and versions newer than the cutoff", async () => {
  const index = version(10, 30, ["v3"]);
  const child = version(11, 29);
  const pending = version(12, 40);
  const versions = [version(1, 1, ["v1"]), version(2, 2, ["v2"]), version(9, 20, ["v2b"]), index, child, pending, version(13, 3)];
  const { fetcher, deleted } = github(versions);
  const children = async (digest: string) => (digest === index.name ? [child.name] : []);
  await pruneVersions("ghcr.io/acme/app-web", 2, "token", { children }, fetcher);
  expect(deleted.sort((a, b) => a - b)).toEqual([1, 2, 13]);
});

it("protects keep-tagged versions and their descendants outside the three release slots", async () => {
  const frozen = version(1, 1, ["v1", "keep-esim2"]);
  const nestedIndex = version(2, 2);
  const attestation = version(3, 3);
  const ordinaryOld = version(4, 4, ["v4", "not-keep-esim2"]);
  const releases = [5, 6, 7].map((n) => version(n, n, [`v${n}`]));
  const newestFrozen = version(8, 8, ["keep-preview"]);
  const { fetcher, deleted } = github([
    frozen, nestedIndex, attestation, ordinaryOld, ...releases, newestFrozen,
  ]);
  const references = new Map([
    [frozen.name, [nestedIndex.name]],
    [nestedIndex.name, [attestation.name]],
  ]);
  const count = await pruneVersions(
    "ghcr.io/acme/app-api", 3, "token",
    { children: async (digest) => references.get(digest) ?? [] },
    fetcher,
  );
  expect(count).toBe(1);
  expect(deleted).toEqual([ordinaryOld.id]);
});

it("deletes nothing while fewer than the kept number of releases exist", async () => {
  const { fetcher, deleted } = github([version(1, 1, ["v1"]), version(2, 0)]);
  expect(await pruneVersions("ghcr.io/acme/app", 3, "token", { children: async () => [] }, fetcher)).toBe(0);
  expect(deleted).toEqual([]);
});

it("uses the organization endpoint for organization-owned images", async () => {
  const versions = [1, 2].map((n) => version(n, n, [`v${n}`]));
  const { fetcher, urls } = github(versions, "Organization");
  await pruneVersions("ghcr.io/acme/app", 1, "token", { children: async () => [] }, fetcher);
  expect(urls).toContain("DELETE https://api.github.com/orgs/acme/packages/container/app/versions/1");
});
