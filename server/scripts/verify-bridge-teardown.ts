/**
 * Shutdown unsubscribes only what it subscribed.
 *
 * REVIEW #2 (angles C and G): `gameStateManager.stop()` tore its delta bridge
 * down with `removeAllListeners(<event>)` on three DI singletons it does not
 * own — the progress repository, the mission repository and shopService. That
 * removes EVERY listener for those event names, not the ones the bridge added.
 *
 * Nothing else subscribes to them today, so it is latent. The failure mode is
 * what makes it worth fixing now: the next subscriber — an achievements
 * tracker, a leaderboard cache, an analytics sink — works in dev and is
 * silently unsubscribed the first time `gracefulShutdown` reaches the
 * GAME_STATE_MANAGER row. It fails with no error, only during shutdown, and
 * reads as "the event isn't emitted".
 *
 * WRITTEN BEFORE THE FIX and confirmed red.
 *
 * Run: npx tsx scripts/verify-bridge-teardown.ts
 */
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { stripComments } from "./lib/strip-comments";
import { freeIp } from "./lib/free-ip";

const prisma = new PrismaClient();

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) { pass++; console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${name}${detail ? ` — ${detail}` : ""}`); }
}

async function main() {
  console.log("\n=== Delta-bridge teardown ===");

  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);

  const gsm = getService<any>(TOKENS.GAME_STATE_MANAGER);
  const progressRepo = getService<any>(TOKENS.PLAYER_PROGRESS_REPOSITORY);
  const missionRepo = getService<any>(TOKENS.PLAYER_MISSION_REPOSITORY);
  const shop = getService<any>(TOKENS.SHOP_SERVICE);

  // A stand-in for the next service that subscribes to these buses.
  let foreignFired = 0;
  const foreign = () => { foreignFired++; };

  /** The handlers the bridge registered — captured in BT-1, read in BT-2. */
  let bridgeHandlers = new Set<unknown>();
  console.log("\nBT-1 — a foreign subscriber survives shutdown");
  {
    const bridgeProgress = progressRepo.listenerCount("progress:changed");
    const bridgeMissions = missionRepo.listenerCount("missions:changed");
    const bridgeShop = shop.listenerCount("purchase:complete");
    check(
      "PRECONDITION: the bridge is subscribed to all three buses",
      bridgeProgress > 0 && bridgeMissions > 0 && bridgeShop > 0,
      `progress=${bridgeProgress} missions=${bridgeMissions} shop=${bridgeShop}`,
    );

    progressRepo.on("progress:changed", foreign);
    missionRepo.on("missions:changed", foreign);
    shop.on("purchase:complete", foreign);

    // Exact sets, not counts: the bridge is not the only subscriber on these
    // buses (MD8, 2026-12-23: MissionIntegrationService listens on
    // progress:changed for skill objectives). What stop() must do is remove
    // exactly the handlers the bridge registered and leave every other one.
    bridgeHandlers = new Set<unknown>((gsm.bridgeSubscriptions as Array<{ handler: unknown }>).map((b) => b.handler));
    const buses: Array<[string, any, string]> = [
      ["progress", progressRepo, "progress:changed"],
      ["mission", missionRepo, "missions:changed"],
      ["shop", shop, "purchase:complete"],
    ];
    const others = new Map(buses.map(([name, bus, ev]) =>
      [name, (bus.listeners(ev) as unknown[]).filter((h) => !bridgeHandlers.has(h))]));

    gsm.stop();
    const sameSet = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((h) => b.includes(h));

    for (const [name, bus, ev] of buses) {
      const left = bus.listeners(ev) as unknown[];
      check(
        `every non-bridge ${name} listener is still registered (the probe included)`,
        sameSet(left, others.get(name)!) && left.includes(foreign),
        `${left.length} left, ${others.get(name)!.length} expected — ` +
        "removeAllListeners takes every subscriber, not just the bridge's",
      );
    }

    // Registered is not the same as working.
    foreignFired = 0;
    progressRepo.emit("progress:changed", { userId: "probe" });
    missionRepo.emit("missions:changed", { userId: "probe" });
    shop.emit("purchase:complete", { userId: "probe" });
    check(
      "and all three still FIRE",
      foreignFired === 3,
      `${foreignFired}/3 — listenerCount alone would not catch a detached handler`,
    );
  }

  console.log("\nBT-2 — but the bridge's own subscriptions ARE gone");
  {
    const still = (bus: any, ev: string) => (bus.listeners(ev) as unknown[]).filter((h) => bridgeHandlers.has(h)).length;
    check("PRECONDITION: the bridge's handlers were captured", bridgeHandlers.size >= 3, `${bridgeHandlers.size}`);
    check("the bridge no longer listens for progress changes", still(progressRepo, "progress:changed") === 0);
    check("nor for mission changes", still(missionRepo, "missions:changed") === 0);
    check("nor for shop events", still(shop, "purchase:complete") === 0);
  }

  console.log("\nBT-3 — the teardown is scoped, not blanket");
  {
    const { readFileSync } = await import("node:fs");
    const src = stripComments(readFileSync(
      new URL("../src/services/gameStateManager.ts", import.meta.url).pathname,
      "utf8",
    ));
    check(
      "stop() does not call removeAllListeners",
      !/removeAllListeners/.test(src),
      "it removes every subscriber for an event name from a singleton it does not own",
    );
    check(
      "it calls off() with the handler it registered",
      /\.off\(/.test(src),
      "holding the reference is what makes the teardown scoped",
    );
  }

  console.log("\nBT-4 — ending a session releases session drains only");
  {
    // `destroySession` releases the passive resource drains a player holds.
    // The first version called a `releaseAllFor` that did
    // `passiveConsumers.delete(userId)` — which also wiped BACKDOOR drains.
    // Nothing re-registers those at login (only `installBackdoor` does), so a
    // single logout silently refunded the cost of every backdoor the player
    // owned, permanently. A tab close must not be a free upgrade.
    const memory = getService<any>(TOKENS.MEMORY_SERVICE);
    const probe = `__drain_probe_${process.pid}`;

    memory.registerTerminal(probe, "t1", "Terminal 1");
    memory.registerConnection(probe, "srv1", "Target");
    memory.registerBackdoor(probe, "srv2", "Owned Box");

    const types = () =>
      memory.getPassiveConsumers(probe).map((c: any) => c.type).sort();
    check(
      "PRECONDITION: all three drains are registered",
      types().join(",") === "backdoor,connection,terminal",
      types().join(",") || "(none)",
    );

    memory.releaseSessionConsumersFor(probe);

    check(
      "the connection drain is released",
      !types().includes("connection"),
      types().join(",") || "(none)",
    );
    check(
      "the terminal drain is released",
      !types().includes("terminal"),
      types().join(",") || "(none)",
    );
    check(
      "but the BACKDOOR drain survives",
      types().includes("backdoor"),
      `${types().join(",") || "(none)"} — nothing re-registers it at login, so dropping ` +
      "it here refunds its cost forever",
    );

    memory.unregisterBackdoor(probe, "srv2");
    check(
      "and its own release path still works",
      memory.getPassiveConsumers(probe).length === 0,
      `${memory.getPassiveConsumers(probe).length} left — otherwise the drain is unreleasable`,
    );
  }

  console.log("\nBT-5 — EVERY path that deactivates a backdoor releases its drain");
  {
    // The sibling-path trap, and the reason BT-4 alone is not enough.
    //
    // Narrowing session teardown to session-scoped consumers was correct, and
    // it removed the thing that had been reclaiming backdoor drains by
    // accident. The explicit release only existed on the path a PLAYER
    // triggers (`removeBackdoor`); both EXPIRY paths deactivated the row and
    // released nothing — and `cleanupExpired` did not even select
    // `installerId`, so it could not have. A player who let backdoors expire
    // paid their CPU/RAM/BW until the process restarted, with no process in
    // `ps` to kill.
    //
    // COUNTED, not matched: a single `.test()` would have passed on the one
    // path that was already correct, which is exactly how this was missed.
    const { readFileSync } = await import("node:fs");
    const src = stripComments(readFileSync(
      new URL("../src/services/backdoorService.ts", import.meta.url).pathname,
      "utf8",
    ));

    // MATCH ANY WRITE TO `isActive`, not the literal `isActive: false`.
    //
    // The first version of this check counted `/isActive: false/` and reported
    // a clean 4-for-4 while MISSING a fifth site that deactivates with
    // `isActive: !discovered` — the discovery-on-use path. Counting instead of
    // matching was the lesson from the previous round, and it was still the
    // wrong pattern: a counting check is only as good as what it counts, and
    // "every spelling of this write" is the property, not "this spelling".
    const deactivations = (src.match(/isActive: (?!true\b)/g) ?? []).length;
    const releases = (src.match(/releaseBackdoorDrain\(/g) ?? []).length;
    check(
      "PRECONDITION: the file has deactivation sites to check",
      deactivations > 0,
      `${deactivations} — a zero here would make the comparison vacuous`,
    );
    check(
      "PRECONDITION: the pattern sees the NEGATED spelling too",
      /isActive: !discovered/.test(src),
      "the literal-only pattern scored this file 4-for-4 while a fifth site leaked",
    );
    check(
      "every deactivation site has a matching drain release",
      // -1: the helper's own definition is one of the `releaseBackdoorDrain(`
      // matches and is not a call site.
      releases - 1 >= deactivations,
      `${releases - 1} release calls for ${deactivations} deactivations — the expiry ` +
      "and discovery paths used to deactivate and release nothing",
    );
    check(
      "and cleanupExpired selects installerId, so it CAN release",
      /select: \{ id: true, serverId: true, installerId: true \}/.test(src),
      "without it that path cannot identify whose resources to free, which is how " +
      "the gap stayed invisible",
    );
  }

  console.log("\nBT-6 — a server deleted out from under a backdoor releases its drain");
  {
    // BEHAVIOURAL. `Backdoor.server` is `onDelete: Cascade`, so deleting a
    // GameServer takes its backdoor rows with it — and once they are gone
    // nothing can say whose resources they were costing. `removeBackdoor`
    // answers "No backdoor installed on this server" because the row really
    // is absent, while the consumer keeps charging until the process restarts.
    //
    // The path that bites players is a darknet dungeon reaching its TTL and
    // regenerating the whole network under them.
    const memory = getService<any>(TOKENS.MEMORY_SERVICE);
    const backdoors = getService<any>(TOKENS.BACKDOOR_SERVICE);
    const tag = `__bdoor_del_${process.pid}`;
    let userId: string | null = null;
    let serverId: string | null = null;

    try {
      const user = await prisma.user.create({
        data: {
          username: tag,
          email: `${tag}@probe.local`,
          password: "p",
          homeIp: await freeIp(prisma),
        },
      });
      userId = user.id;
      const srv = await prisma.gameServer.create({
        data: {
          name: `${tag}_target`,
          ipAddress: await freeIp(prisma),
          type: "corporate",
        },
      });
      serverId = srv.id;
      await prisma.backdoor.create({
        data: { installerId: user.id, serverId: srv.id, accessLevel: 3 },
      });
      memory.registerBackdoor(user.id, srv.id, srv.name);

      check(
        "PRECONDITION: the drain is registered and the row exists",
        memory.getPassiveConsumers(user.id).some((c: any) => c.type === "backdoor") &&
          (await prisma.backdoor.count({ where: { serverId: srv.id } })) === 1,
        `${memory.getPassiveConsumers(user.id).length} consumers`,
      );

      await backdoors.releaseDrainsForServers([srv.id]);

      check(
        "releaseDrainsForServers frees it BEFORE the cascade removes the row",
        !memory.getPassiveConsumers(user.id).some((c: any) => c.type === "backdoor"),
        `${JSON.stringify(memory.getPassiveConsumers(user.id).map((c: any) => c.type))} — ` +
        "after the delete there is no row left to identify the owner from",
      );

      // The ordering is the whole point: prove it cannot work afterwards.
      memory.registerBackdoor(user.id, srv.id, srv.name);
      await prisma.gameServer.delete({ where: { id: srv.id } });
      serverId = null;
      check(
        "PRECONDITION: the cascade really removed the backdoor row",
        (await prisma.backdoor.count({ where: { serverId: srv.id } })) === 0,
        "if the row survived, the ordering argument would not hold",
      );
      await backdoors.releaseDrainsForServers([srv.id]);
      check(
        "NEGATIVE CONTROL: calling it AFTER the delete cannot free anything",
        memory.getPassiveConsumers(user.id).some((c: any) => c.type === "backdoor"),
        "which is why every caller must release before deleting, not after",
      );
      memory.unregisterBackdoor(user.id, srv.id);
    } finally {
      if (serverId) {
        await prisma.gameServer.delete({ where: { id: serverId } }).catch((e) => {
          console.error("CLEANUP FAILED (server):", e.message);
        });
      }
      if (userId) {
        await deleteFixtureUsers(prisma, [userId]).catch((e) => {
          console.error("CLEANUP FAILED (user):", e.message);
        });
      }
    }

    // And every deletion path must actually call it.
    const { readFileSync } = await import("node:fs");
    const read = (rel: string) =>
      stripComments(readFileSync(new URL(rel, import.meta.url).pathname, "utf8"));
    // ASSERT THE PROPERTY, NOT THE SPELLING.
    //
    // This used to require `releaseDrainsForServers(` in all three files. The
    // admin route now DELEGATES to `serverService.deleteServer`, which does the
    // release — correct, and it would have failed the old check. So the rule
    // is: any file that deletes a GameServer must either release drains itself
    // or hand the delete to something that does.
    const deleters = [
      ["serverService", "../src/services/serverService.ts"],
      ["darknetDungeonService", "../src/services/darknetDungeonService.ts"],
      ["adminApi/servers", "../src/routes/adminApi/servers.ts"],
    ] as const;
    for (const [name, rel] of deleters) {
      const src = read(rel);
      const deletesDirectly = /gameServer\.delete(Many)?\(/.test(src);
      const releasesItself = /releaseDrainsForServers\(/.test(src);
      const delegates = /serverService\.deleteServer\(/.test(src);
      check(
        `${name} cannot delete a server without releasing its drains`,
        !deletesDirectly || releasesItself || delegates,
        `deletes=${deletesDirectly} releases=${releasesItself} delegates=${delegates} — ` +
        "Backdoor cascades off GameServer, so after the delete nothing can say " +
        "whose resources the backdoors cost",
      );
    }
    check(
      "POSITIVE CONTROL: at least one path still deletes servers directly",
      [...deleters].some(([, rel]) => /gameServer\.delete(Many)?\(/.test(read(rel))),
      "if nothing deletes, the three checks above pass vacuously",
    );
  }

  progressRepo.off("progress:changed", foreign);
  missionRepo.off("missions:changed", foreign);
  shop.off("purchase:complete", foreign);

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => {
  console.error("HARNESS ERROR:", e);
  process.exit(1);
});
