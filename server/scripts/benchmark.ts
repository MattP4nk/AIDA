
import { config } from "../src/config/environment";
import { PrismaClient } from "@prisma/client";
// The server has no socket.io-client dependency; scripts borrow the client's.
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { deleteRegisteredUsers } from "./lib/fixture-users";
import { runSocketCommand } from "./lib/socket-command";

const BASE_URL = `http://localhost:${config.PORT}/api`;
const TEST_USER = {
  username: "benchmark_user_" + Math.floor(Math.random() * 10000),
  password: "Password123!",
  email: `bench_${Math.floor(Math.random() * 10000)}@example.com`
};

/**
 * Commands run over the socket (`command:execute`, answered by its ack) — the
 * REST route this tool used was deleted 2026-12-22, and every POST to it had
 * been refused for a missing CSRF token long before that.
 */
async function openSocket(token: string) {
  const s = ioClient(`http://localhost:${config.PORT}`, { auth: { token }, transports: ["websocket"] });
  await new Promise<void>((res, rej) => {
    s.once("connect_error", rej);
    s.once("connect", () => s.emit("authenticated", (a: any) => (a?.success ? res() : rej(new Error(JSON.stringify(a))))));
  });
  return s;
}

async function benchmark() {
  console.log("🚀 Starting Performance Benchmark...");
  console.log(`Target: ${BASE_URL}`);

  // 1. Register/Login
  let token = "";
  try {
    console.log(`\n👤 Creating test user: ${TEST_USER.username}...`);
    const registerRes = await fetch(`${BASE_URL}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(TEST_USER)
    });
    
    const registerData = (await registerRes.json()) as { token: string };
    
    if (!registerRes.ok) {
        // If user exists, try login
        console.log("User might exist, trying login...");
        const loginRes = await fetch(`${BASE_URL}/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username: TEST_USER.username, password: TEST_USER.password })
        });
        const loginData = (await loginRes.json()) as { token: string };
        if (!loginRes.ok) throw new Error(`Login failed: ${JSON.stringify(loginData)}`);
        token = loginData.token;
    } else {
        token = registerData.token;
    }
    console.log("✅ Authenticated");
  } catch (error) {
    console.error("❌ Auth failed:", error);
    process.exit(1);
  }

  // 2. Define commands to test
  const commands = [
    { name: "help", cmd: "help" },
    { name: "ls", cmd: "ls" },
    { name: "status", cmd: "status" }, // Assuming status exists or similar
    { name: "scan", cmd: "scan" },
    { name: "invalid", cmd: "invalid_command" }
  ];

  const socket = await openSocket(token);
  const results: Record<string, number[]> = {};
  let refused = 0;
  const ITERATIONS = 10;

  console.log(`\n⚡ Running ${ITERATIONS} iterations per command...`);

  for (const { name, cmd } of commands) {
    results[name] = [];
    process.stdout.write(`Testing '${name}' `);
    
    for (let i = 0; i < ITERATIONS; i++) {
      const start = performance.now();
      
      try {
        const reply = await runSocketCommand(socket, cmd, { timeoutMs: 30_000 });
        const end = performance.now();
        // A refusal is not a timing of the command: the first version of this
        // port went over the limits after 20 commands and reported ~1ms for
        // `scan` — it was timing "Rate limit exceeded".
        if (/rate limit/i.test(reply.output.join("\n")) || reply.timedOut) {
          refused++;
          process.stdout.write("r");
        } else {
          results[name]!.push(end - start);
          process.stdout.write(".");
        }
        // Pace under both limits (10/s processor, 20/10s socket), untimed.
        await new Promise((r) => setTimeout(r, 600));
      } catch (e) {
        process.stdout.write("x");
        console.error(e);
      }
    }
    console.log(" Done");
  }

  // 3. Report
  if (refused) console.log(`\n⚠️  ${refused} command(s) were refused or unanswered and are NOT in the timings.`);
  console.log("\n📊 Benchmark Results (Latency in ms):");
  console.log("--------------------------------------------------");
  console.log("| Command |   Avg |   Min |   Max |   P95 |");
  console.log("--------------------------------------------------");

  for (const [name, times] of Object.entries(results)) {
    if (times.length === 0) continue;
    
    const sorted = times.sort((a, b) => a - b);
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    const min = sorted[0] ?? NaN;
    const max = sorted[sorted.length - 1] ?? NaN;
    const p95 = sorted[Math.floor(times.length * 0.95)] ?? NaN;

    console.log(
      `| ${name.padEnd(7)} | ${avg.toFixed(1).padStart(5)} | ${min.toFixed(1).padStart(5)} | ${max.toFixed(1).padStart(5)} | ${p95.toFixed(1).padStart(5)} |`
    );
  }
  console.log("--------------------------------------------------");
  socket.close();
}

// The account it registered is deleted (fixture-users records the registration).
const prisma = new PrismaClient();
benchmark()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(async () => { await deleteRegisteredUsers(prisma); await prisma.$disconnect(); });
