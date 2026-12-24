/**
 * SEED1b (2026-12-23) — names for mission target servers, by zone.
 *
 * Drawn unused-first against the names already in the world, so two players'
 * targets are not both "Shadow Relay". When a zone's pool is spent, a name
 * repeats with a numeral ("Shadow Relay 2"), still never a duplicate. This was
 * ten names per zone picked at random with no check.
 */
import { pickUnused } from "./pick";

export const TARGET_NAME_POOL: Record<"corporate" | "government" | "underground", string[]> = {
  corporate: [
    "DataVault Systems", "NexGen Analytics", "Pinnacle Financial", "Helix Biotech", "Quantum Dynamics R&D",
    "Sterling Capital", "Apex Logistics", "Meridian Consulting", "Obsidian Technologies", "Prism Data Solutions",
    "Halcyon Insurance", "Northwind Freight", "Vantage Media Group", "Kestrel Aerospace", "Corvid Pharmaceuticals",
    "Bluewater Utilities", "Argent Holdings", "Lumen Retail Cloud", "Tessellate Payroll", "Orchid Health Records",
    "Monarch Shipping", "Cinder Energy", "Atlas Telecom Billing", "Granite Legal Archive", "Silvergate Brokerage",
  ],
  government: [
    "GOV-RELAY-ALPHA", "CENTCOM-NODE-7", "Federal Records Archive", "Cyber Defense Station", "Intelligence Hub BRAVO",
    "DOD-SIGINT-3", "Homeland Security Portal", "Joint Operations Center", "NSA Listening Post", "CERT Response Server",
    "Census Data Repository", "Customs Manifest Server", "Treasury Audit Node", "Border Telemetry Hub", "Courts E-Filing",
    "Municipal Grid Control", "Port Authority Ops", "Signals Relay DELTA", "Tax Records Mirror", "Emergency Broadcast Node",
  ],
  underground: [
    "Shadow Relay", "Ghost Market", "Dead Drop Station", "Null Router", "Zero Day Hub",
    "Dark Pool Exchange", "Phantom Node", "Whisper Network", "The Crypt", "Black Market Terminal",
    "Rust Bucket", "Lantern Room", "Static Garden", "Burner Exchange", "Moth Relay",
    "Velvet Proxy", "Tin Can Telephone", "Sunken Mirror", "Paper Lantern BBS", "Copperhead Cache",
  ],
};

/**
 * A target name for the zone that no server has yet (`taken` = the names in
 * the world). Never null: past the pool, the least-numbered free "<name> N".
 */
export function pickTargetName(zone: string, taken: ReadonlySet<string>, random: () => number = Math.random): string {
  const pool = TARGET_NAME_POOL[zone as keyof typeof TARGET_NAME_POOL] ?? TARGET_NAME_POOL.corporate;
  const base = pickUnused(pool, taken, (n) => n, random)!;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const name = `${base} ${n}`;
    if (!taken.has(name)) return name;
  }
}
