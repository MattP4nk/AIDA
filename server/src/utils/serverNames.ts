/** SEED1a: names for servers the world grows at runtime. */

const ROLE_LABEL: Record<string, string> = {
  gateway: "Gateway", router: "Router", firewall: "Firewall", dns: "DNS",
  workstation: "Workstation", database: "Data Store", email: "Mail Relay", general: "Node",
};
const ZONE_LABEL: Record<string, string> = {
  corporate: "Corp", government: "Gov", underground: "Node", public: "Public", tutorial: "Training",
};

/** A plain, honest name when nobody supplied one: zone, role, host number. */
export function defaultServerName(type: string, role: string, ip: string): string {
  return `${ZONE_LABEL[type] ?? "Host"} ${ROLE_LABEL[role] ?? "Node"} ${ip.split(".").at(-1)}`;
}

