// Who is using the dashboard, and which addresses it answers on.
//
// There is no sign-in: the dashboard is only reachable on the server itself and
// over Tailscale, and anyone who can reach it is trusted (docs/PLAN.md). Two
// things stay:
//
// - The AI agent view. A browser (the agent's own browser profile) is switched
//   to it once, on /agent-mode. From then on that browser gets the agent's
//   limited rights. The dashboard has no button to leave it, so an agent that
//   reads instructions hidden in an application can't switch itself back.
//   Clearing the site's cookies in that browser profile ends it. This guards
//   against the agent's mistakes; it is not a lock against people, since anyone
//   on the network can open the dashboard in another browser with full access.
// - The host check. A website could point a name it owns at this server's
//   address (DNS rebinding) and then use the dashboard from your browser. The
//   dashboard only answers to the names it is really reached by.
import type { Role } from "../core/states.ts";

export const AGENT_COOKIE = "bawwab_agent";
/** Browsers keep a cookie for at most 400 days. */
export const AGENT_COOKIE_DAYS = 400;

/** Any value of the agent cookie means the AI agent view, so there is nothing to forge. */
export function roleFromCookie(agentCookie: string | undefined): Role {
  return agentCookie ? "agent" : "user";
}

/** The host name without the port, lower case. "[::1]:8080" -> "::1". */
export function hostName(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end === -1 ? "" : h.slice(1, end);
  }
  const colon = h.lastIndexOf(":");
  return colon === -1 ? h : h.slice(0, colon);
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const TAILSCALE = new RegExp(`^(?:${LABEL}\\.){1,2}ts\\.net$`);
const LOCAL = new RegExp(`^(?:${LABEL}\\.)*${LABEL}\\.local$`);
const ONE_WORD = new RegExp(`^${LABEL}$`);

/**
 * Is this Host header one the dashboard answers to? Yes for the DASHBOARD_URL's
 * host, localhost, an IP address (a local network or Tailscale address), a
 * Tailscale name (*.ts.net), a local name (*.local) and a one-word name
 * (MagicDNS, "myserver"). Rebinding needs a name the attacker owns on the
 * internet, which is none of these.
 */
export function isAllowedHost(host: string | undefined, dashboardUrl: string): boolean {
  if (!host) return false;
  const name = hostName(host);
  if (!name || name.length > 253) return false;
  let own: string | undefined;
  try {
    own = new URL(dashboardUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    own = undefined;
  }
  if (name === own || name === "localhost") return true;
  const ip = IPV4.exec(name);
  if (ip) return ip.slice(1).every((p) => Number(p) <= 255);
  if (name.includes(":")) return /^[0-9a-f:.]+$/.test(name); // IPv6
  return TAILSCALE.test(name) || LOCAL.test(name) || ONE_WORD.test(name);
}
