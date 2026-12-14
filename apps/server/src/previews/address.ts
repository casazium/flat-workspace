import { BlockList, isIP } from "node:net";

/**
 * Which addresses link previews may fetch (M1b PR 3; docs/design/m1b-workspace.md, "Link previews"; decision 0074).
 * An address a member typed must never reach our database, the host's internal services or anything else that isn't
 * a public web server, so every rule here is a list of what is allowed, not of what is refused, wherever it can be.
 */

/** The ports a web address may use: the usual one for its scheme, and only that. */
export const USUAL_PORTS: Readonly<Record<string, string>> = { "http:": "80", "https:": "443" };

/** Names that never belong to a public server, by their last labels. */
export const LOCAL_SUFFIXES = [".internal", ".local", ".localhost", ".home.arpa", ".lan", ".intranet", ".corp", ".private"];

// IPv4: everything except what isn't public (RFC 6890's special-purpose registry, and multicast and the reserved block).
const refusedV4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, where clouds keep their metadata service
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.31.196.0", 24], // AS112
  ["192.52.193.0", 24], // AMT
  ["192.88.99.0", 24], // 6to4 relays
  ["192.168.0.0", 16], // private
  ["192.175.48.0", 24], // AS112
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and the broadcast address
] as const) {
  refusedV4.addSubnet(net, bits, "ipv4");
}

// IPv6: only the global unicast range, less the parts inside it that aren't a public machine of its own. Everything
// outside 2000::/3 is refused, which takes in loopback, unspecified, link-local, unique-local, multicast, the forms
// that carry an IPv4 address (::ffff:0:0/96, ::/96, 64:ff9b::/96) and whatever is assigned later.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const refusedV6 = new BlockList();
for (const [net, bits] of [
  ["2001::", 23], // IETF protocol assignments: Teredo (2001::/32), benchmarking, ORCHID and the rest
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, which wraps an IPv4 address
  ["3fff::", 20], // documentation
] as const) {
  refusedV6.addSubnet(net, bits, "ipv6");
}

/** Whether an IP address (as text, IPv6 without brackets) is a public machine that previews may connect to. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !refusedV4.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !refusedV6.check(address, "ipv6");
  return false;
}

export type AddressRules = {
  /** The ports allowed for each scheme. */
  readonly ports: Readonly<Record<string, string>>;
  /** Whether an IP address may be connected to. */
  readonly isAllowed: (address: string) => boolean;
  /** Our own site's host name, which is never fetched. */
  readonly ownHost: string | null;
};

export const DEFAULT_RULES: AddressRules = { ports: USUAL_PORTS, isAllowed: isPublicAddress, ownHost: null };

/** Where to connect: the name (or an IP address as written) and the port, once the address has passed every rule. */
export type Target = { readonly url: URL; readonly host: string; readonly port: number; readonly literal: boolean };

/** The host as connected to: without IPv6's brackets and a fully qualified name's last dot, in lower case. */
const hostOf = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "").toLowerCase();

/**
 * The address a member gave, if previews may fetch it: http or https on its usual port, with no user name or password,
 * a name with a dot that isn't local or ours, or a public IP address written as one. Null otherwise. The URL parser
 * has already turned every way of writing an IPv4 address (`0x7f.1`, `2130706433`) into the usual one.
 */
export function checkUrl(text: string, rules: AddressRules = DEFAULT_RULES): Target | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const usual = rules.ports[url.protocol];
  if (usual === undefined) return null;
  if (url.username !== "" || url.password !== "") return null;
  const port = url.port === "" ? (USUAL_PORTS[url.protocol] ?? "") : url.port;
  if (port !== usual) return null;
  const host = hostOf(url);
  // No empty label: "localhost.." would otherwise pass the name rules as "localhost.".
  if (host === "" || host.split(".").includes("")) return null;
  if (isIP(host) !== 0) return rules.isAllowed(host) ? { url, host, port: Number(port), literal: true } : null;
  if (!host.includes(".") || host === "localhost") return null;
  if (LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;
  if (rules.ownHost !== null && (host === rules.ownHost || host.endsWith(`.${rules.ownHost}`))) return null;
  return { url, host, port: Number(port), literal: false };
}
