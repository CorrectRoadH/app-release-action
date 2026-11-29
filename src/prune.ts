import { request, json, type Fetch } from "./http.js";
import { ActionError } from "./model.js";

// Releases kept per image after a successful deployment: the one just
// deployed plus two earlier ones to roll back to. GHCR has no retention
// policy, so without this every release stays in the account's storage.
export const keptReleases = 3;

interface PackageVersion {
  id: number;
  name: string;
  created_at: string;
  metadata?: { container?: { tags?: string[] } };
}

export interface ManifestChildren {
  children(digest: string): Promise<string[]>;
}

const api = "https://api.github.com";

async function github(
  fetcher: Fetch,
  token: string,
  path: string,
  method: "GET" | "DELETE" = "GET",
): Promise<Response> {
  return request(
    fetcher,
    `${api}/${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
    "prune",
  );
}

async function packageScope(fetcher: Fetch, token: string, owner: string) {
  const response = await github(fetcher, token, `users/${encodeURIComponent(owner)}`);
  if (!response.ok)
    throw new ActionError("prune_failed", "prune", `Could not read owner ${owner}`);
  const body = (await json(response, "prune")) as { type?: unknown };
  return `${body.type === "Organization" ? "orgs" : "users"}/${encodeURIComponent(owner)}`;
}

async function listVersions(fetcher: Fetch, token: string, base: string) {
  const versions: PackageVersion[] = [];
  for (let page = 1; ; page++) {
    const response = await github(fetcher, token, `${base}/versions?per_page=100&page=${page}`);
    if (!response.ok)
      throw new ActionError("prune_failed", "prune", `Could not list package versions (${response.status})`);
    const batch = (await json(response, "prune")) as PackageVersion[];
    if (!Array.isArray(batch))
      throw new ActionError("invalid_response", "prune", "Package versions are not a list");
    versions.push(...batch);
    if (batch.length < 100) return versions;
  }
}

/**
 * Deletes the versions of a GHCR image older than its newest `keep` tagged
 * versions. Manifests referenced by a kept index stay, and versions newer
 * than the oldest kept one are never touched (a concurrent push may still be
 * tagging them). Returns how many versions were deleted.
 */
export async function pruneVersions(
  image: string,
  keep: number,
  token: string,
  manifests: ManifestChildren,
  fetcher: Fetch,
): Promise<number> {
  const match = /^ghcr\.io\/([^/]+)\/(.+)$/.exec(image);
  if (!match) throw new ActionError("prune_failed", "prune", `Not a GHCR image: ${image}`);
  const [, owner, name] = match;
  const base = `${await packageScope(fetcher, token, owner)}/packages/container/${encodeURIComponent(name)}`;
  const versions = (await listVersions(fetcher, token, base))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const kept = versions.filter((v) => v.metadata?.container?.tags?.length).slice(0, keep);
  if (kept.length < keep) return 0;
  const cutoff = Date.parse(kept[kept.length - 1].created_at);
  const protectedDigests = new Set(kept.map((v) => v.name));
  for (const version of kept)
    for (const child of await manifests.children(version.name)) protectedDigests.add(child);
  let deleted = 0;
  for (const version of versions) {
    if (protectedDigests.has(version.name) || Date.parse(version.created_at) >= cutoff) continue;
    const response = await github(fetcher, token, `${base}/versions/${version.id}`, "DELETE");
    if (response.ok || response.status === 404) deleted++;
    else
      throw new ActionError("prune_failed", "prune", `Could not delete package version ${version.id} (${response.status})`);
  }
  return deleted;
}
