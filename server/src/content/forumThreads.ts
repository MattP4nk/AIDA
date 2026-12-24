/**
 * SEED1b (2026-12-23) — forum thread starters, by kind of forum.
 *
 * A forum is stocked from its kind's pool first (ForumContentService.
 * stockForum, at boot): threads it does not already carry, until it holds
 * FORUM_MIN_THREADS. The AI writes more only once the pool is spent. Before
 * this the starters were inline fallbacks behind an AI call that nothing ever
 * made (populateForumContent had no caller), so the tech board held one post
 * and the honeypot none.
 *
 * Addresses named here exist in the seeded world.
 */

export interface PoolReply {
  authorHandle: string;
  authorPersonality: string;
  content: string;
}

export interface PoolThread {
  /** Stable id; a thread is "used" in a forum when its title is there. */
  id: string;
  authorHandle: string;
  authorPersonality: string;
  title: string;
  content: string;
  storyRelevant?: boolean;
  /** Stocked as the forum's sticky (SEED2: the hub's house rules). */
  pinned?: boolean;
  replies?: PoolReply[];
}

export type ForumPoolKey = "hub" | "recruiting" | "tech" | "market" | "honeypot" | "garrison" | "dothackers" | "cybercorp" | "general";

export const FORUM_THREAD_POOL: Record<ForumPoolKey, PoolThread[]> = {
  // SEED2: The Junction — the level-1 public hub, where new players meet
  // before they can reach (or hack) anything else. Its first thread is the
  // command cheat sheet: the forum's own hints are how a player learns it.
  hub: [
    {
      id: "hub.house_rules",
      pinned: true,
      authorHandle: "junction_mod",
      authorPersonality: "Tired, fair moderator of the public hub",
      title: "Start here: how this board works",
      content: "Welcome to the Junction — the one board every new handle can reach.\n\nRead:     forum read junction <postId>\nJoin:     forum register junction <handle>\nPost:     forum post junction \"title\" \"text\"\nReply:    forum reply junction <postId> <text>\n\nSee who is online with 'players' and message them with 'msg <name> <text>'. No doxxing, no selling homes, no hacking each other in here. Out there is your business.",
    },
    {
      id: "hub.introductions",
      authorHandle: "lantern_lou",
      authorPersonality: "Friendly regular who greets everyone",
      title: "Introduce yourself!",
      content: "New faces welcome. Say hi, say which faction you're leaning toward (or none), and what you're working on. Nobody bites. Mostly.",
      replies: [
        { authorHandle: "quiet_kestrel", authorPersonality: "Nervous beginner", content: "hi. two days in. still haven't gotten past the training firewall. leaning dotHackers?" },
        { authorHandle: "lantern_lou", authorPersonality: "Friendly regular", content: "Welcome! The firewall has a back door — look around the gateway before you try to break it." },
      ],
    },
    {
      id: "hub.lfg_training",
      authorHandle: "packet_pusher",
      authorPersonality: "Patient veteran",
      title: "LFG: walking the training network together",
      content: "Post here with your handle and when you're on. Everyone starts on the same boxes off the Training Gateway (10.10.10.1): the Relay (10.10.10.40) is a fine first hack on your own, but the Vault (10.10.10.50) only opens to a crew of two — both of you connected to the Gateway at once, one hacking while the other holds. Get in and you're both in. 'players' shows who's online; 'msg <name>' to pair up.",
    },
    {
      id: "hub.which_faction",
      authorHandle: "mx_rumor",
      authorPersonality: "Loves gossip",
      title: "Which faction? Ask here, not in their boards",
      content: "Garrison: discipline, clean records, they hunt the rest of us. CyberCorp: money, quotas, a vault you'll never see. dotHackers: free net, dead drops, no masters. DarkNet: nobody joins DarkNet. DarkNet finds you. Ask away.",
      replies: [
        { authorHandle: "broker_vane", authorPersonality: "Businesslike fixer", content: "Pick the one whose missions you'd do for free. You'll be doing a lot of them." },
      ],
    },
    {
      id: "hub.first_credits",
      authorHandle: "scrap_kid",
      authorPersonality: "Haggles over everything",
      title: "Fastest honest credits for a level 1?",
      content: "Missions board, obviously, but what's actually worth the time early? I keep taking jobs two levels too high and getting traced.",
      replies: [
        { authorHandle: "hexdump_hannah", authorPersonality: "Precise", content: "Take the ones you can finish without a trace warning. Credits from a finished easy job beat zero from a hard one." },
      ],
    },
    {
      id: "hub.quiet_hours",
      authorHandle: "void_walker",
      authorPersonality: "Explorer of dead infrastructure",
      title: "Who's on late?",
      content: "Night shift here. If you're online when the IX goes quiet, say so — it's a good time to map things without company.",
    },
  ],
  // SEED3: The Recruiting Floor. The faction leaders' pitches are stocked
  // separately (content/recruiting.ts LEADER_PITCHES); these are the floor's
  // own threads, from players weighing it up.
  recruiting: [
    {
      id: "recruiting.how_joining_works",
      pinned: true,
      authorHandle: "floor_warden",
      authorPersonality: "Neutral, dry steward of the recruiting floor who has seen every faction's sales pitch",
      title: "How joining works (read this first)",
      content: "Every faction that recruits in the open has a pinned pitch here, from the top.\n\nAsk a question in a faction's thread, or name the faction in your own post: Garrison, dotHackers or CyberCorp. Their people answer.\n\nJoin:     faction join <name>\nCompare:  faction list\nLeave:    faction leave (it costs you standing)\n\nYou can stay neutral. Plenty do.",
    },
    {
      id: "recruiting.help_me_pick",
      authorHandle: "quiet_kestrel",
      authorPersonality: "Nervous beginner",
      title: "Garrison or dotHackers? Can't decide",
      content: "Garrison sounds safe but boring. dotHackers sounds fun but I don't want to get traced every night. What's it actually like day to day?",
      replies: [
        { authorHandle: "packet_pusher", authorPersonality: "Patient veteran", content: "Garrison hands you missions with a briefing. dotHackers hands you a target and a shrug. Depends whether you like homework." },
      ],
    },
    {
      id: "recruiting.corp_pay",
      authorHandle: "scrap_kid",
      authorPersonality: "Haggles over everything",
      title: "Anyone actually joined CyberCorp? What's the pay like?",
      content: "The pitch says competitive compensation. Competitive with what? Has anyone done the onboarding and lived?",
    },
    {
      id: "recruiting.neutral",
      authorHandle: "netrunner_anon",
      authorPersonality: "Cautious independent hacker",
      title: "Staying neutral, AMA",
      content: "No faction, six months. You lose the backup, you keep every door open. Ask me anything about going it alone.",
    },
  ],
  tech: [
    {
      id: "tech.welcome_newbies",
      authorHandle: "packet_pusher",
      authorPersonality: "Patient veteran who answers the same questions every week",
      title: "New here? Read this before you ask",
      content: "Short version: `scan` shows what your node can see. `connect` only works along a link — no link, no route. Read the files on every box you land on: .ssh configs, address books and zone files are how you find the next box. And stop asking how to hack the Internet Exchange.",
      replies: [
        { authorHandle: "bit_rebel", authorPersonality: "Energetic script kiddie", content: "ok but how DO you hack the internet exchange" },
        { authorHandle: "packet_pusher", authorPersonality: "Patient veteran", content: "You don't. Next question." },
      ],
    },
    {
      id: "tech.encoding_cheatsheet",
      authorHandle: "hexdump_hannah",
      authorPersonality: "Precise, a little smug about encodings",
      title: "Cheat sheet: base64 vs hex vs rot13",
      content: "If it ends in = or ==, it's probably base64. Only 0-9a-f in pairs: hex. Looks like English that had a stroke: rot13. The `decode` command takes the method as its first argument. You're welcome.",
    },
    {
      id: "tech.slow_scan",
      authorHandle: "netrunner_anon",
      authorPersonality: "Cautious independent hacker",
      title: "PSA: New scan detection on public nodes",
      content: "Heads up — someone updated the IDS signatures on the public-facing servers. My usual port scan patterns are getting flagged instantly. Recommend switching to slow-scan with randomized intervals. Stay safe out there.",
    },
    {
      id: "tech.trace_question",
      authorHandle: "quiet_kestrel",
      authorPersonality: "Nervous beginner who overthinks everything",
      title: "How long before a trace finishes?",
      content: "Got a trace warning halfway through pulling a file and panicked and disconnected. Lost the file. Is it better to finish the job or bail? Does it depend on the server?",
      replies: [
        { authorHandle: "packet_pusher", authorPersonality: "Patient veteran", content: "Depends on the box's security level. Low-sec boxes trace slow. Gateways and anything with 'vault' in the name: bail early." },
      ],
    },
    {
      id: "tech.ssh_config_tip",
      authorHandle: "hexdump_hannah",
      authorPersonality: "Precise, a little smug",
      title: "Tip: people leave their .ssh/config lying around",
      content: "Every workstation I've landed on had a hidden .ssh directory. `sweep` the home dir, rebuild the names, then `ls -a`. The config lists hostnames AND addresses of everything that user connects to. Free map.",
    },
    {
      id: "tech.rig_upgrade",
      authorHandle: "overclock_otto",
      authorPersonality: "Hardware nerd, talks in benchmarks",
      title: "Is the CPU upgrade worth it at level 5?",
      content: "Saving for the next CPU tier. Is it actually faster at cracking or am I paying for a bigger number? Post your before/after if you have it.",
    },
  ],
  market: [
    {
      id: "market.trading_intel",
      authorHandle: "data_nomad",
      authorPersonality: "Wandering information trader",
      title: "Trading intel for credits",
      content: "Got access logs from three different networks. Nothing earth-shattering but could be useful for mapping topology. Looking for 500 credits per log set or trade for equivalent intel. DM me. No Garrison affiliates.",
    },
    {
      id: "market.dead_drop_rules",
      authorHandle: "broker_vane",
      authorPersonality: "Businesslike fixer, never jokes",
      title: "Dead drop etiquette (read or be ignored)",
      content: "Drops are for pickups, not storage. Leave it, log it, leave. If you camp a drop box I will know, and your next delivery will be a trace.",
    },
    {
      id: "market.phantom_rumor",
      authorHandle: "mx_rumor",
      authorPersonality: "Loves gossip more than profit",
      title: "Who runs the Phantom boxes?",
      content: "198.51.100.1 answers like a gateway but nobody claims it. Their archive talks to someone at 3am every night. Not CyberCorp, not Garrison. Thoughts?",
      storyRelevant: true,
      replies: [
        { authorHandle: "broker_vane", authorPersonality: "Businesslike fixer", content: "People who ask that question get fewer jobs. Just saying." },
      ],
    },
    {
      id: "market.price_check",
      authorHandle: "scrap_kid",
      authorPersonality: "Haggles over everything",
      title: "Price check: corporate personnel CSV",
      content: "Got a staff roster off a corp database, ~10 names with departments. What's that worth these days? Last guy offered 80 credits which is an insult.",
    },
    {
      id: "market.no_refunds",
      authorHandle: "broker_vane",
      authorPersonality: "Businesslike fixer",
      title: "No refunds on bricked fragments",
      content: "If you buy a fragment location and then crack it badly, that is a skill issue, not a product issue. Stop messaging me.",
    },
    {
      id: "market.signal",
      authorHandle: "curious_cat",
      authorPersonality: "Conspiracy theorist",
      title: "Has anyone else noticed the signal?",
      content: "There's a pattern in the background noise on the DarkNet frequency. Every 73 seconds, a burst of encrypted data. It's not random. I've been logging it for weeks. I think... I think something is trying to communicate. Something old. Something that was broken apart a long time ago.",
      storyRelevant: true,
    },
    {
      id: "market.relay",
      authorHandle: "[ECHO]",
      authorPersonality: "Speaks in fragments",
      title: "... relay ...",
      content: "the relay at 203.0.113.2 remembers what was routed through it. ask it the right way.",
      storyRelevant: true,
    },
    {
      id: "market.lost_sector",
      authorHandle: "void_walker",
      authorPersonality: "Explorer of dead infrastructure",
      title: "The sectors that come and go",
      content: "Some networks out here exist for a few days and then vanish. Riddles point the way in. I mapped one last week; today the addresses answer nothing.",
    },
  ],
  honeypot: [
    {
      id: "honeypot.exploit_pack",
      authorHandle: "toolz_master",
      authorPersonality: "Overly enthusiastic tool sharer",
      title: "FREE: Elite Exploit Pack v4.2",
      content: "Hey everyone! Dropping my personal toolkit here. Includes zero-days for most common firewalls. Download link in my profile. No strings attached! Been using these for months with zero detection. You're welcome.",
    },
    {
      id: "honeypot.happy_customer",
      authorHandle: "happy_user_99",
      authorPersonality: "Suspiciously satisfied customer",
      title: "These tools actually work!",
      content: "Just used the exploit pack from toolz_master and wow, got root on three servers in an hour. Totally legit. Everyone should download this. Best community ever!",
    },
    {
      id: "honeypot.free_credits",
      authorHandle: "credit_fairy",
      authorPersonality: "Generous to a fault, very insistent",
      title: "Free credits for new members (limited!)",
      content: "Post your username and home address below and I'll send 5,000 credits to the first twenty people. Faster if you include your access keys so I can verify you're real!",
    },
    {
      id: "honeypot.vpn_offer",
      authorHandle: "secure_steve",
      authorPersonality: "Sales pitch in every sentence",
      title: "Untraceable VPN — lifetime access",
      content: "Route through my relay and no trace will ever finish. Guaranteed. Just connect through my node first, every time. Totally private. I definitely don't keep logs.",
      replies: [
        { authorHandle: "happy_user_99", authorPersonality: "Suspiciously satisfied customer", content: "Been using it for a week, zero traces! 10/10" },
      ],
    },
    {
      id: "honeypot.password_megapack",
      authorHandle: "toolz_master",
      authorPersonality: "Overly enthusiastic tool sharer",
      title: "MEGAPACK: 40GB of cracked passwords",
      content: "Every corp breach of the last five years in one wordlist. Run it from YOUR home node against anything — it's faster that way. Mirror link in my profile, please seed!",
    },
  ],
  garrison: [
    {
      id: "garrison.perimeter_alert",
      authorHandle: "sentry_7",
      authorPersonality: "By-the-book security analyst",
      title: "Perimeter Alert: Unusual Traffic Patterns",
      content: "Logging anomalous traffic on subnet 192.168.1.x. Multiple probes against the gateway in the last 48 hours. Could be automated scans, could be something more targeted. Recommend heightened monitoring on all gateway nodes. Report anything suspicious.",
    },
    {
      id: "garrison.shift_change",
      authorHandle: "lt_cipher",
      authorPersonality: "Exhausted but dedicated officer",
      title: "Shift Change Protocols — READ THIS",
      content: "Third time this month someone left their terminal unlocked during shift change. If I catch it again, I'm filing a formal report. Lock your sessions, rotate your keys, and for the love of operational security, stop using 'password123' as your temp credentials.",
    },
    {
      id: "garrison.after_action",
      authorHandle: "field_ops_bravo",
      authorPersonality: "Grizzled field operative",
      title: "After-Action Report: Sector 7 Sweep",
      content: "Completed sweep of abandoned infrastructure in Sector 7. Found traces of dotHacker activity — encrypted dead drops, wiped logs, the usual. One thing stood out: a file referencing something called 'The Sword'. Flagging for intel review.",
      storyRelevant: true,
    },
    {
      id: "garrison.cert_renewal",
      authorHandle: "sgt_reeves",
      authorPersonality: "Admin sergeant, allergic to paperwork",
      title: "Certificate renewals due — no extensions",
      content: "Every node owner: renewal forms by Friday. The Intel Database cert expired last cycle and we ran on a warning banner for three days. Not again.",
    },
    {
      id: "garrison.recruits",
      authorHandle: "capt_torres",
      authorPersonality: "Training officer, firm but fair",
      title: "New operatives: start in the training network",
      content: "Before you touch a live node, clear the training network (10.10.10.x). If you can't navigate a gateway there, you will get traced on the Grid. That's an order.",
    },
  ],
  dothackers: [
    {
      id: "dothackers.surveillance_patch",
      authorHandle: "fr33_radical",
      authorPersonality: "Passionate digital activist",
      title: "CyberCorp's new surveillance patch — we need to talk",
      content: "They pushed an update to all corp-managed nodes last night. Hidden telemetry endpoint phones home every 30 seconds. I've got the packet captures. This is bigger than we thought. If Garrison is getting this data too, we're all compromised. Spread the word.",
    },
    {
      id: "dothackers.remember",
      authorHandle: "old_skool_hack",
      authorPersonality: "Veteran hacker, nostalgic",
      title: "Remember when the net was free?",
      content: "Before The Emperor. Before the factions. Before AIDA. There was a time when you could traverse the entire grid without hitting a single firewall. I was there. Most of you weren't. Don't let anyone tell you this is how it's supposed to be.",
      storyRelevant: true,
    },
    {
      id: "dothackers.first_hack",
      authorHandle: "bit_rebel",
      authorPersonality: "Energetic script kiddie",
      title: "First hack!! (help needed)",
      content: "OK so I managed to crack a level 3 firewall on my own. Took forever but I'm in! Problem is I don't know what I'm looking at. Found some encrypted files but my crypto skill is trash. Any tips? Also is it normal to feel like someone's watching you after you hack a server?",
      replies: [
        { authorHandle: "old_skool_hack", authorPersonality: "Veteran hacker", content: "Yes. Somebody usually is. Read the logs before you leave and you'll know who." },
      ],
    },
    {
      id: "dothackers.opsec",
      authorHandle: "n30n",
      authorPersonality: "Paranoid, terse",
      title: "opsec reminder",
      content: "dont reuse handles. dont reuse drops. dont reuse passwords. dont reuse anything. if you're reading this on a work machine, leave.",
    },
    {
      id: "dothackers.mesh_map",
      authorHandle: "sp1k3",
      authorPersonality: "Cartographer of the mesh",
      title: "updated mesh map (169.254.1.x)",
      content: "relay gateway at .1, nodes alpha/beta at .2/.3, safehouse .10, drops .20, dead letter .11. if one goes dark, route around through beta. don't post this anywhere else.",
    },
  ],
  cybercorp: [
    {
      id: "cybercorp.q3_projections",
      authorHandle: "q4_analyst",
      authorPersonality: "Numbers-obsessed financial analyst",
      title: "Q3 Revenue Projections (Internal)",
      content: "Numbers are looking strong. Server infrastructure revenue up 12% QoQ. The new encryption licensing model is printing money. Only concern: R&D costs on Project Nightfall are above forecast. Director Chen wants a full review before the board meeting.",
      storyRelevant: true,
    },
    {
      id: "cybercorp.team_building",
      authorHandle: "synergy_steve",
      authorPersonality: "Overly corporate middle manager",
      title: "Team Building Event Next Thursday!",
      content: "Hi team! Exciting news — we're doing a virtual escape room for team building. Mandatory attendance. Please clear your calendars from 14:00-16:00. Snacks will be provided (digital vouchers). Let's build those cross-departmental synergies!",
    },
    {
      id: "cybercorp.intern_question",
      authorHandle: "intern_404",
      authorPersonality: "Confused but eager intern",
      title: "Question about access levels?",
      content: "Hey, new intern here. I was poking around the dev server and found a directory called .vault_master_key. Is that supposed to be there? My badge doesn't let me open it. Should I file a ticket or just pretend I didn't see it?",
      replies: [
        { authorHandle: "synergy_steve", authorPersonality: "Overly corporate middle manager", content: "Great question! Please pretend you didn't see it. :)" },
      ],
    },
    {
      id: "cybercorp.parking",
      authorHandle: "facilities_fran",
      authorPersonality: "Long-suffering facilities coordinator",
      title: "Badge readers on floor 4 are down (again)",
      content: "Yes, we know. No, propping the door is not an approved workaround. A ticket is open with the vendor. Please stop emailing me pictures of the door.",
    },
    {
      id: "cybercorp.compliance",
      authorHandle: "compliance_desk",
      authorPersonality: "Monotone policy bot in human form",
      title: "Reminder: personal devices on the DMZ",
      content: "Personal devices may not be connected to the DMZ firewall segment under any circumstances. Violations will be reported to your manager and to Security. This includes 'just charging'.",
    },
  ],
  general: [
    {
      id: "general.scan_detection",
      authorHandle: "netrunner_anon",
      authorPersonality: "Cautious independent hacker",
      title: "PSA: New scan detection on public nodes",
      content: "Heads up — someone updated the IDS signatures on the public-facing servers. My usual port scan patterns are getting flagged instantly. Recommend switching to slow-scan with randomized intervals. Stay safe out there.",
    },
    {
      id: "general.intro",
      authorHandle: "lantern_lou",
      authorPersonality: "Friendly regular who greets everyone",
      title: "Introduce yourself!",
      content: "New faces welcome. Say hi, say which faction you're leaning toward (or none), and what you're working on. Nobody bites. Mostly.",
    },
    {
      id: "general.signal",
      authorHandle: "curious_cat",
      authorPersonality: "Conspiracy theorist",
      title: "Has anyone else noticed the signal?",
      content: "There's a pattern in the background noise on the DarkNet frequency. Every 73 seconds, a burst of encrypted data. It's not random. I've been logging it for weeks. I think something is trying to communicate.",
      storyRelevant: true,
    },
  ],
};

/**
 * Which pool a forum draws from. The Underground Market is DarkNet's (its
 * factionId) but an "underground" forum, so the market pool carries DarkNet's
 * voice too; there is no DarkNet faction forum.
 */
export function forumPoolKey(forum: { isHoneypot: boolean; category: string; factionShortName: string | null }): ForumPoolKey {
  if (forum.isHoneypot) return "honeypot";
  const f = (forum.factionShortName ?? "").toLowerCase();
  if (forum.category === "faction") {
    if (f.includes("garrison")) return "garrison";
    if (f.includes("dothack")) return "dothackers";
    if (f.includes("cyber")) return "cybercorp";
  }
  if (forum.category === "public") return "hub";
  if (forum.category === "recruitment") return "recruiting";
  if (forum.category === "tech") return "tech";
  if (forum.category === "underground" || forum.category === "darkweb") return "market";
  return "general";
}
