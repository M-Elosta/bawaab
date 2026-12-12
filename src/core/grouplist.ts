// Naming and finding groups on the settings page. Pure: no I/O.
// The bot can be in hundreds of groups, some with no name and some with the same name.

/** The last 4 characters of the group's ID (before "@g.us"), to tell groups apart. */
export function shortGroupId(jid: string): string {
  const id = jid.split("@")[0] ?? jid;
  return id.slice(-4);
}

/**
 * A label for each group: its name; "(no name) …1234" when it has none; and
 * "Name …1234" when another group has the same name.
 */
export function groupLabels(groups: readonly { jid: string; name: string | undefined }[]): Map<string, string> {
  const key = (name: string | undefined) => (name ?? "").trim().toLowerCase();
  const counts = new Map<string, number>();
  for (const g of groups) if (key(g.name)) counts.set(key(g.name), (counts.get(key(g.name)) ?? 0) + 1);
  const labels = new Map<string, string>();
  for (const g of groups) {
    const name = (g.name ?? "").trim();
    if (!name) labels.set(g.jid, `(no name) …${shortGroupId(g.jid)}`);
    else if ((counts.get(key(name)) ?? 0) > 1) labels.set(g.jid, `${name} …${shortGroupId(g.jid)}`);
    else labels.set(g.jid, name);
  }
  return labels;
}

export interface GroupSearch {
  /** Words to find in the label or the group ID. */
  q: string;
  /** Only groups where the bot is an admin. */
  adminOnly: boolean;
}

/** Filter groups by search words (all must match, any case) and the admin filter. */
export function filterGroups<T extends { jid: string; label: string; botIsAdmin: boolean | undefined }>(rows: readonly T[], search: GroupSearch): T[] {
  const words = search.q.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    if (search.adminOnly && !r.botIsAdmin) return false;
    const hay = `${r.label} ${r.jid}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** Why screening can't be switched on for this group, or undefined if it can. */
export function cannotSwitchOn(g: { connected: boolean; info?: { botIsAdmin: boolean; approvalRequired: boolean } | undefined }): string | undefined {
  if (!g.connected) return "WhatsApp isn't connected";
  if (!g.info) return "The bot is not in this group";
  if (!g.info.botIsAdmin) return "The bot isn't an admin";
  if (!g.info.approvalRequired) return "Approve new participants is off";
  return undefined;
}
