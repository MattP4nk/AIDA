import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
async function main() {
  const ids = new Set((await prisma.user.findMany({ select: { id: true } })).map((u) => u.id));
  const gen = await prisma.gameServer.findMany({ where: { generatedForUserId: { not: null } }, select: { id: true, generatedForUserId: true, createdAt: true } });
  const orphans = gen.filter((s) => !ids.has(s.generatedForUserId!));
  console.log("users", ids.size, "generated servers", gen.length, "orphaned", orphans.length, orphans.slice(0, 3).map((o) => o.createdAt.toISOString()));
  const files = await prisma.fileSystemNode.count({ where: { generatedForUserId: { not: null, notIn: [...ids] } } });
  const missions = await prisma.mission.count({ where: { createdBy: { not: null, notIn: [...ids] } } });
  console.log("orphaned generated files", files, "missions by missing users", missions);
  await prisma.$disconnect();
}
main();
