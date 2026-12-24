/**
 * SEED1b (2026-12-23) — Tier 1 static content, independent of the DI
 * container, so the SEED and runtime provisioning write the SAME content
 * through the same code. Before this the seed wrote its own per-role file set
 * (prisma/seed.ts getFilesForRole) and runtime Tier 1 another; a seeded
 * server and a grown server of one role had nothing in common.
 *
 * Moved verbatim from ServerContentService (buildNetworkContext's Tier 1
 * part, applyContentPlan, the standalone filesystem path), which now calls
 * these. One change on the way: directory flags are applied by path.
 */
import type { PrismaClient } from "@prisma/client";
import {
  generateEncodedFiles,
  generateFactionSecrets,
  generateRoleContent,
  getEmployeeRoster,
  type NetworkContext,
  type ServerContentPlan,
} from "./serverContentTemplates";

/** What loadNetworkContext needs of a server. */
export interface StaticContentServer {
  id: string;
  name: string;
  ipAddress: string;
  type: string;
  role: string | null;
  securityLevel: number;
  networkId: string | null;
  faction?: { name: string; shortName: string | null } | null;
}

/**
 * A server's place in the world as Tier 1 sees it: its network, peers,
 * links, the faction roster and secrets, and its existing directories.
 */
export async function loadNetworkContext(prisma: PrismaClient, server: StaticContentServer): Promise<NetworkContext> {
      const role = server.role || "general";
      const networkId = server.networkId;
      const factionShortName = server.faction?.shortName || null;

      // Get linked servers via topology
      const linkedServers: Array<{ name: string; ip: string; role: string }> = [];
      let allNetworkServers: Array<{ name: string; ip: string; role: string }> =
        [];

      if (networkId) {
        const networkServers = await prisma.gameServer.findMany({
          where: { networkId },
          select: { id: true, name: true, ipAddress: true, role: true },
        });
        allNetworkServers = networkServers
          .filter((s) => s.id !== server.id)
          .map((s) => ({ name: s.name, ip: s.ipAddress, role: s.role }));
      }

      // Get directly linked servers
      const links = await prisma.serverLink.findMany({
        where: {
          OR: [{ sourceId: server.id }, { targetId: server.id }],
          isActive: true,
        },
        include: { source: true, target: true },
      });

      const seenIds = new Set<string>();
      for (const link of links) {
        const other = link.sourceId === server.id ? link.target : link.source;
        if (!seenIds.has(other.id)) {
          seenIds.add(other.id);
          linkedServers.push({
            name: other.name,
            ip: other.ipAddress,
            role: other.role,
          });
        }
      }

      // Get network info
      let networkInfo: NetworkContext["network"] = null;
      if (networkId) {
        const net = await prisma.network.findUnique({
          where: { id: networkId },
          select: { name: true, zone: true },
        });
        if (net) {
          networkInfo = {
            name: net.name,
            zone: net.zone,
            factionName: server.faction?.name || null,
            factionShortName,
          };
        }
      }

      const employeeRoster = getEmployeeRoster(factionShortName);
      const secrets = generateFactionSecrets(
        factionShortName,
        allNetworkServers,
      );

      // Get existing directory structure so AI can nest files properly
      const existingNodes = await prisma.fileSystemNode.findMany({
        where: { serverId: server.id, type: "directory" },
        select: { id: true, name: true, parentId: true },
      });
      const nameMap = new Map(existingNodes.map(n => [n.id, n.name]));
      const parentMap = new Map(existingNodes.map(n => [n.id, n.parentId]));
      const getPath = (id: string): string => {
        const parts: string[] = [];
        let cur: string | null | undefined = id;
        while (cur && nameMap.has(cur)) {
          const name = nameMap.get(cur)!;
          if (name !== "/") parts.unshift(name);
          cur = parentMap.get(cur);
        }
        return "/" + parts.join("/");
      };
      const existingDirs = existingNodes
        .map(n => getPath(n.id))
        .filter(p => p !== "/")
        .sort();

  return {
    server: {
      name: server.name,
      ip: server.ipAddress,
      type: server.type,
      role,
      securityLevel: server.securityLevel,
    },
    network: networkInfo,
    linkedServers,
    allNetworkServers,
    employeeRoster,
    secrets,
    existingDirs,
  };
}

/** Tier 1: the role's content, the faction secrets for this role, encoded files. */
export function buildStaticPlan(ctx: NetworkContext): ServerContentPlan {
  const plan = generateRoleContent(ctx);
  const files = [...plan.files];
  for (const secret of ctx.secrets) {
    if (secret.targetRole !== ctx.server.role && secret.targetRole !== "general") continue;
    files.push({
      path: `/data/${secret.fileName}`,
      content: secret.content,
      isHidden: secret.isHidden,
      isEncrypted: secret.isEncrypted,
    });
  }
  files.push(...generateEncodedFiles(ctx));
  return { directories: plan.directories, files };
}

/**
 * A system filesystem: a root (deterministic id — see below) and the base
 * directories. Re-entrant.
 */
export async function ensureSystemFilesystem(prisma: PrismaClient, serverId: string, createdBy: string | null): Promise<void> {
    // System filesystems have NO owner — see the OWNERSHIP note in
    // applyContentPlan. This was the second copy of the same `findFirst()`
    // pick, justified as "a valid user ID for createdBy FK"; the column is
    // nullable (`onDelete: SetNull`), so null IS valid, and it is what every
    // existing system node carries.

    // ── D7: this is the function that produced the observed duplicate ───────
    // The `hasRoot` check above is a check-then-create with an await between
    // it and the writes, so two concurrent provisioning calls both saw no root
    // and both ran this. That is how the AI-provisioned "Phantom Probe Node"
    // ended up with TWO `/home` directories created in the same second, each
    // holding a different child — the violation that motivated the constraint.
    //
    // ROOT: `@@unique([serverId, parentId, name])` does NOT cover roots —
    // `parentId` is null and Postgres treats NULLs as distinct — so an upsert
    // on that key is impossible (Prisma types the compound's `parentId` as
    // non-nullable). Instead the root gets a DETERMINISTIC id, which makes the
    // PRIMARY KEY do the work: a concurrent creator collides there and the
    // upsert resolves to the existing row. No schema change needed.
    // The `hasRoot` early-return above still covers servers whose root predates
    // this and therefore has a cuid.
    const root = await prisma.fileSystemNode.upsert({
      where: { id: `root_${serverId}` },
      create: {
        id: `root_${serverId}`,
        serverId,
        name: "/",
        type: "directory",
        content: null,
        permissions: { owner: 15, faction: 5, others: 5 },
        size: 0,
        createdBy,
      },
      update: {},
    });

    const baseDirs = ["etc", "home", "var", "tmp", "logs", "data"];
    for (const dir of baseDirs) {
      // CHILDREN are covered by the unique, so this is a real upsert.
      await prisma.fileSystemNode.upsert({
        where: {
          serverId_parentId_name: { serverId, parentId: root.id, name: dir },
        },
        create: {
          serverId,
          parentId: root.id,
          name: dir,
          type: "directory",
          content: null,
          permissions: { owner: 15, faction: 5, others: 5 },
          size: 0,
          createdBy,
        },
        update: {},
      });
    }
}

/**
 * Write a content plan onto a server's filesystem (directories, files, flags).
 * Re-entrant: an existing file is left alone.
 */
export async function writeContentPlan(
  prisma: PrismaClient,
  serverId: string,
  ownerId: string,
  plan: ServerContentPlan,
  /** GEN3b: Tier 2 output — stamped aiGeneratedAt, so it can be rotated. */
  opts: { aiGenerated?: boolean } = {},
  logger?: { debug: (obj: object, msg: string) => void },
): Promise<void> {
  const aiGeneratedAt = opts.aiGenerated ? new Date() : null;
  // OWNERSHIP. System content has NO owner: `createdBy` is what fileService
  // grants owner-level access on (canRead returns before the hack-depth
  // `requiredAccessLevel` gate; canWrite bypasses isProtected at root).
  // This used to resolve "system" to `user.findFirst()` with no orderBy —
  // whichever row Postgres returned first, which shifts as rows are
  // updated — making that user owner of every new system file it wrote.
  // In the dev DB it happened to be the NPC `sysadmin`; nothing guaranteed
  // it. null is also what all existing system content already carries.
  const createdBy = ownerId === "system" ? null : ownerId;

  // Get or find root
  const root = await prisma.fileSystemNode.findFirst({
    where: { serverId, parentId: null, type: "directory" },
  });
  if (!root) return;

  // Build a path→node cache
  const pathCache = new Map<string, string>();
  pathCache.set("/", root.id);

  // Load existing nodes
  const existing = await prisma.fileSystemNode.findMany({
    where: { serverId },
    select: { id: true, name: true, parentId: true },
  });

  // Build path map from existing nodes
  const parentMap = new Map<string, string>();
  for (const node of existing) {
    if (node.parentId) parentMap.set(node.id, node.parentId);
  }
  const nameMap = new Map<string, string>();
  for (const node of existing) {
    nameMap.set(node.id, node.name);
  }

  const getPath = (nodeId: string): string => {
    const parts: string[] = [];
    let current: string | undefined = nodeId;
    while (current && nameMap.has(current)) {
      const name = nameMap.get(current)!;
      if (name !== "/") parts.unshift(name);
      current = parentMap.get(current);
    }
    return "/" + parts.join("/");
  };

  for (const node of existing) {
    pathCache.set(getPath(node.id), node.id);
  }

  // Helper: ensure directory path exists, return its node ID
  const ensureDir = async (dirPath: string): Promise<string | null> => {
    if (pathCache.has(dirPath)) return pathCache.get(dirPath)!;

    const parts = dirPath.split("/").filter(Boolean);
    let currentParentId = root.id;
    let currentPath = "";

    for (const part of parts) {
      currentPath += "/" + part;
      if (pathCache.has(currentPath)) {
        currentParentId = pathCache.get(currentPath)!;
        continue;
      }

      try {
        // D7: upsert — content provisioning is re-entrant by design
        // (ContentQueueService retries, and `ensureReady` can be driven by
        // two players connecting at once), so an intermediate directory that
        // another run just created is expected, not an error.
        const node = await prisma.fileSystemNode.upsert({
          where: {
            serverId_parentId_name: {
              serverId,
              parentId: currentParentId,
              name: part,
            },
          },
          update: {},
          create: {
            serverId,
            parentId: currentParentId,
            name: part,
            type: "directory",
            content: null,
            permissions: { owner: 15, faction: 5, others: 5 },
            size: 0,
            createdBy,
          },
        });
        pathCache.set(currentPath, node.id);
        currentParentId = node.id;
      } catch {
        // Already exists — find it
        const found = await prisma.fileSystemNode.findFirst({
          where: { serverId, parentId: currentParentId, name: part },
        });
        if (found) {
          pathCache.set(currentPath, found.id);
          currentParentId = found.id;
        } else {
          return null;
        }
      }
    }
    return currentParentId;
  };

  // Create directories
  for (const dir of plan.directories) {
    await ensureDir(dir.path);
  }

  // Create files
  for (const file of plan.files) {
    try {
      const fileName = file.path.split("/").pop()!;
      const dirPath =
        file.path.substring(0, file.path.length - fileName.length - 1) || "/";
      const parentId = await ensureDir(dirPath);
      if (!parentId) continue;

      // D7: the `findFirst` guard this replaces had an await before the
      // write, so a concurrent provisioning run could slip a file in between.
      // Provisioned content is authored, not player-owned, so re-running must
      // leave the existing file alone rather than fail the whole plan.
      await prisma.fileSystemNode.upsert({
        where: {
          serverId_parentId_name: { serverId, parentId, name: fileName },
        },
        update: {},
        create: {
          serverId,
          parentId,
          name: fileName,
          type: "file",
          content: file.content,
          permissions: { owner: 15, faction: 5, others: 1 },
          size: file.content.length,
          createdBy,
          isHidden: file.isHidden || false,
          isEncrypted: file.isEncrypted || false,
          isProtected: file.isProtected || false,
          aiGeneratedAt,
        },
      });
    } catch (err) {
      logger?.debug({ err, path: file.path }, "Error creating file via Prisma");
    }
  }

  // Directory flags, by PATH (this used to find the directory by its bare
  // name, so a hidden /data/backups flagged the first "backups" anywhere).
  for (const dir of plan.directories) {
    if (!dir.isHidden && !dir.isProtected) continue;
    const id = pathCache.get(dir.path);
    if (!id) continue;
    await prisma.fileSystemNode.update({
      where: { id },
      data: { ...(dir.isHidden ? { isHidden: true } : {}), ...(dir.isProtected ? { isProtected: true } : {}) },
    });
  }
}

/**
 * The seed's entry point: a server's whole Tier 1 — filesystem, plan, and the
 * staticContentAt stamp runtime provisioning reads (so it is not redone).
 * Returns the number of files in the plan.
 */
export async function provisionStaticWorldContent(prisma: PrismaClient, serverId: string): Promise<number> {
  const server = await prisma.gameServer.findUniqueOrThrow({
    where: { id: serverId },
    include: { faction: { select: { name: true, shortName: true } } },
  });
  await ensureSystemFilesystem(prisma, serverId, null);
  const plan = buildStaticPlan(await loadNetworkContext(prisma, server));
  await writeContentPlan(prisma, serverId, "system", plan);
  await prisma.gameServer.update({ where: { id: serverId }, data: { staticContentAt: new Date() } });
  return plan.files.length;
}
