import { Command, CommandResult } from "../../../../shared/types";
import { CommandModule, CommandContext, CommandInfo } from "./interface";
import { getSession, successResult, errorResult } from "./helpers";
import {
  boxTop,
  boxBottom,
  boxRow,
  boxDivider,
  boxCenter,
  render,
} from "./asciiBox";
import { WALLET_LEVEL_NAMES, WALLET_MAX_LEVEL, WALLET_SECURITY_BY_LEVEL, WALLET_UPGRADE_PRICES } from "../../config/gameBalance";
import { walletDefence } from "../../utils/whoisIntel";
import { missionIntegration, users } from "./deps";
import logger from "../../logger";

/**
 * An upgrade level argument: digits only, else NaN. parseInt read "two" as
 * NaN — which no `<`/`>` range check rejects, so the price lookup came back
 * undefined and the purchase threw — and read "2x" as 2.
 */
function levelArg(arg: string | undefined): number {
  return /^\d+$/.test(arg ?? "") ? Number(arg) : NaN;
}

/**
 * DefenseCommandsModule — Player home server defense management.
 *
 * Commands:
 *   defenses      — View current home defense status
 *   protect       — Toggle folder protection on a directory
 *   safevault     — Manage encrypted vault (move files in/out)
 *   honeypot      — Toggle honeypot decoy directory
 *   upgrade       — Purchase defense upgrades
 *   wallet        — The wallet app: balance, its security, how readable it is (MD6)
 */

export class DefenseCommandsModule implements CommandModule {
  public category = "defense";
  public commands: Set<string> = new Set([
    "defenses",
    "protect",
    "safevault",
    "honeypot",
    "upgrade",
    "wallet",
  ]);

  public async execute(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    switch (command.command) {
      case "defenses":
        return await this.handleDefenses(context);
      case "protect":
        return await this.handleProtect(command, context);
      case "safevault":
        return await this.handleSafeVault(command, context);
      case "honeypot":
        return await this.handleHoneypot(command, context);
      case "upgrade":
        return await this.handleUpgrade(command, context);
      case "wallet":
        return await this.handleWallet(context);
      default:
        return errorResult(`Unknown command: ${command.command}`);
    }
  }

  // ── defenses — show current defense status ──
  private async handleDefenses(context: CommandContext): Promise<CommandResult> {
    const progress = await context.playerProgress.get(context.userId);

    if (!progress) {
      return errorResult("No player data found.");
    }

    const W = 54;
    const lines: string[] = [];
    lines.push(boxTop(W));
    lines.push(boxCenter("HOME SERVER DEFENSES", W));
    lines.push(boxDivider(W));

    // Firewall
    const fwLevel = progress.homeFirewall;
    const fwLabel = fwLevel === 0 ? "NONE" : `Level ${fwLevel}`;
    const fwDesc = fwLevel === 0 ? "No firewall — attackers connect freely"
      : fwLevel === 1 ? "Basic — adds port_sequence challenge"
      : fwLevel === 2 ? "Advanced — adds harder port_sequence"
      : "Military — adds port_sequence + cipher challenge";
    lines.push(boxRow(` Firewall: ${fwLabel}`, W));
    lines.push(boxRow(`   ${fwDesc}`, W));
    lines.push(boxDivider(W));

    // Vault
    const vaultLevel = progress.homeVault;
    const vaultLabel = vaultLevel === 0 ? "NONE" : `Level ${vaultLevel}`;
    const vaultDesc = vaultLevel === 0 ? "No vault — files in ~/downloads/ exposed"
      : vaultLevel === 1 ? "Basic — cipher challenge to access"
      : vaultLevel === 2 ? "Encrypted — cipher + memory_trace"
      : "Quantum — all 3 minigame layers to crack";
    lines.push(boxRow(` Safe Vault: ${vaultLabel}`, W));
    lines.push(boxRow(`   ${vaultDesc}`, W));
    lines.push(boxDivider(W));

    // IDS
    const idsLevel = progress.homeIds;
    const idsLabel = idsLevel === 0 ? "NONE" : `Level ${idsLevel}`;
    const idsDesc = idsLevel === 0 ? "No alerts — you won't know you're hacked"
      : idsLevel === 1 ? "Basic — alert when hack completes"
      : idsLevel === 2 ? "Advanced — alert when hack starts"
      : "Elite — alert on hack start + attacker IP revealed";
    lines.push(boxRow(` IDS: ${idsLabel}`, W));
    lines.push(boxRow(`   ${idsDesc}`, W));
    lines.push(boxDivider(W));

    // Honeypot
    const hpEnabled = progress.homeHoneypot;
    lines.push(boxRow(` Honeypot: ${hpEnabled ? "ACTIVE" : "INACTIVE"}`, W));
    lines.push(boxRow(`   ${hpEnabled ? "Decoy ~/downloads/ folder deployed" : "No decoys — attackers find real files"}`, W));
    lines.push(boxDivider(W));

    // Wallet app (MD6)
    const wLevel = progress.homeWallet;
    lines.push(boxRow(` Wallet: Level ${wLevel} (${WALLET_LEVEL_NAMES[wLevel] ?? "?"})`, W));
    lines.push(boxRow(`   Hides your balance from whois — strength ${walletDefence(progress.cryptography, wLevel)}`, W));
    lines.push(boxDivider(W));

    // Protected folders
    const session = getSession(context);
    if (session?.homeServerId) {
      const protectedDirs = await context.fileService.countProtectedDirectories(session.homeServerId);
      lines.push(boxRow(` Protected Folders: ${protectedDirs}`, W));
    }

    lines.push(boxDivider(W));
    lines.push(boxRow(" 'upgrade <defense> <level>' to purchase", W));
    lines.push(boxRow(" 'protect <dir>' to toggle folder protection", W));
    lines.push(boxRow(" 'safevault move <file>' to secure a file", W));
    lines.push(boxBottom(W));

    return successResult(render(lines));
  }

  // ── protect — toggle protection on a directory ──
  private async handleProtect(command: Command, context: CommandContext): Promise<CommandResult> {
    const session = getSession(context);
    if (!session?.homeServerId) {
      return errorResult("No home server.");
    }

    // Must be on home server
    const currentServerId = session.currentServerId || session.homeServerId;
    if (currentServerId !== session.homeServerId) {
      return errorResult("You can only protect directories on your home server.");
    }

    if (command.args.length === 0) {
      // The usage text promised "Protected dirs require memory_trace minigame
      // to access" — nothing implemented it until decision Q9 (2026-10-09):
      // intruders now need a won `breach` to open one.
      return errorResult("Usage: protect <directory>\nToggles protection on a directory. Intruders cannot delete, move or modify anything inside it, and must win a memory trace ('breach') to open it.");
    }

    const dirName = command.args[0]!;
    const path = this.resolvePath(dirName, context);

    // Find the directory
    const dir = await this.findNode(context, session.homeServerId, path, "directory");
    if (!dir) {
      return errorResult(`Directory not found: ${path}`);
    }

    // Toggle protection. A skeleton directory (/bin, /etc) comes protected
    // node-only by provisioning; `protect` on it means the player's protection
    // — contents too — so it switches ON rather than off.
    const newProtected = !(dir.isProtected && dir.protectsContents);
    await context.fileService.setNodeFlags(dir.id, newProtected
      ? { isProtected: true, protectsContents: true }
      : { isProtected: false });

    if (newProtected) {
      return successResult(`Directory '${path}' is now PROTECTED.\nFiles inside cannot be deleted, moved, or modified by attackers.\nIntruders must win a memory trace ('breach') to open it.\nUse 'protect ${dirName}' again to remove protection.`);
    } else {
      return successResult(`Protection removed from '${path}'.`);
    }
  }

  // ── safevault — manage encrypted vault ──
  private async handleSafeVault(command: Command, context: CommandContext): Promise<CommandResult> {
    const session = getSession(context);
    if (!session?.homeServerId) {
      return errorResult("No home server.");
    }

    const progress = await context.playerProgress.get(context.userId);

    if (!progress || progress.homeVault === 0) {
      return errorResult("You don't have a vault installed. Use 'upgrade vault 1' to purchase one.");
    }

    const action = command.args[0];

    if (!action || action === "status") {
      // Show vault contents
      const home = await users().homeDirectory(context.userId);
      const vaultPath = `${home}/.vault`;

      const vaultDir = await this.findNode(context, session.homeServerId, vaultPath, "directory");
      if (!vaultDir) {
        return successResult(`Vault (Level ${progress.homeVault}) — Empty.\nUse 'safevault move <file>' to secure files.`);
      }

      const files = await context.fileService.listChildFiles(vaultDir.id);

      if (files.length === 0) {
        return successResult(`Vault (Level ${progress.homeVault}) — Empty.\nUse 'safevault move <file>' to secure files.`);
      }

      const W = 48;
      const lines: string[] = [];
      lines.push(boxTop(W));
      lines.push(boxCenter(`SAFE VAULT (Level ${progress.homeVault})`, W));
      lines.push(boxDivider(W));
      for (const f of files) {
        lines.push(boxRow(` ${f.name} (${f.size}B)`, W));
      }
      lines.push(boxDivider(W));
      lines.push(boxRow(` ${files.length} file(s) secured`, W));
      lines.push(boxBottom(W));
      return successResult(render(lines));
    }

    if (action === "move") {
      const filename = command.args[1];
      if (!filename) {
        return errorResult("Usage: safevault move <file>\nMoves a file from ~/downloads/ into the vault.");
      }

      const home = await users().homeDirectory(context.userId);
      const downloadsPath = `${home}/downloads`;
      const vaultPath = `${home}/.vault`;

      // Find the file in downloads
      const downloadsDir = await this.findNode(context, session.homeServerId, downloadsPath, "directory");
      if (!downloadsDir) {
        return errorResult("No downloads directory found.");
      }

      const file = await context.fileService.findChild(downloadsDir.id, filename, "file");
      if (!file) {
        return errorResult(`File '${filename}' not found in ~/downloads/.`);
      }

      // Ensure vault directory exists
      let vaultDir = await this.findNode(context, session.homeServerId, vaultPath, "directory");
      if (!vaultDir) {
        await context.fileService.createDirectory(session.homeServerId, context.userId, vaultPath);
        vaultDir = await this.findNode(context, session.homeServerId, vaultPath, "directory");
      }

      if (!vaultDir) {
        return errorResult("Failed to create vault directory.");
      }

      // Move file: update parentId + mark as protected and hidden
      const moved = await context.fileService.moveNodeSystem(file.id, vaultDir.id, { isProtected: true, isHidden: true });
      if (!moved.ok) {
        return errorResult(`The vault already holds a file named '${filename}'. Retrieve or rename it first.`);
      }

      // "protected and hidden", not "encrypted": nothing here sets isEncrypted.
      return successResult(`Moved '${filename}' to vault.\nFile is now protected and hidden. Attackers must crack Level ${progress.homeVault} vault to access it.`);
    }

    if (action === "retrieve") {
      const filename = command.args[1];
      if (!filename) {
        return errorResult("Usage: safevault retrieve <file>\nMoves a file from vault back to ~/downloads/.");
      }

      const home = await users().homeDirectory(context.userId);
      const downloadsPath = `${home}/downloads`;
      const vaultPath = `${home}/.vault`;

      const vaultDir = await this.findNode(context, session.homeServerId, vaultPath, "directory");
      if (!vaultDir) {
        return errorResult("Vault is empty.");
      }

      const file = await context.fileService.findChild(vaultDir.id, filename, "file");
      if (!file) {
        return errorResult(`File '${filename}' not found in vault.`);
      }

      // Ensure downloads dir exists
      let dlDir = await this.findNode(context, session.homeServerId, downloadsPath, "directory");
      if (!dlDir) {
        await context.fileService.createDirectory(session.homeServerId, context.userId, downloadsPath);
        dlDir = await this.findNode(context, session.homeServerId, downloadsPath, "directory");
      }

      if (!dlDir) {
        return errorResult("Failed to access downloads directory.");
      }

      // A dotfile stays hidden, as createFile would have made it.
      const moved = await context.fileService.moveNodeSystem(file.id, dlDir.id, {
        isProtected: false,
        isHidden: file.name.startsWith("."),
      });
      if (!moved.ok) {
        return errorResult(`~/downloads/ already holds a file named '${filename}'. Move or delete it first.`);
      }

      return successResult(`Retrieved '${filename}' from vault → ~/downloads/.\nFile is no longer protected by vault encryption.`);
    }

    return errorResult("Usage: safevault [status|move <file>|retrieve <file>]");
  }

  // ── honeypot — toggle decoy directory ──
  private async handleHoneypot(command: Command, context: CommandContext): Promise<CommandResult> {
    const session = getSession(context);
    if (!session?.homeServerId) {
      return errorResult("No home server.");
    }

    const progress = await context.playerProgress.get(context.userId);

    if (!progress) {
      return errorResult("No player data found.");
    }

    if (!progress.homeHoneypot) {
      return errorResult("Honeypot not installed. Use 'upgrade honeypot' to purchase.");
    }

    const action = command.args[0] || "status";

    if (action === "status") {
      const home = await users().homeDirectory(context.userId);
      const decoyPath = `${home}/downloads`;

      // Check if decoy directory exists with decoy files
      const decoyDir = await this.findNode(context, session.homeServerId, decoyPath, "directory");
      const decoyFiles = decoyDir ? await context.fileService.countDecoys(decoyDir.id) : 0;

      return successResult(`Honeypot Status: ACTIVE\nDecoy files deployed: ${decoyFiles}\nAttackers who delete decoy files waste time and trigger additional alerts.`);
    }

    if (action === "refresh") {
      // Generate fresh decoy files
      await this.generateDecoyFiles(context, session.homeServerId);
      return successResult("Honeypot decoy files refreshed. New fake downloads deployed.");
    }

    return errorResult("Usage: honeypot [status|refresh]");
  }

  // ── wallet — the wallet app (MD6) ──
  //
  // Maintainer, 2026-12-22: the wallet is "an in game app with some minimal
  // security that the player could improve". Strength = cryptography + the
  // app's level bonus; `whois` readers need social eng (plus evidence they hold
  // on you) to match it, or within 25 of it to try a crack.
  private async handleWallet(context: CommandContext): Promise<CommandResult> {
    const progress = await context.playerProgress.get(context.userId);
    if (!progress) return errorResult("No player data found.");
    const level = progress.homeWallet;
    const strength = walletDefence(progress.cryptography, level);
    const W = 54;
    const lines: string[] = [];
    lines.push(boxTop(W));
    lines.push(boxCenter("WALLET", W));
    lines.push(boxDivider(W));
    lines.push(boxRow(` Balance:     ${progress.credits} credits`, W));
    lines.push(boxRow(` App:         Level ${level} — ${WALLET_LEVEL_NAMES[level] ?? "?"}`, W));
    lines.push(boxRow(` Strength:    ${strength}  (cryptography ${progress.cryptography} + app ${WALLET_SECURITY_BY_LEVEL[level] ?? 0})`, W));
    lines.push(boxDivider(W));
    lines.push(boxRow(` A 'whois' on you shows your balance only to a`, W));
    lines.push(boxRow(` reader whose social eng reaches ${strength}. Within 25`, W));
    lines.push(boxRow(` below it they can try to crack the app.`, W));
    lines.push(boxRow(` Evidence of your hacking against them helps them.`, W));
    lines.push(boxDivider(W));
    if (level < WALLET_MAX_LEVEL) {
      const next = level + 1;
      lines.push(boxRow(` Next: 'upgrade wallet ${next}' — ${WALLET_LEVEL_NAMES[next]},`, W));
      lines.push(boxRow(`   ${WALLET_UPGRADE_PRICES[next]}c, strength ${walletDefence(progress.cryptography, next)}`, W));
    } else {
      lines.push(boxRow(" Fully upgraded. Training cryptography still helps.", W));
    }
    lines.push(boxBottom(W));
    return successResult(render(lines));
  }

  // ── upgrade — purchase defense upgrades ──
  private async handleUpgrade(command: Command, context: CommandContext): Promise<CommandResult> {
    const defense = command.args[0]?.toLowerCase();
    const levelStr = command.args[1];

    if (!defense) {
      const W = context.terminalWidth;
      const lines: string[] = [];
      lines.push(boxTop(W));
      lines.push(boxCenter("DEFENSE UPGRADES", W));
      lines.push(boxDivider(W));
      lines.push(boxRow(" upgrade firewall <1|2|3>", W));
      lines.push(boxRow("   L1: 2000c  L2: 5000c  L3: 12000c", W));
      lines.push(boxRow("   Adds port_sequence challenges for attackers", W));
      lines.push(boxDivider(W));
      lines.push(boxRow(" upgrade vault <1|2|3>", W));
      lines.push(boxRow("   L1: 3000c  L2: 8000c  L3: 20000c", W));
      lines.push(boxRow("   Encrypted directory with multi-layer lock", W));
      lines.push(boxDivider(W));
      lines.push(boxRow(" upgrade ids <1|2|3>", W));
      lines.push(boxRow("   L1: 1500c  L2: 4000c  L3: 10000c", W));
      lines.push(boxRow("   Intrusion alerts when home is hacked", W));
      lines.push(boxDivider(W));
      lines.push(boxRow(" upgrade honeypot", W));
      lines.push(boxRow("   5000c — decoy files to waste attackers", W));
      lines.push(boxDivider(W));
      lines.push(boxRow(" upgrade wallet <2|3|4>", W));
      lines.push(boxRow(`   L2: ${WALLET_UPGRADE_PRICES[2]}c  L3: ${WALLET_UPGRADE_PRICES[3]}c  L4: ${WALLET_UPGRADE_PRICES[4]}c`, W));
      lines.push(boxRow("   Hides your balance from whois", W));
      lines.push(boxBottom(W));
      return successResult(render(lines));
    }

    const progress = await context.playerProgress.get(context.userId);
    if (!progress) {
      return errorResult("No player data found.");
    }

    // Price tables
    const FIREWALL_PRICES: Record<number, number> = { 1: 2000, 2: 5000, 3: 12000 };
    const VAULT_PRICES: Record<number, number> = { 1: 3000, 2: 8000, 3: 20000 };
    const IDS_PRICES: Record<number, number> = { 1: 1500, 2: 4000, 3: 10000 };
    const HONEYPOT_PRICE = 5000;

    if (defense === "firewall") {
      const level = levelArg(levelStr);
      if (!Number.isInteger(level) || level < 1 || level > 3) {
        return errorResult("Usage: upgrade firewall <1|2|3>");
      }
      if (progress.homeFirewall >= level) {
        return errorResult(`Already at firewall level ${progress.homeFirewall}.`);
      }
      const price = FIREWALL_PRICES[level]!;
      const bought = await this.purchaseDefense(context, "firewall", level, price);
      if (!bought.ok) return errorResult(bought.message);
      // NOTE: We don't update GameServer.firewallLevel here — the defense layers are added
      // dynamically in hackService.initiateHackSession() based on homeFirewall level.
      // Changing the server's base firewallLevel would double-apply the defense.
      missionIntegration().onDefenseEvent(context.userId, "firewall", level).catch((err) => logger.warn({ err }, "defenseCommands.handleUpgrade: onDefenseEvent failed"));
      return successResult(`Firewall upgraded to Level ${level}! (-${price}c)\nAttackers now face additional port_sequence challenges.`);
    }

    if (defense === "vault") {
      const level = levelArg(levelStr);
      if (!Number.isInteger(level) || level < 1 || level > 3) {
        return errorResult("Usage: upgrade vault <1|2|3>");
      }
      if (progress.homeVault >= level) {
        return errorResult(`Already at vault level ${progress.homeVault}.`);
      }
      const price = VAULT_PRICES[level]!;
      const bought = await this.purchaseDefense(context, "vault", level, price);
      if (!bought.ok) return errorResult(bought.message);
      // Create vault directory on home server
      const session = getSession(context);
      if (session?.homeServerId) {
        const home = await users().homeDirectory(context.userId);
        const vaultPath = `${home}/.vault`;
        await context.fileService.createDirectory(session.homeServerId, context.userId, vaultPath).catch((err) => logger.warn({ err }, "defenseCommands.handleUpgrade: createDirectory failed"));
        // Mark vault dir as hidden + protected
        const vaultDir = await this.findNode(context, session.homeServerId, vaultPath, "directory");
        if (vaultDir) {
          await context.fileService.setNodeFlags(vaultDir.id, { isHidden: true, isProtected: true });
        }
      }
      const layerDesc = level === 1 ? "cipher" : level === 2 ? "cipher + memory_trace" : "cipher + port_sequence + memory_trace";
      missionIntegration().onDefenseEvent(context.userId, "vault", level).catch((err) => logger.warn({ err }, "defenseCommands.handleUpgrade: onDefenseEvent failed"));
      return successResult(`Vault upgraded to Level ${level}! (-${price}c)\nVault directory created at ~/.vault/\nAttackers must solve: ${layerDesc}`);
    }

    if (defense === "ids") {
      const level = levelArg(levelStr);
      if (!Number.isInteger(level) || level < 1 || level > 3) {
        return errorResult("Usage: upgrade ids <1|2|3>");
      }
      if (progress.homeIds >= level) {
        return errorResult(`Already at IDS level ${progress.homeIds}.`);
      }
      const price = IDS_PRICES[level]!;
      const bought = await this.purchaseDefense(context, "ids", level, price);
      if (!bought.ok) return errorResult(bought.message);
      const desc = level === 1 ? "Alert when hack completes" : level === 2 ? "Alert when hack starts" : "Alert on start + attacker IP";
      missionIntegration().onDefenseEvent(context.userId, "ids", level).catch((err) => logger.warn({ err }, "defenseCommands.handleUpgrade: onDefenseEvent failed"));
      return successResult(`IDS upgraded to Level ${level}! (-${price}c)\n${desc}`);
    }

    if (defense === "honeypot") {
      if (progress.homeHoneypot) {
        return errorResult("Honeypot already installed.");
      }
      // Boolean rather than a level, so the guard is `homeHoneypot: false`.
      const bought = await this.purchaseDefense(context, "honeypot", 1, HONEYPOT_PRICE);
      if (!bought.ok) return errorResult(bought.message);
      // Generate initial decoy files
      const session = getSession(context);
      if (session?.homeServerId) {
        await this.generateDecoyFiles(context, session.homeServerId);
      }
      missionIntegration().onDefenseEvent(context.userId, "honeypot", 1).catch((err) => logger.warn({ err }, "defenseCommands.handleUpgrade: onDefenseEvent failed"));
      return successResult(`Honeypot installed! (-${HONEYPOT_PRICE}c)\nDecoy files deployed in ~/downloads/.\nAttackers who target decoys waste time and trigger alerts.`);
    }

    if (defense === "wallet") {
      const level = levelArg(levelStr);
      if (!Number.isInteger(level) || level < 2 || level > WALLET_MAX_LEVEL) {
        return errorResult(`Usage: upgrade wallet <2|3|4> — level 1 is the stock app you already have.`);
      }
      if (progress.homeWallet >= level) {
        return errorResult(`Already at wallet level ${progress.homeWallet}.`);
      }
      const price = WALLET_UPGRADE_PRICES[level]!;
      const bought = await this.purchaseDefense(context, "wallet", level, price);
      if (!bought.ok) return errorResult(bought.message);
      missionIntegration().onDefenseEvent(context.userId, "wallet", level).catch((err) => logger.warn({ err }, "defenseCommands.handleUpgrade: onDefenseEvent failed"));
      return successResult(
        `Wallet upgraded to Level ${level} (${WALLET_LEVEL_NAMES[level]})! (-${price}c)\n` +
        `Encryption strength now ${walletDefence(progress.cryptography, level)}. Run 'wallet' to see it.`,
      );
    }

    return errorResult(`Unknown defense: ${defense}. Options: firewall, vault, ids, honeypot, wallet`);
  }

  /**
   * D4 — buy one home-defense upgrade atomically.
   *
   * All four upgrades previously did the same unsafe thing: read `progress`
   * once at the top of `handleUpgrade`, compare `credits` and the current level
   * in JS, then `update` with `{ credits: { decrement: price }, <field>: level }`.
   * Neither check took a lock and there was no transaction at all, so two
   * concurrent `upgrade` commands could both pass the affordability check and
   * charge the player twice — or both "upgrade" to the same level and charge
   * twice for one upgrade.
   *
   * Both checks now live in WHERE clauses inside one transaction, in
   * `playerProgressRepository.purchaseHomeDefense` (A4: it was opened here,
   * writing player_progress through `tx` past the repository that owns it).
   */
  private async purchaseDefense(
    context: CommandContext,
    defense: "firewall" | "vault" | "ids" | "honeypot" | "wallet",
    level: number,
    price: number,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const r = await context.playerProgress.purchaseHomeDefense(context.userId, defense, level, price);
    if (r.ok) return { ok: true };
    return r.reason === "INSUFFICIENT"
      ? { ok: false, message: `Not enough credits. Need ${price}c, have ${r.balance}c.` }
      : { ok: false, message: "That upgrade was already purchased." };
  }

  // ── Helper: generate decoy files ──
  private async generateDecoyFiles(context: CommandContext, homeServerId: string): Promise<void> {
    const home = await users().homeDirectory(context.userId);
    const downloadsPath = `${home}/downloads`;

    // Ensure downloads dir exists
    await context.fileService.createDirectory(homeServerId, context.userId, downloadsPath).catch((err) => logger.warn({ err }, "defenseCommands.generateDecoyFiles: createDirectory failed"));

    const dlDir = await this.findNode(context, homeServerId, downloadsPath, "directory");
    if (!dlDir) return;

    // Generate 3-5 fake downloaded files with realistic names
    const decoyNames = [
      "credentials_backup.txt",
      "server_access_keys.enc",
      "financial_report_Q4.pdf",
      "admin_passwords.db",
      "classified_intel.dat",
      "network_map_internal.svg",
      "employee_database.csv",
    ];
    const shuffled = decoyNames.sort(() => Math.random() - 0.5);
    const count = 3 + Math.floor(Math.random() * 3);

    // D7: a decoy whose name a REAL download already holds is skipped, not
    // thrown — the P2002 used to escape after `purchaseDefense` had committed
    // the charge, so the player paid 5000c and was told the install failed.
    // That rule now lives in fileService.redeployDecoys.
    await context.fileService.redeployDecoys(
      homeServerId,
      dlDir.id,
      context.userId,
      shuffled.slice(0, count).map((name) => ({
        name,
        content: `[DECOY FILE — This file contains no real data]\n[Generated by honeypot defense system]\n${"0".repeat(50 + Math.floor(Math.random() * 200))}`,
        metadata: {
          isDecoy: true,
          sourceServerId: "decoy",
          sourcePath: "/fake/path",
          downloadedAt: new Date(Date.now() - Math.floor(Math.random() * 86400000)).toISOString(),
          isDownloaded: true,
        },
      })),
    );
  }

  // ── Helper: resolve path ──
  private resolvePath(input: string, context: CommandContext): string {
    if (input.startsWith("/")) return input;
    const session = getSession(context);
    const cwd = session?.currentDirectory || "/";
    return cwd === "/" ? `/${input}` : `${cwd}/${input}`;
  }

  // ── Helper: find filesystem node by path ──
  private async findNode(
    context: CommandContext,
    serverId: string,
    path: string,
    type: "file" | "directory",
  ): Promise<{ id: string; name: string; isProtected: boolean; protectsContents: boolean; isHidden: boolean } | null> {
    // The root is never a target here (findNode always returned null for it).
    if (path.split("/").filter(Boolean).length === 0) return null;
    // A4: was a hand-written root-to-leaf walk — fileService.resolvePath.
    // Callers are on their own home, where no lock applies; checked anyway so
    // every command lookup follows one rule (lockOnPath).
    if (await context.fileService.lockOnPath(context.userId, serverId, path)) return null;
    const r = await context.fileService.resolvePath(serverId, path);
    if (!r.exists || !r.node || r.node.type !== type) return null;
    return { id: r.node.id, name: r.node.name, isProtected: r.node.isProtected, protectsContents: r.node.protectsContents, isHidden: r.node.isHidden };
  }

  public getCommandInfo(): CommandInfo[] {
    return [
      { command: "defenses", category: "defense", description: "View home server defense status", usage: "defenses", examples: ["defenses"] },
      { command: "protect", category: "defense", description: "Toggle protection on a directory", usage: "protect <directory>", examples: ["protect downloads", "protect .vault"] },
      { command: "safevault", category: "defense", description: "Manage encrypted vault", usage: "safevault [status|move <file>|retrieve <file>]", examples: ["safevault status", "safevault move secret.txt", "safevault retrieve secret.txt"] },
      { command: "honeypot", category: "defense", description: "Manage honeypot decoy system", usage: "honeypot [status|refresh]", examples: ["honeypot status", "honeypot refresh"] },
      { command: "upgrade", category: "defense", description: "Purchase defense upgrades", usage: "upgrade <firewall|vault|ids|honeypot|wallet> [level]", examples: ["upgrade firewall 1", "upgrade vault 2", "upgrade ids 3", "upgrade honeypot", "upgrade wallet 2"] },
      { command: "wallet", category: "defense", description: "Your wallet app: balance, security, and who can read it", usage: "wallet", examples: ["wallet"] },
    ];
  }
}
