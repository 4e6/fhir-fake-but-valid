import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "./config.ts";
import type { Bundle, Json, LoadedRef } from "./types.ts";

export class AidboxUnavailableError extends Error {}

let authHeader: string | undefined;
function auth(): string {
  if (authHeader) return authHeader;
  let secret = process.env.AIDBOX_SECRET;
  if (!secret) {
    try {
      const yaml = readFileSync(join(ROOT, "aidbox/docker-compose.yaml"), "utf8");
      secret = /BOX_ROOT_CLIENT_SECRET\s*[:=]\s*["']?([^"'\s#]+)/.exec(yaml)?.[1];
    } catch {}
  }
  if (!secret) {
    throw new AidboxUnavailableError(
      "Aidbox secret not found: set AIDBOX_SECRET or BOX_ROOT_CLIENT_SECRET in aidbox/docker-compose.yaml",
    );
  }
  return (authHeader = "Basic " + Buffer.from(`root:${secret}`).toString("base64"));
}

const down = (e: unknown) =>
  new AidboxUnavailableError(
    `Aidbox at ${config.aidboxPublicUrl} is unreachable (${(e as Error).message}). Start it with: cd aidbox && docker compose up -d`,
  );

async function call(method: string, path: string, body?: Json, timeoutMs = config.serviceTimeoutMs): Promise<Response> {
  const headers: Record<string, string> = { Authorization: auth(), Accept: "application/fhir+json" };
  if (body !== undefined) headers["Content-Type"] = "application/fhir+json";
  try {
    return await fetch(`${config.aidboxUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw down(e);
  }
}

export async function checkAidbox(): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${config.aidboxUrl}/health`, { signal: AbortSignal.timeout(5000) });
  } catch (e) {
    throw down(e);
  }
  if (!res.ok) throw new AidboxUnavailableError(`Aidbox health check returned HTTP ${res.status}`);
  auth();
}

/** Patients in Aidbox that this tool made. Also proves that the credentials work. */
export async function countGenerated(timeoutMs: number): Promise<number> {
  const res = await call("GET", `/fhir/Patient?_source=${encodeURIComponent(config.sourceTag)}&_summary=count`, undefined, timeoutMs);
  if (res.status === 401 || res.status === 403) throw new Error("Running, but it refused the root client's secret");
  const body: Json = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.total !== "number") throw new Error(`Running, but a search failed (HTTP ${res.status})`);
  return body.total;
}

const describe = (oo: Json, status: number) =>
  oo?.issue?.[0]?.diagnostics ?? oo?.issue?.[0]?.details?.text ?? `Aidbox returned HTTP ${status}`;

export async function loadBundle(bundle: Bundle) {
  const res = await call("POST", "/fhir", bundle);
  const outcome: Json = await res.json().catch(() => ({}));
  if (res.status !== 200 || outcome.type !== "transaction-response") {
    return { ok: false as const, reason: describe(outcome, res.status), outcome };
  }
  const refs: LoadedRef[] = [];
  let patientLink: string | undefined;
  for (const e of outcome.entry ?? []) {
    const m = /\/([A-Za-z]+)\/([^/]+)\/_history\//.exec(e.response?.location ?? "");
    if (!m) continue;
    refs.push({ resourceType: m[1]!, id: m[2]! });
    if (m[1] === "Patient" && !patientLink) {
      patientLink = `${config.aidboxPublicUrl}/ui/console#/resource-types/Patient/${m[2]}`;
    }
  }
  return { ok: true as const, refs, ...(patientLink ? { patientLink } : {}) };
}

export async function preload(paths: string[]): Promise<void> {
  for (const p of paths) {
    const resource = JSON.parse(readFileSync(join(ROOT, p), "utf8"));
    const res = await call("PUT", `/fhir/${resource.resourceType}/${resource.id}`, resource);
    if (!res.ok) throw new Error(`Aidbox refused ${p}: ${describe(await res.json().catch(() => ({})), res.status)}`);
  }
}

/**
 * Stores one profile, ValueSet or CodeSystem; returns the reason when Aidbox refuses it. Never replaces a different
 * resource that happens to have the same id, because this may be somebody's own Aidbox.
 */
export async function putCanonical(resource: Json): Promise<string | undefined> {
  const path = `/fhir/${resource.resourceType}/${resource.id}`;
  const existing = await call("GET", path);
  const old: Json = await existing.json().catch(() => ({}));
  if (existing.ok) {
    if (old.url !== resource.url) return `Aidbox already has another ${resource.resourceType} with the id ${resource.id}`;
    if (old.version === resource.version) return undefined;
  }
  const res = await call("PUT", path, resource);
  return res.ok ? undefined : describe(await res.json().catch(() => ({})), res.status);
}

export async function deleteRefs(refs: LoadedRef[]): Promise<number> {
  const rank = (t: string) => (t === "Observation" ? 0 : t === "Condition" ? 1 : t === "Patient" ? 3 : 2);
  const ordered = [...refs].sort((a, b) => rank(a.resourceType) - rank(b.resourceType));
  let deleted = 0;
  for (const r of ordered) {
    const res = await call("DELETE", `/fhir/${r.resourceType}/${r.id}`);
    if (res.ok) deleted++;
    else if (res.status !== 404 && res.status !== 410) throw new Error(`Deleting ${r.resourceType}/${r.id}: HTTP ${res.status}`);
  }
  return deleted;
}
