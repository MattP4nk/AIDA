/**
 * SEED1b (2026-12-23) — the per-role file pool: what a server of a role MAY
 * hold beyond its core set (serverContentTemplates.coreRoleContent, which
 * every server of the role gets — the navigation hints live there).
 *
 * Each server draws EXTRAS_PER_SERVER entries from its role's pool with a
 * generator seeded by its address and role (pick.ts), so the same server
 * always gets the same files — the seed and runtime Tier 1 agree — and two
 * servers of one role read differently.
 *
 * The seed used to write its own, separate per-role set (prisma/seed.ts
 * getFilesForRole); those files are entries here now, and the seed provisions
 * through the same plan as Tier 1.
 *
 * Every address a file names is one the world has (the server itself, its
 * peers, the Internet Exchange, or a seeded host) — a static file is never a
 * dead reference.
 */
import type { NetworkContext, PlannedFile } from "../services/serverContentTemplates";
import { hashSeed, pickSome, seededRandom } from "./pick";

/** How many pool entries each server gets on top of its core files. */
export const EXTRAS_PER_SERVER = 2;

/** Everything an entry may draw on. `rand` is the server's own generator. */
export interface FileHelpers {
  name: string;
  ip: string;
  subnet: string;
  faction: string;
  domain: string;
  date: string;
  /** Employee `i` of the faction roster (wraps). */
  e: (i: number) => string;
  /** Peer `i`: a linked server, else a network peer, else this server. */
  peer: (i: number) => { name: string; ip: string; role: string };
  peers: Array<{ name: string; ip: string; role: string }>;
  rand: () => number;
  int: (min: number, max: number) => number;
  handle: (person: string) => string;
}

export interface RoleFileEntry {
  /** Stable id — the A8 fingerprint and the tests address entries by it. */
  id: string;
  make: (h: FileHelpers) => PlannedFile;
}

export function fileHelpers(ctx: NetworkContext, rand: () => number): FileHelpers {
  const { server, linkedServers, allNetworkServers, employeeRoster, network } = ctx;
  const peers = linkedServers.length > 0 ? linkedServers : allNetworkServers.filter((s) => s.ip !== server.ip);
  const faction = network?.factionName || "Organization";
  return {
    name: server.name,
    ip: server.ip,
    subnet: server.ip.split(".").slice(0, 3).join("."),
    faction,
    domain: faction.toLowerCase().replace(/[^a-z]/g, "") || "corp",
    date: new Date().toISOString().split("T")[0]!,
    e: (i) => employeeRoster[i % Math.max(1, employeeRoster.length)] ?? "admin",
    peer: (i) => peers[i % Math.max(1, peers.length)] ?? { name: server.name, ip: server.ip, role: server.role },
    peers,
    rand,
    int: (min, max) => min + Math.floor(rand() * (max - min + 1)),
    handle: (person) => person.toLowerCase().replace(/[^a-z0-9]/g, "_"),
  };
}

const IX = "10.0.0.1";

export const ROLE_FILE_POOL: Record<string, RoleFileEntry[]> = {
  gateway: [
    {
      id: "gateway.firewall_conf",
      make: (h) => ({
        path: "/etc/firewall.conf",
        content: `# ${h.name} Firewall Configuration\n# Server: ${h.ip} | Faction: ${h.faction}\n# Last updated: ${h.date}\n\nPOLICY DEFAULT DROP\nALLOW TCP 22 FROM 10.0.0.0/8        # Internal SSH\nALLOW TCP 443 FROM ANY               # HTTPS\nALLOW TCP 8080 FROM ${h.subnet}.0/24  # Local network\nDENY ALL FROM 203.0.113.0/24         # Blocked range\nLOG ALL DENIED TO /var/log/blocked.log\n`,
      }),
    },
    {
      id: "gateway.uplink_log",
      make: (h) => ({
        path: "/var/log/connections.log",
        content: `[${h.date} 23:42:11] CONN ${h.ip} <- ${IX} (Internet Exchange) OK\n[${h.date} 23:44:33] CONN ${h.ip} <- SCAN_PROBE REJECTED\n[${h.date} 00:01:02] CONN ${h.ip} <- ${IX} (Internet Exchange) OK\n[${h.date} 00:15:44] AUTH FAILED from 198.51.100.44 (${h.int(2, 6)} attempts)\n[${h.date} 01:00:00] MAINTENANCE: Connection log rotated\n`,
      }),
    },
    {
      id: "gateway.vpn_users",
      make: (h) => ({
        path: "/etc/vpn/users.list",
        content: `# VPN accounts — ${h.name}\n# Reviewed ${h.date} by ${h.e(0)}\n${[1, 2, 3, 4].map((i) => `${h.handle(h.e(i)).padEnd(22)} ${["active", "active", "suspended", "active"][i - 1]}  last: ${h.peer(i).ip}`).join("\n")}\n`,
        isHidden: true,
      }),
    },
    {
      id: "gateway.change_ticket",
      make: (h) => ({
        path: `/data/config/change_${4000 + h.int(0, 999)}.txt`,
        content: `CHANGE REQUEST\nRequested by: ${h.e(2)}\nApproved by:  ${h.e(0)}\n\nOpen TCP 22 from ${h.peer(0).ip} (${h.peer(0).name}) for the migration window.\nRevert after: ${h.date} 06:00.\n\nNOTE (${h.e(1)}): nobody reverted the last one either.\n`,
      }),
    },
  ],
  router: [
    {
      id: "router.routing_conf",
      make: (h) => ({
        path: "/etc/routing.conf",
        content: `# ${h.name} Routing Table\n# Server: ${h.ip} | Faction: ${h.faction}\n\nROUTE 10.0.0.0/8     via ${h.ip}     metric 10   # Internal\nROUTE 172.16.0.0/12  via ${h.ip}     metric 20   # Corporate\nROUTE 192.168.0.0/16 via ${h.ip}     metric 15   # Government\nROUTE 169.254.0.0/16 via ${h.ip}     metric 25   # Underground\nROUTE 0.0.0.0/0      via ${IX}  metric 100  # Default (IX)\n`,
      }),
    },
    {
      id: "router.traffic_log",
      make: (h) => ({
        path: "/var/log/traffic.log",
        content: `[${h.date} 22:00:00] ROUTE ${h.ip} -> ${IX} | ${(h.rand() * 3).toFixed(1)}MB | HTTPS\n[${h.date} 22:15:33] ROUTE ${h.ip} -> ${IX} | 0.4MB | DNS\n[${h.date} 23:00:01] ROUTE ${IX} -> ${h.ip} | ${(h.rand() * 5).toFixed(1)}MB | DATA_SYNC\n[${h.date} 00:00:00] STATS: ${h.int(400, 1200)} packets routed, ${h.int(3, 30)} dropped, ${h.int(1, 6)} suspicious\n[${h.date} 00:00:01] ALERT: Unusual traffic pattern from 198.51.100.0/24\n`,
      }),
    },
    {
      id: "router.bgp_notes",
      make: (h) => ({
        path: "/data/interfaces/peering_notes.txt",
        content: `Peering notes — ${h.name}\n\n${h.peer(0).name} (${h.peer(0).ip}) flaps every night around 03:00.\n${h.e(1)} thinks it is the backup job. ${h.e(3)} thinks it is someone in the building.\nTemporary fix: static route to ${h.peer(1).ip}. Do NOT tell audit.\n`,
      }),
    },
    {
      id: "router.snmp_community",
      make: (h) => ({
        path: "/etc/snmp/snmpd.conf",
        content: `# SNMP — ${h.name}\nrocommunity public  ${h.subnet}.0/24\nrwcommunity ${h.handle(h.e(0)).slice(0, 6)}${h.int(10, 99)}  ${h.peer(0).ip}\nsyscontact ${h.handle(h.e(0))}@${h.domain}.net\n`,
        isHidden: true,
      }),
    },
  ],
  database: [
    {
      id: "database.users_db",
      make: (h) => ({
        path: "/data/users.db",
        content: `-- ${h.name} User Registry\n-- Server: ${h.ip} | Faction: ${h.faction}\n-- Format: ID | Handle | Access Level | Last Active\n\n001 | admin      | 10 | ${h.date} 00:00:00\n002 | operator   |  5 | ${h.date} 18:30:00\n003 | readonly   |  1 | ${h.date} 12:00:00\n\n-- Total records: 3\n-- Database integrity: VERIFIED\n`,
      }),
    },
    {
      id: "database.query_log",
      make: (h) => ({
        path: "/var/log/queries.log",
        content: `[${h.date} 20:00:00] SELECT * FROM access_log WHERE level > 5 -- admin\n[${h.date} 21:15:00] INSERT INTO audit_trail (action, user) VALUES ('login', 'operator')\n[${h.date} 23:30:00] SELECT count(*) FROM connections WHERE status='active'\n[${h.date} 00:00:00] MAINTENANCE: Index rebuild completed in ${(h.rand() * 4 + 0.5).toFixed(1)}s\n[${h.date} 00:00:01] BACKUP: Snapshot created -> /data/exports/backup_${h.date.replace(/-/g, "")}.sql\n`,
      }),
    },
    {
      id: "database.schema",
      make: (h) => ({
        path: "/data/tables/schema.sql",
        content: `-- ${h.name} schema (excerpt)\nCREATE TABLE personnel (id INT PRIMARY KEY, handle TEXT, clearance INT, home_node TEXT);\nCREATE TABLE transfers (id INT PRIMARY KEY, amount NUMERIC, src TEXT, dst TEXT, approved_by TEXT);\nCREATE TABLE node_inventory (ip TEXT PRIMARY KEY, name TEXT, role TEXT);\n\n-- node_inventory is replicated nightly from ${h.peer(0).name} (${h.peer(0).ip})\n`,
      }),
    },
    {
      id: "database.retention_memo",
      make: (h) => ({
        path: "/data/exports/RETENTION_NOTICE.txt",
        content: `TO: ${h.e(1)}\nFROM: ${h.e(0)}\n\nThe exports directory is not an archive. Anything older than 30 days is\npurged on the 1st. If you need a record kept, copy it to ${h.peer(0).name}.\n\n(Yes, that includes the "temporary" dump from the audit. Especially that.)\n`,
      }),
    },
    {
      id: "database.replication",
      make: (h) => ({
        path: "/etc/replication.conf",
        content: `[replica]\nprimary = ${h.ip}\nstandby = ${h.peer(0).ip}  # ${h.peer(0).name}\nlag_alert_seconds = ${h.int(30, 300)}\nuser = repl_${h.handle(h.e(2)).slice(0, 8)}\n`,
        isHidden: true,
      }),
    },
  ],
  email: [
    {
      id: "email.welcome_msg",
      make: (h) => ({
        path: "/mail/inbox/welcome.msg",
        content: `From: sysadmin@${h.ip}\nTo: all@${h.domain}\nSubject: Mail Server Online\nDate: ${h.date}\n\nThe ${h.name} mail server is now operational.\nAll ${h.faction} communications should route through this node.\n\nStandard encryption protocols are active.\nReport any anomalies to your section lead.\n\n-- ${h.faction} Communications Division\n`,
      }),
    },
    {
      id: "email.smtp_log",
      make: (h) => ({
        path: "/var/log/smtp.log",
        content: `[${h.date} 10:00:00] SMTP READY on ${h.ip}:25\n[${h.date} 12:30:00] MAIL FROM: sysadmin@${h.ip} TO: all | DELIVERED\n[${h.date} 18:00:00] MAIL FROM: ops@${h.ip} TO: admin | DELIVERED\n[${h.date} 00:00:00] QUEUE: 0 pending, ${h.int(20, 90)} delivered today, ${h.int(0, 5)} bounced\n[${h.date} 00:00:01] SPAM FILTER: ${h.int(3, 30)} messages quarantined\n`,
      }),
    },
    {
      id: "email.password_reset",
      make: (h) => ({
        path: "/mail/inbox/password_reset.eml",
        content: `From: it-helpdesk@${h.domain}.net\nTo: ${h.handle(h.e(3))}@${h.domain}.net\nDate: ${h.date}\nSubject: Your password was reset\n\nYour account on ${h.peer(0).name} (${h.peer(0).ip}) was reset at your request.\nTemporary password: ${h.handle(h.e(3)).slice(0, 4)}${h.int(1000, 9999)}!\nYou will be asked to change it at first login.\n`,
      }),
    },
    {
      id: "email.gossip",
      make: (h) => ({
        path: "/mail/sent/re_lunch.eml",
        content: `From: ${h.e(5)}\nTo: ${h.e(6)}\nDate: ${h.date}\nSubject: Re: lunch\n\nCan't today — ${h.e(0)} wants the ${h.peer(1).name} numbers "by end of day" again.\nAlso: did you hear who got their access pulled? Nobody will say why.\n`,
      }),
    },
    {
      id: "email.quarantine",
      make: (h) => ({
        path: "/mail/quarantine/suspicious.eml",
        content: `X-Quarantine-Reason: link to unregistered host\nFrom: "Security Team" <security@${h.domain}-support.net>\nTo: ${h.handle(h.e(2))}@${h.domain}.net\nSubject: URGENT: verify your credentials\n\nYour session on ${h.ip} will expire. Re-enter your password at the link below.\n`,
        isHidden: true,
      }),
    },
  ],
  workstation: [
    {
      id: "workstation.notes_todo",
      make: (h) => ({
        path: "/home/user/notes.txt",
        content: `Personal notes - ${h.name}\n========================\n\nTODO:\n- Check firewall rules on the gateway\n- Update access credentials (overdue!)\n- Review last week's traffic anomalies\n- Submit report to ${h.faction} command\n\nREMEMBER: Default credentials were supposed to be\nrotated last month. Need to follow up with admin.\n\nThe network scan from 198.51.100.x is concerning.\nFiling an incident report tomorrow.\n`,
      }),
    },
    {
      id: "workstation.recon_history",
      make: (h) => ({
        path: "/home/user/.history_old",
        content: `ls -la /etc/\ncat /etc/motd\nping ${IX}\nnmap -sT ${h.subnet}.0/24\nssh admin@${h.ip}\ncat /var/log/system.log | tail -20\nwhoami\n`,
        isHidden: true,
      }),
    },
    {
      id: "workstation.todo_today",
      make: (h) => ({
        path: "/home/user/documents/today.txt",
        content: `${h.date}\n[x] standup\n[ ] ${h.e(1)}: send the ${h.peer(0).name} report\n[ ] ask ${h.e(2)} why my badge stopped working on floor ${h.int(2, 9)}\n[ ] stop writing passwords in this file\n`,
      }),
    },
    {
      id: "workstation.downloads",
      make: (h) => ({
        path: "/home/user/downloads/README_FIRST.txt",
        content: `Tools from ${h.e(4)} — "totally safe, I use them on ${h.peer(1).name}"\n\nnetsweep-2.1.tar.gz\nkeylog_demo.zip   <- delete before audit\n`,
      }),
    },
    {
      id: "workstation.sticky_note",
      make: (h) => ({
        path: "/home/user/.sticky",
        content: `${h.peer(0).name}\n  user: ${h.handle(h.e(0))}\n  pass: same as the wifi, plus ${h.int(1, 9)}\n`,
        isHidden: true,
      }),
    },
  ],
  firewall: [
    {
      id: "firewall.acl_strict",
      make: (h) => ({
        path: "/etc/acl.conf",
        content: `# ${h.name} Access Control List\n# Server: ${h.ip} | Faction: ${h.faction}\n# Security Policy: STRICT\n\n# Whitelist\nALLOW ${IX}         FULL       # Internet Exchange\nALLOW ${h.subnet}.0/24  INTERNAL   # Local subnet\nALLOW 10.10.10.0/24    READ_ONLY  # Training network\n\n# Blacklist\nDENY 198.51.100.0/24   ALL        # Known hostile\nDENY 203.0.113.0/24    ALL        # Suspicious range\n\n# Intrusion Detection\nIDS_MODE ACTIVE\nIDS_SENSITIVITY HIGH\nIDS_ALERT_TARGET admin@${h.ip}\n`,
      }),
    },
    {
      id: "firewall.blocked_log",
      make: (h) => ({
        path: "/var/log/blocked.log",
        content: `[${h.date} 18:22:10] BLOCKED 198.51.100.33 -> ${h.ip}:22 (SSH brute force)\n[${h.date} 18:22:11] BLOCKED 198.51.100.33 -> ${h.ip}:22 (SSH brute force)\n[${h.date} 18:22:12] BLOCKED 198.51.100.33 -> ${h.ip}:22 (rate limited)\n[${h.date} 20:45:00] BLOCKED 203.0.113.50 -> ${h.ip}:443 (certificate mismatch)\n[${h.date} 00:00:00] DAILY: ${h.int(60, 240)} connections blocked, ${h.int(1, 8)} IPs added to watchlist\n`,
      }),
    },
    {
      id: "firewall.exceptions",
      make: (h) => ({
        path: "/etc/rules/exceptions.conf",
        content: `# Temporary exceptions — review weekly (last review: never)\nALLOW ${h.peer(0).ip} -> ANY:3306   # ${h.e(1)}, "just for the report"\nALLOW ${h.peer(1).ip} -> ANY:22     # vendor access, ticket closed months ago\n`,
        isHidden: true,
      }),
    },
    {
      id: "firewall.tuning",
      make: (h) => ({
        path: "/etc/ids/tuning_notes.txt",
        content: `IDS tuning — ${h.e(0)}\n\nSIG-003 fires on every backup run from ${h.peer(0).name}. Raised threshold to ${h.int(10, 40)}/min.\nIf someone brute-forces slower than that, we will not see it. Accepted risk.\n`,
      }),
    },
  ],
  dns: [
    {
      id: "dns.primary_zone",
      make: (h) => ({
        path: "/etc/zones/primary.zone",
        content: `; ${h.name} DNS Zone File\n; Server: ${h.ip} | Faction: ${h.faction}\n; Last modified: ${h.date}\n\n$TTL 3600\n@    IN  SOA  ns1.${h.domain}.net. admin.${h.domain}.net. (\n              ${h.date.replace(/-/g, "")}01 ; Serial\n              3600       ; Refresh\n              900        ; Retry\n              604800     ; Expire\n              86400 )    ; Minimum TTL\n\n@    IN  NS   ns1.${h.domain}.net.\n@    IN  A    ${h.ip}\n${h.peers.slice(0, 4).map((p) => `${p.role.slice(0, 4).padEnd(4)} IN  A    ${p.ip}`).join("\n")}\n`,
      }),
    },
    {
      id: "dns.query_log",
      make: (h) => ({
        path: "/var/log/dns.log",
        content: `[${h.date} 12:00:00] QUERY A gw.${h.domain}.net -> ${h.peer(0).ip}\n[${h.date} 14:30:00] QUERY MX mail.${h.domain}.net -> ${h.peer(1).ip}\n[${h.date} 16:00:00] QUERY A unknown.darknet -> 203.0.113.50 (UNRESOLVED — FLAGGED)\n[${h.date} 00:00:00] STATS: ${h.int(1500, 4000)} queries, ${h.int(20, 80)} NXDOMAIN\n[${h.date} 00:00:01] CACHE: ${h.int(100, 500)} entries, ${h.int(70, 95)}% hit rate\n`,
      }),
    },
    {
      id: "dns.stale_records",
      make: (h) => ({
        path: "/etc/zones/stale.txt",
        content: `Records nobody owns (audit ${h.date}):\n  legacy-ftp.internal   -> ${h.peer(1).ip}\n  test-${h.int(1, 9)}.internal     -> ${h.peer(0).ip}\nOwner unknown. ${h.e(2)} says "leave them, something breaks if you don't".\n`,
      }),
    },
    {
      id: "dns.transfer_acl",
      make: (h) => ({
        path: "/etc/named.acl",
        content: `acl "xfer" { ${h.peer(0).ip}; ${h.peer(1).ip}; };\n// allow-transfer { any; };  <- was like this until ${h.date}\n`,
        isHidden: true,
      }),
    },
  ],
  general: [
    {
      id: "general.system_log",
      make: (h) => ({
        path: "/var/log/system.log",
        content: `[${h.date} 00:00:00] SYSTEM: ${h.name} boot sequence complete\n[${h.date} 00:00:01] NETWORK: Interface eth0 UP at ${h.ip}\n[${h.date} 06:00:00] CRON: Daily maintenance tasks started\n[${h.date} 06:05:23] CRON: Log rotation complete\n[${h.date} 00:00:00] UPTIME: ${h.int(1, 400)}d | LOAD: ${(h.rand()).toFixed(2)} ${(h.rand()).toFixed(2)} ${(h.rand()).toFixed(2)}\n[${h.date} 00:00:01] HEALTH: All systems nominal\n`,
      }),
    },
    {
      id: "general.crontab",
      make: (h) => ({
        path: "/etc/crontab",
        content: `# m h dom mon dow command\n0 3 * * *  /opt/backup.sh ${h.peer(0).ip}\n*/5 * * * * /opt/heartbeat --to ${IX}\n`,
      }),
    },
    {
      id: "general.handover",
      make: (h) => ({
        path: "/data/handover.txt",
        content: `Handover — ${h.name}\n\nOwner moved teams. Ask ${h.e(0)} for anything urgent.\nThe box talks to ${h.peer(0).name} (${h.peer(0).ip}); nobody remembers why.\n`,
      }),
    },
  ],
};

/** The pool entries a server gets: stable for its address and role. */
export function rolePoolEntries(ctx: NetworkContext): RoleFileEntry[] {
  const pool = ROLE_FILE_POOL[ctx.server.role] ?? ROLE_FILE_POOL.general!;
  const rand = seededRandom(hashSeed(`${ctx.server.ip}|${ctx.server.role}`));
  return pickSome(pool, EXTRAS_PER_SERVER, rand);
}

/** The pool files a server gets (rolePoolEntries, made). */
export function rolePoolFiles(ctx: NetworkContext): PlannedFile[] {
  const rand = seededRandom(hashSeed(`${ctx.server.ip}|${ctx.server.role}|content`));
  const h = fileHelpers(ctx, rand);
  return rolePoolEntries(ctx).map((entry) => entry.make(h));
}
