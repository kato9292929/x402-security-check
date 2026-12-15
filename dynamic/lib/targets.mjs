/**
 * Only hosts listed in targets.json may be contacted. Every request URL is built from a listed
 * host and checked again after parsing, so a path cannot point the request at another host.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const TARGETS_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "targets.json");

export class TargetNotAllowed extends Error {
  constructor(message) {
    super(message);
    this.name = "TargetNotAllowed";
  }
}

export function loadTargets(file = TARGETS_FILE) {
  const j = JSON.parse(readFileSync(file, "utf8"));
  return (j.targets ?? []).map((t) => ({ ...t, host: String(t.host).toLowerCase() }));
}

/** "jin.x402jp.com", "https://jin.x402jp.com/..." -> the listed target, or TargetNotAllowed. */
export function resolveTarget(input, targets = loadTargets()) {
  let host = String(input ?? "").trim().toLowerCase();
  if (/^[a-z]+:\/\//.test(host)) {
    try {
      host = new URL(host).host;
    } catch {
      throw new TargetNotAllowed(`not a host or URL: ${input}`);
    }
  }
  host = host.replace(/\/.*$/, "");
  const t = targets.find((x) => x.host === host);
  if (!t) throw new TargetNotAllowed(`${host || "(empty)"} is not in dynamic/targets.json; nothing was sent`);
  return t;
}

/** https://<target host><path>. The path is sent as written (double slashes, case), the host never changes. */
export function targetUrl(target, path) {
  if (typeof path !== "string" || !path.startsWith("/")) throw new TargetNotAllowed(`path must start with "/": ${path}`);
  const url = `https://${target.host}${path}`;
  const u = new URL(url);
  if (u.protocol !== "https:" || u.host !== target.host || u.username || u.password) {
    throw new TargetNotAllowed(`request would leave ${target.host}: ${path}`);
  }
  return url;
}

/** The RPC URL listed for a network of this target (paid cases only). */
export function rpcFor(target, network) {
  const url = target.rpc?.[network];
  if (!url) throw new TargetNotAllowed(`no RPC listed for ${network} in targets.json`);
  return url;
}
