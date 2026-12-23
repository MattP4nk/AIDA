/**
 * SEED1a (2026-12-23) — the one place a server is ADDED to the world at runtime.
 *
 * Maintainer direction: "when an objective needs a file or server that does
 * not exist we need to create that file and server, and connect it to the
 * network. This means that the networks need to be able to grow organically
 * as the AI models create missions and content."
 *
 * Before this, three writers each did part of it and none did all of it:
 * mission targets got no network, role or link (so `connect`, which needs a
 * direct link, could not reach them); servers named by AI content became
 * admin drafts nobody approved (dead references); approved drafts placed and
 * linked a server but bypassed content provisioning's owner rules. Here a new
 * server always gets: an address in its network's range, a role, an NPC
 * owner, a link into the world (its network's gateway, else the Internet
 * Exchange), an `origin`, and queued content.
 */
import "reflect-metadata";
import { injectable, inject } from "tsyringe";
import type { PrismaClient } from "@prisma/client";
import type { Logger } from "pino";
import { PRISMA_CLIENT, LOGGER, IP_SERVICE, SERVER_SERVICE, NETWORK_TOPOLOGY_SERVICE } from "../di/tokens";
import type IPService from "./ipService";
import { IPZone } from "../../../shared/types/network";
import type ServerService from "./serverService";
import type NetworkTopologyService from "./networkTopologyService";
import { resolveNpcOwnerId } from "../../prisma/npcOwnership";
import { resolveTopologyFromIP } from "./referenceValidationService";
import { defaultServerName } from "../utils/serverNames";
import { WORLD_GROWTH_MAX_SERVERS_PER_NETWORK, WORLD_GROWTH_REFERENCES_PER_HOUR } from "../config/gameBalance";

export type GrowthOrigin = "mission_target" | "ai_reference" | "draft" | "admin";

export interface MaterializeRequest {
  origin: GrowthOrigin;
  /** For the log: what needed this server. */
  reason: string;
  /** A specific address (AI content named it). Else one is allocated. */
  ip?: string;
  name?: string;
  role?: string;
  /** Zone type (corporate | government | underground) when no ip is given. */
  type?: string;
  /** A specific network, when no ip is given (an admin-approved draft names one). */
  networkId?: string | null;
  factionId?: string | null;
  encryptionLevel?: number;
  securityLevel?: number;
  firewallLevel?: number;
  maxConnections?: number;
  isPublic?: boolean;
  accessMethod?: string;
  accessKey?: string | null;
  ownerId?: string | null;
  generatedForUserId?: string | null;
}

export interface GrownServer {
  id: string;
  ipAddress: string;
  name: string;
  type: string;
  role: string;
  networkId: string | null;
  ownerId: string | null;
}

export type MaterializeResult =
  | { created: true; server: GrownServer }
  | { created: false; reason: "exists"; server: GrownServer }
  | { created: false; reason: "invalid_ip" | "reserved_range" | "unknown_range" | "growth_cap" | "network_full" | "no_anchor" };

const SERVER_SELECT = { id: true, ipAddress: true, name: true, type: true, role: true, networkId: true, ownerId: true } as const;

/** Address space nothing may be grown into. */
export function reservedRangeReason(ip: string): string | null {
  const o = ip.split(".").map((x) => Number(x));
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return "invalid";
  const [a, b, c, d] = o as [number, number, number, number];
  if (a === 0 || a === 127 || a === 255 || a >= 224 || d === 0 || d === 255) return "special";
  if (a === 10 && b === 10 && c === 10) return "training network (curated)";
  if (a === 10 && b !== 0) return "player home range";
  return null;
}

@injectable()
export class WorldGrowthService {
  constructor(
    @inject(PRISMA_CLIENT) private prisma: PrismaClient,
    @inject(LOGGER) private logger: Logger,
  ) {}

  /**
   * Make sure a server exists and is part of the world. Re-entrant: an
   * address that already exists is returned, not duplicated.
   */
  async materializeServer(req: MaterializeRequest): Promise<MaterializeResult> {
    // Dynamic: the container imports this module (a static import is a cycle).
    const { getService } = await import("../di/container");
    let networkId: string | null = null;
    let anchorId: string | null = null;
    let linkType = "lan";
    let latency = 8;
    let type = req.type ?? "corporate";
    let factionId = req.factionId ?? null;
    let securityLevel = req.securityLevel;
    let firewallLevel = req.firewallLevel;
    let ip = req.ip;

    if (ip) {
      const reserved = reservedRangeReason(ip);
      if (reserved === "invalid") return { created: false, reason: "invalid_ip" };
      if (reserved) return { created: false, reason: "reserved_range" };
      const existing = await this.prisma.gameServer.findUnique({ where: { ipAddress: ip }, select: SERVER_SELECT });
      if (existing) return { created: false, reason: "exists", server: existing };
      const topo = await resolveTopologyFromIP(this.prisma, ip);
      if (!topo.matched) return { created: false, reason: "unknown_range" };
      networkId = topo.networkId;
      anchorId = topo.gatewayId;
      linkType = topo.linkType;
      latency = topo.latency;
      type = topo.type;
      factionId = factionId ?? topo.factionId;
      securityLevel ??= topo.securityLevel;
      firewallLevel ??= topo.firewallLevel;
      if (networkId && (await this.isDungeonNetwork(networkId))) return { created: false, reason: "reserved_range" };
    } else {
      if (req.networkId && (await this.isDungeonNetwork(req.networkId))) return { created: false, reason: "reserved_range" };
      const placement = req.networkId
        ? await this.placeInNetwork(req.networkId)
        : await this.placeByZone(type, factionId ?? undefined);
      networkId = placement.networkId;
      anchorId = placement.gatewayId;
      if (placement.type) type = placement.type;
      const ipService = getService<IPService>(IP_SERVICE);
      ip = (placement.subnet ? await ipService.generateUniqueIPInSubnet(placement.subnet) : null)
        ?? await ipService.generateUniqueIP(ZONE_FOR_TYPE[type] ?? IPZone.CORPORATE);
    }

    if (req.origin === "ai_reference") {
      const since = new Date(Date.now() - 60 * 60 * 1000);
      const grown = await this.prisma.gameServer.count({ where: { origin: "ai_reference", createdAt: { gte: since } } });
      if (grown >= WORLD_GROWTH_REFERENCES_PER_HOUR) return { created: false, reason: "growth_cap" };
      if (networkId && (await this.prisma.gameServer.count({ where: { networkId } })) >= WORLD_GROWTH_MAX_SERVERS_PER_NETWORK) {
        return { created: false, reason: "network_full" };
      }
    }

    const topology = getService<NetworkTopologyService>(NETWORK_TOPOLOGY_SERVICE);
    if (!anchorId && !(await topology.findInternetExchange())) return { created: false, reason: "no_anchor" };

    const role = req.role ?? "workstation";
    const ownerId = req.ownerId !== undefined ? req.ownerId : await resolveNpcOwnerId(this.prisma, { factionId, type });
    const serverService = getService<ServerService>(SERVER_SERVICE);
    let server: { id: string };
    try {
      server = await serverService.createServer({
        name: req.name ?? defaultServerName(type, role, ip),
        ipAddress: ip,
        type,
        role,
        networkId,
        factionId,
        ownerId,
        origin: req.origin,
        generatedForUserId: req.generatedForUserId ?? null,
        encryptionLevel: req.encryptionLevel ?? 1,
        maxConnections: req.maxConnections ?? 10,
        ...(securityLevel !== undefined ? { securityLevel } : {}),
        ...(firewallLevel !== undefined ? { firewallLevel } : {}),
        ...(req.isPublic !== undefined ? { isPublic: req.isPublic } : {}),
        ...(req.accessMethod ? { accessMethod: req.accessMethod } : {}),
        ...(req.accessKey !== undefined ? { accessKey: req.accessKey } : {}),
      });
    } catch (err) {
      // Two writers raced for one address: the other one built it.
      if ((err as { code?: string }).code === "P2002" && req.ip) {
        const existing = await this.prisma.gameServer.findUnique({ where: { ipAddress: req.ip }, select: SERVER_SELECT });
        if (existing) return { created: false, reason: "exists", server: existing };
      }
      throw err;
    }

    // The way in: behind the network's gateway (traversal is the game), else
    // off the Internet Exchange. A server with no link cannot be reached.
    if (anchorId) {
      await topology.createBidirectionalLink(server.id, anchorId, { ...(networkId ? { networkId } : {}), linkType, latency });
    } else {
      await topology.linkToExchange(server.id, { linkType: "wan", latency: 40 });
    }

    const grown = await this.prisma.gameServer.findUniqueOrThrow({ where: { id: server.id }, select: SERVER_SELECT });
    this.logger.info({ ...grown, origin: req.origin, reason: req.reason, linkedTo: anchorId ?? "internet-exchange" }, "World grew: server added");
    return { created: true, server: grown };
  }

  /**
   * Where a server of this zone goes when no address is given: the faction's
   * network when there is one, else a visible network of the zone; never a
   * hidden network or a dungeon. Its gateway is the way in, its /24 the
   * address space.
   */
  private async placeByZone(type: string, factionId?: string): Promise<{
    networkId: string | null; gatewayId: string | null; subnet: string | null; type: string | null;
  }> {
    const base = { isHidden: false, darknetInstance: null };
    const candidates = await this.prisma.network.findMany({
      where: factionId ? { ...base, factionId } : { ...base, zone: type },
      select: { id: true, zone: true, servers: { where: { role: "gateway" }, select: { id: true, ipAddress: true }, take: 1 } },
    });
    const withGateway = candidates.filter((n) => n.servers.length > 0);
    const pool = withGateway.length > 0 ? withGateway : candidates;
    const network = pool[Math.floor(Math.random() * pool.length)];
    if (!network) return { networkId: null, gatewayId: null, subnet: null, type: null };
    const gateway = network.servers[0] ?? null;
    return {
      networkId: network.id,
      gatewayId: gateway?.id ?? null,
      subnet: gateway ? gateway.ipAddress.split(".").slice(0, 3).join(".") : null,
      type: ["corporate", "government", "underground"].includes(network.zone) ? network.zone : null,
    };
  }

  /** The named network: its gateway is the way in, its /24 the address space. */
  private async placeInNetwork(networkId: string): Promise<{
    networkId: string | null; gatewayId: string | null; subnet: string | null; type: string | null;
  }> {
    const network = await this.prisma.network.findUnique({
      where: { id: networkId },
      select: { id: true, zone: true, servers: { where: { role: "gateway" }, select: { id: true, ipAddress: true }, take: 1 } },
    });
    if (!network) return { networkId: null, gatewayId: null, subnet: null, type: null };
    const gateway = network.servers[0] ?? null;
    return {
      networkId: network.id,
      gatewayId: gateway?.id ?? null,
      subnet: gateway ? gateway.ipAddress.split(".").slice(0, 3).join(".") : null,
      type: ["corporate", "government", "underground"].includes(network.zone) ? network.zone : null,
    };
  }

  private async isDungeonNetwork(networkId: string): Promise<boolean> {
    return (await this.prisma.darkNetInstance.count({ where: { networkId } })) > 0;
  }
}

const ZONE_FOR_TYPE: Record<string, IPZone> = {
  corporate: IPZone.CORPORATE,
  government: IPZone.GOVERNMENT,
  underground: IPZone.UNDERGROUND,
};

export default WorldGrowthService;
