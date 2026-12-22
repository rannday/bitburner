const CONFIG = {
  spacing: 100,
  homeReserve: 128,
  maxActiveBatches: 12500,
  replanInterval: 60000,
  maxTargets: 0,

  discoveryInterval: 10000,
  heartbeatInterval: 2000,

  //ramLimit: 0.98,
  //targetUtilization: 0.95,
  ramLimit: 0.99,
  targetUtilization: 0.98,

  //minHackChance: 0.90,
  //maxHackFraction: 0.90,
  minHackChance: 0.75,
  maxHackFraction: 0.95,

  prepMoneyRatio: 0.999,
  prepSecurityTolerance: 0.001,

  recoveryMoneyRatio: 0.98,
  recoverySecurityTolerance: 0.05,

  maxLaunchesPerTick: 24,
  //maxPrepTargets: 6,
  //maxIdlePrepTargets: 24,
  maxPrepTargets: 10,
  maxIdlePrepTargets: 30,

  launchLead: 200,
  completionGrace: 500,

  busySleep: 5,
  idleSleep: 20
};

const FRACTIONS = [
  0.01,
  0.02,
  0.03,
  0.05,
  0.08,
  0.10,
  0.15,
  0.20,
  0.25,
  0.30,
  0.40,
  0.50,
  0.60,
  0.70,
  0.80,
  0.90
];

const EPS = 1e-8;

/** @param {NS} ns */
export async function main(ns) {
  ns.disableLog("ALL");
  ns.ui.openTail();

  const scriptName = ns.getScriptName();
  const directory = scriptName.slice(0, scriptName.lastIndexOf("/") + 1);
  const SCRIPT = {
    H: `${directory}jit-hack.js`,
    G: `${directory}jit-grow.js`,
    W: `${directory}jit-weaken.js`
  };

  const cfg = {
    ...CONFIG
  };

  const flags = ns.flags([
    ["targets", ""],
    ["spacing", cfg.spacing],
    ["reserve", cfg.homeReserve],
    ["max-batches", cfg.maxActiveBatches],
    ["max-targets", cfg.maxTargets],
    ["replan", cfg.replanInterval],
    ["chance", cfg.minHackChance],
    ["utilization", cfg.targetUtilization]
  ]);

  cfg.spacing = Math.max(
    40,
    Number(flags.spacing)
  );

  cfg.homeReserve = Math.max(
    0,
    Number(flags.reserve)
  );

  cfg.maxActiveBatches = Math.max(
    1,
    Math.floor(Number(flags["max-batches"]))
  );

  cfg.maxTargets = Math.max(
    0,
    Math.floor(Number(flags["max-targets"]))
  );

  cfg.replanInterval = Math.max(
    10000,
    Number(flags.replan)
  );

  cfg.minHackChance = Math.max(
    0,
    Math.min(1, Number(flags.chance))
  );

  cfg.targetUtilization = Math.max(
    0.10,
    Math.min(0.98, Number(flags.utilization))
  );

  if (
    Object.values(cfg).some(
      x => typeof x === "number" &&
        !Number.isFinite(x)
    )
  ) {
    throw Error("Invalid configuration");
  }

  const forced = [...new Set(
    String(flags.targets)
      .split(",")
      .map(x => x.trim())
      .filter(Boolean)
  )];

  const gap = cfg.spacing;
  const interval = gap * 4;

  const ram = {
    H: ns.getScriptRam(SCRIPT.H, "home"),
    G: ns.getScriptRam(SCRIPT.G, "home"),
    W: ns.getScriptRam(SCRIPT.W, "home")
  };

  if (
    Object.values(ram).some(
      x => !Number.isFinite(x) || x <= 0
    )
  ) {
    throw Error(
      "Missing jit-hack.js, jit-grow.js, or jit-weaken.js"
    );
  }

  const token = `${ns.pid}-${Date.now()}`;
  const workerFiles = new Set(
    Object.values(SCRIPT)
  );

  let workers = [];
  let network = [];
  let targets = new Map();

  let activeCount = 0;
  let nextId = 0;

  let lastDiscovery = 0;
  let lastReplan = 0;
  let lastHeartbeat = 0;

  let hasFormulas = false;
  let player = ns.getPlayer();

  let totalCapacity = 0;
  let totalFree = 0;
  let utilization = 0;

  let lastCompleted = 0;
  let lastRateTime = Date.now();

  let estimatedRate = 0;
  let batchRate = 0;

  const stats = {
    launched: 0,
    completed: 0,
    failed: 0,

    prepWaves: 0,
    recoveries: 0,

    noRam: 0,
    execFailure: 0,
    deadline: 0,
    earlyExit: 0,
    lateExit: 0,
    moneyDrift: 0,
    securityDrift: 0,

    launchMs: 0,
    maxLaunchMs: 0,

    lastError: ""
  };

  // --------------------------------------------------
  // Network discovery
  // --------------------------------------------------

  function scanNetwork() {
    const seen = new Set(["home"]);
    const queue = ["home"];

    for (const host of queue) {
      for (const next of ns.scan(host)) {
        if (seen.has(next)) continue;

        seen.add(next);
        queue.push(next);
      }
    }

    return queue;
  }

  // Saved games restore worker scripts independently of the controller. Let
  // those operations finish before rebuilding the batcher's in-memory state.
  let waitingForWorkers = false;
  while (true) {
    network = scanNetwork();
    let pendingWorkers = 0;

    for (const host of network) {
      for (const p of ns.ps(host)) {
        if (p.filename === ns.getScriptName() && p.pid !== ns.pid) {
          throw Error(`Existing JIT batcher on ${host}. Stop old batcher first.`);
        }
        if (workerFiles.has(p.filename)) pendingWorkers++;
      }
    }

    if (pendingWorkers === 0) break;
    if (!waitingForWorkers) {
      ns.print(`Waiting for ${pendingWorkers} existing JIT worker(s) to finish before starting.`);
      waitingForWorkers = true;
    }
    await ns.sleep(1000);
  }

  const maintenance = `${directory}jit-maintenance.js`;
  const existingMaintenance = ns.ps("home").find(p => p.filename === maintenance);
  if (!existingMaintenance) {
    if (!ns.fileExists(maintenance, "home")) {
      ns.tprint(`WARNING: ${maintenance} is missing on home; network maintenance is not running.`);
    } else if (!ns.exec(maintenance, "home", 1, "auto")) {
      ns.tprint(`WARNING: could not start ${maintenance} on home; check available RAM.`);
    }
  } else if (String(existingMaintenance.args[0] ?? "").toLowerCase() !== "auto") {
    ns.tprint(`WARNING: existing ${maintenance} was left running with its current backdoor setting.`);
  }

  ns.atExit(() => {
    for (const s of targets.values()) {
      for (const b of s.active) {
        for (const op of b.ops) {
          if (op.pid) ns.kill(op.pid);
        }
      }
    }
  });

  // --------------------------------------------------
  // Worker inventory
  // --------------------------------------------------

  function discover() {
    network = scanNetwork();

    workers = network
      .filter(host =>
        ns.hasRootAccess(host) &&
        ns.getServerMaxRam(host) > 0 &&
        Object.values(SCRIPT).every(
          file => ns.fileExists(file, host)
        )
      )
      .map(host => {
        const server = ns.getServer(host);
        const cores = server.cpuCores || 1;

        return {
          host,
          cores,

          maxRam: server.maxRam,

          reserve:
            host === "home"
              ? cfg.homeReserve
              : 0,

          weakPower:
            ns.weakenAnalyze(1, cores),

          capacity: 0,
          free: 0
        };
      });

    hasFormulas = ns.fileExists(
      "Formulas.exe",
      "home"
    );

    player = ns.getPlayer();

    refreshRam();
  }

  function refreshRam() {
    totalCapacity = 0;
    totalFree = 0;

    for (const w of workers) {
      w.capacity = Math.max(
        0,
        w.maxRam - w.reserve
      );

      const used = ns.getServerUsedRam(
        w.host
      );

      w.free = Math.max(
        0,
        w.capacity * cfg.ramLimit - used
      );

      totalCapacity += w.capacity;
      totalFree += w.free;
    }

    utilization = totalCapacity > 0
      ? 1 - totalFree /
        (totalCapacity * cfg.ramLimit)
      : 0;

    utilization = Math.max(
      0,
      Math.min(1, utilization)
    );
  }

  // --------------------------------------------------
  // Target state
  // --------------------------------------------------

  function newTarget(host) {
    return {
      host,

      wanted: true,
      mode: "PREP",

      active: [],

      nextFinish: 0,
      lastFinish: 0,

      plans: [],
      score: 0,

      completed: 0,
      launched: 0,
      failed: 0,

      income: 0,
      fraction: 0,

      lastError: "",
      lastPlan: 0,

      retryAt: 0,
      lastCheck: 0,

      currentRam: 0
    };
  }

  function readTarget(host) {
    const s = ns.getServer(host);

    return {
      server: s,

      money: s.moneyAvailable,
      maxMoney: s.moneyMax,

      moneyRatio: s.moneyMax > 0
        ? s.moneyAvailable / s.moneyMax
        : 0,

      security: s.hackDifficulty,
      minSecurity: s.minDifficulty,

      securityDelta:
        s.hackDifficulty - s.minDifficulty
    };
  }

  function isPrepared(t) {
    return (
      t.moneyRatio >= cfg.prepMoneyRatio &&
      t.securityDelta <=
        cfg.prepSecurityTolerance
    );
  }

  function isHealthy(t) {
    return (
      t.moneyRatio >= cfg.recoveryMoneyRatio &&
      t.securityDelta <=
        cfg.recoverySecurityTolerance
    );
  }

  // --------------------------------------------------
  // Formulas and target modeling
  // --------------------------------------------------

  function modelTarget(host) {
    const server = ns.getServer(host);

    if (hasFormulas) {
      server.hackDifficulty =
        server.minDifficulty;

      server.moneyAvailable =
        server.moneyMax;

      const f = ns.formulas.hacking;
      const p = player;

      return {
        host,

        server,
        player: p,

        money: server.moneyMax,

        pct: f.hackPercent(server, p),
        chance: f.hackChance(server, p),

        H: f.hackTime(server, p),
        G: f.growTime(server, p),
        W: f.weakenTime(server, p)
      };
    }

    return {
      host,
      server,
      player,

      money: server.moneyMax,

      pct: ns.hackAnalyze(host),
      chance: ns.hackAnalyzeChance(host),

      H: ns.getHackTime(host),
      G: ns.getGrowTime(host),
      W: ns.getWeakenTime(host)
    };
  }

  function growthThreads(model, fraction, cores) {
    const remaining = Math.max(
      1,
      model.money * (1 - fraction)
    );

    if (hasFormulas) {
      const server = {
        ...model.server,

        hackDifficulty:
          model.server.minDifficulty,

        moneyAvailable: remaining
      };

      return Math.max(
        1,
        Math.ceil(
          ns.formulas.hacking.growThreads(
            server,
            model.player,
            model.money,
            cores
          ) * 1.02
        )
      );
    }

    return Math.max(
      1,
      Math.ceil(
        ns.growthAnalyze(
          model.host,
          1 / Math.max(0.01, 1 - fraction),
          cores
        ) * 1.03
      )
    );
  }

  // --------------------------------------------------
  // Batch plan generation
  // --------------------------------------------------

  function buildPlans(host) {
    const m = modelTarget(host);

    if (
      !Number.isFinite(m.pct) ||
      m.pct <= 0 ||
      m.chance < cfg.minHackChance ||
      !Number.isFinite(m.W)
    ) {
      return [];
    }

    const maxHostRam = workers.reduce(
      (max, w) => Math.max(
        max,
        w.capacity * cfg.ramLimit
      ),
      0
    );

    const coreCounts = [...new Set(
      workers.map(w => w.cores)
    )];

    const bestCores = Math.max(
      1,
      ...coreCounts
    );

    const result = [];
    const seenThreads = new Set();

    for (const requested of FRACTIONS) {
      if (
        requested > cfg.maxHackFraction
      ) {
        continue;
      }

      const hackThreads = Math.max(
        1,
        Math.floor(requested / m.pct)
      );

      if (
        seenThreads.has(hackThreads)
      ) {
        continue;
      }

      seenThreads.add(hackThreads);

      const fraction =
        hackThreads * m.pct;

      if (
        fraction <= 0 ||
        fraction > cfg.maxHackFraction
      ) {
        continue;
      }

      if (
        hackThreads * ram.H >
        maxHostRam
      ) {
        continue;
      }

      const growByCore = new Map();

      for (const cores of coreCounts) {
        growByCore.set(
          cores,
          growthThreads(
            m,
            fraction,
            cores
          )
        );
      }

      const growThreads =
        growByCore.get(bestCores);

      if (
        !Number.isFinite(growThreads) ||
        growThreads <= 0 ||
        growThreads * ram.G >
          maxHostRam
      ) {
        continue;
      }

      const hackSecurity =
        ns.hackAnalyzeSecurity(
          hackThreads,
          host
        );

      const growSecurity =
        ns.growthAnalyzeSecurity(
          growThreads
        );

      const weakPower =
        ns.weakenAnalyze(1, bestCores);

      const weak1 = Math.ceil(
        hackSecurity / weakPower
      );

      const weak2 = Math.ceil(
        growSecurity / weakPower
      );

      const batchRam =
        hackThreads * ram.H +
        growThreads * ram.G +
        (weak1 + weak2) * ram.W;

      const residence =
        m.W +
        cfg.launchLead +
        gap * 3;

      const income =
        m.money *
        fraction *
        m.chance;

      const ramSeconds =
        batchRam * residence / 1000;

      const efficiency =
        income / Math.max(EPS, ramSeconds);

      const maxRate =
        income * 1000 / interval;

      result.push({
        model: m,

        hackThreads,
        fraction,
        growByCore,

        hackSecurity,

        batchRam,
        residence,

        income,
        efficiency,
        maxRate
      });
    }

    return result;
  }

  function targetScore(plans) {
    let best = 0;

    for (const p of plans) {
      const concurrency = Math.min(
        Math.max(
          1,
          Math.floor(
            totalCapacity /
            Math.max(EPS, p.batchRam)
          )
        ),

        Math.max(
          1,
          Math.ceil(
            p.residence / interval
          )
        )
      );

      const rate = Math.min(
        p.maxRate,

        p.income *
          concurrency *
          1000 /
          p.residence
      );

      best = Math.max(best, rate);
    }

    return best;
  }

  // --------------------------------------------------
  // Independent target selection
  // --------------------------------------------------

  function selectTargets() {
    player = ns.getPlayer();

    const level = ns.getHackingLevel();

    const candidates = (
      forced.length
        ? forced
        : network
    ).filter(host =>
      ns.serverExists(host) &&
      ns.hasRootAccess(host) &&
      ns.getServerMaxMoney(host) > 0 &&
      ns.getServerRequiredHackingLevel(host)
        <= level
    );

    const ranked = [];

    for (const host of candidates) {
      const plans = buildPlans(host);

      if (!plans.length) continue;

      ranked.push({
        host,
        plans,
        score: targetScore(plans)
      });
    }

    ranked.sort(
      (a, b) => b.score - a.score
    );

    const selected =
      cfg.maxTargets > 0
        ? ranked.slice(0, cfg.maxTargets)
        : ranked;

    const wanted = new Set(
      selected.map(x => x.host)
    );

    for (const s of targets.values()) {
      s.wanted = wanted.has(s.host);

      if (!s.wanted) {
        s.mode = "DRAIN";
      }
    }

    for (const item of selected) {
      let s = targets.get(item.host);

      if (!s) {
        s = newTarget(item.host);
        targets.set(item.host, s);
      }

      s.wanted = true;
      s.score = item.score;

      // Update plans without interrupting
      // already-running batches.

      s.plans = item.plans;
      s.lastPlan = Date.now();

      if (
        s.mode === "DRAIN" &&
        s.active.length === 0
      ) {
        s.mode = "PREP";
      }
    }
  }

  // --------------------------------------------------
  // Immediate RAM allocator
  // --------------------------------------------------

  function allocationPool(limit = Infinity) {
    let budget = limit;

    return [...workers]
      .sort((a, b) => b.free - a.free)
      .map(w => {
        const free = Math.min(
          w.free,
          budget
        );

        budget -= free;

        return {
          worker: w,
          host: w.host,
          cores: w.cores,
          weakPower: w.weakPower,
          free
        };
      })
      .filter(w => w.free >= Math.min(
        ram.H,
        ram.G,
        ram.W
      ));
  }

  function allocate(pool, host, k, threads) {
    const w = pool.find(
      x => x.host === host
    );

    if (!w) return false;

    const required =
      threads * ram[k];

    if (required > w.free + EPS) {
      return false;
    }

    w.free -= required;

    return true;
  }

  function allocateWeaken(
    pool,
    amount,
    partial = false
  ) {
    const result = [];

    const sorted = [...pool].sort(
      (a, b) =>
        b.weakPower - a.weakPower ||
        b.free - a.free
    );

    for (const w of sorted) {
      if (amount <= EPS) break;

      const available = Math.floor(
        (w.free + EPS) / ram.W
      );

      const needed = Math.ceil(
        amount / w.weakPower
      );

      const threads = Math.min(
        available,
        needed
      );

      if (threads <= 0) continue;

      w.free -= threads * ram.W;

      amount -= threads * w.weakPower;

      result.push({
        host: w.host,
        k: "W",
        threads
      });
    }

    if (
      amount > EPS &&
      !partial
    ) {
      return null;
    }

    return result.length
      ? result
      : null;
  }

  function allocateBatch(plan) {
    const pool = allocationPool();

    // Prefer large workers for hack.
    // Preserve higher-core workers for grow.

    const hackers = [...pool]
      .filter(w =>
        w.free >=
          plan.hackThreads * ram.H
      )
      .sort(
        (a, b) =>
          a.cores - b.cores ||
          b.free - a.free
      );

    if (!hackers.length) {
      return null;
    }

    // Bound placement attempts.

    for (const hacker of hackers.slice(0, 3)) {
      const base = pool.map(
        w => ({ ...w })
      );

      if (!allocate(
        base,
        hacker.host,
        "H",
        plan.hackThreads
      )) {
        continue;
      }

      const growers = base
        .map(w => ({
          ...w,

          need:
            plan.growByCore.get(w.cores) ??
            Infinity
        }))
        .filter(w =>
          w.need * ram.G <= w.free
        )
        .sort(
          (a, b) =>
            a.need - b.need ||
            b.free - a.free
        );

      for (const grower of growers.slice(0, 3)) {
        const local = base.map(
          w => ({ ...w })
        );

        if (!allocate(
          local,
          grower.host,
          "G",
          grower.need
        )) {
          continue;
        }

        const w1 = allocateWeaken(
          local,
          plan.hackSecurity
        );

        if (!w1) continue;

        const w2 = allocateWeaken(
          local,
          ns.growthAnalyzeSecurity(
            grower.need
          )
        );

        if (!w2) continue;

        return [
          {
            host: hacker.host,
            k: "H",
            phase: 0,
            threads: plan.hackThreads
          },

          ...w1.map(w => ({
            ...w,
            phase: 1
          })),

          {
            host: grower.host,
            k: "G",
            phase: 2,
            threads: grower.need
          },

          ...w2.map(w => ({
            ...w,
            phase: 3
          }))
        ];
      }
    }

    return null;
  }

  // --------------------------------------------------
  // Worker execution
  // --------------------------------------------------

  function durations(host) {
    return {
      H: ns.getHackTime(host),
      G: ns.getGrowTime(host),
      W: ns.getWeakenTime(host)
    };
  }

  function launch(
    s,
    allocation,
    finish,
    d,
    prep,
    plan = null
  ) {
    const started = Date.now();
    const id = ++nextId;

    const ops = [];

    // Launch long operations first.
    // All operations are still launched
    // synchronously in this controller turn.

    const ordered = [...allocation].sort(
      (a, b) =>
        d[b.k] - d[a.k]
    );

    for (const a of ordered) {
      const end =
        finish + a.phase * gap;

      if (
        Date.now() + d[a.k] >
        end - 20
      ) {
        for (const op of ops) {
          ns.kill(op.pid);
        }

        stats.deadline++;
        stats.failed++;

        s.failed++;
        s.lastError = "launch deadline";

        stats.lastError =
          `${s.host}: launch deadline`;

        s.mode = "DRAIN";

        refreshRam();

        return false;
      }

      const pid = ns.exec(
        SCRIPT[a.k],
        a.host,
        a.threads,

        s.host,
        end,
        d[a.k],

        `${token}:${id}:${a.phase}:${ops.length}`
      );

      if (!pid) {
        for (const op of ops) {
          ns.kill(op.pid);
        }

        stats.execFailure++;
        stats.failed++;

        s.failed++;
        s.lastError =
          `exec ${a.k} on ${a.host}`;

        stats.lastError =
          `${s.host}: ${s.lastError}`;

        s.mode = "DRAIN";

        refreshRam();

        return false;
      }

      const used =
        a.threads * ram[a.k];

      const worker = workers.find(
        w => w.host === a.host
      );

      if (worker) {
        worker.free = Math.max(
          0,
          worker.free - used
        );
      }

      totalFree = Math.max(
        0,
        totalFree - used
      );

      ops.push({
        ...a,
        pid,
        finish: end,
        done: false,
        ram: used
      });
    }

    const end = Math.max(
      ...ops.map(x => x.finish)
    );

    const used = ops.reduce(
      (sum, op) => sum + op.ram,
      0
    );

    s.active.push({
      id,

      prep,
      plan,

      ops,

      firstFinish: finish,
      finish: end,

      ram: used,

      failed: false,
      checkDone: false
    });

    s.currentRam += used;
    s.lastFinish = end;

    activeCount++;

    if (prep) {
      stats.prepWaves++;
    } else {
      s.launched++;
      stats.launched++;

      s.fraction = plan.fraction;
      s.income = plan.income;
    }

    const elapsed =
      Date.now() - started;

    stats.launchMs += elapsed;

    stats.maxLaunchMs = Math.max(
      stats.maxLaunchMs,
      elapsed
    );

    return true;
  }

  // --------------------------------------------------
  // Safe batch launch windows
  // --------------------------------------------------

  function safeToLaunch(s, now) {
    const guard = Math.max(
      25,
      gap / 3
    );

    // Avoid starting workers while existing
    // hack or grow completions are imminent.

    for (const b of s.active) {
      if (b.prep) return false;

      const start =
        b.firstFinish - guard;

      const end =
        b.finish + guard;

      if (
        now >= start &&
        now <= end
      ) {
        return false;
      }
    }

    return (
      ns.getServerSecurityLevel(s.host) <=
      ns.getServerMinSecurityLevel(s.host) +
        cfg.prepSecurityTolerance
    );
  }

  // --------------------------------------------------
  // Adaptive batch admission
  // --------------------------------------------------

  /*function rankedPlans(s) {
    const u = totalCapacity > 0
      ? 1 - totalFree /
        (totalCapacity * cfg.ramLimit)
      : 1;

    // When RAM is abundant, favor larger
    // absolute income per batch.
    //
    // As RAM fills, transition toward
    // RAM-time efficiency.

    const pressure = Math.max(
      0,
      Math.min(
        1,
        (u - 0.50) / 0.45
      )
    );

    const maxIncome = Math.max(
      EPS,
      ...s.plans.map(p => p.income)
    );

    const maxEfficiency = Math.max(
      EPS,
      ...s.plans.map(p => p.efficiency)
    );

    return [...s.plans].sort((a, b) => {
      const score = p =>
        (1 - pressure) *
          p.income / maxIncome +
        pressure *
          p.efficiency / maxEfficiency;

      return score(b) - score(a);
    });
  }*/

  function rankedPlans(s) {
    const u = totalCapacity > 0
      ? 1 - totalFree / (totalCapacity * cfg.ramLimit)
      : 1;

    // Stay income-heavy until RAM is nearly full.
    // Only then shift hard toward efficiency.
    const pressure = Math.max(
      0,
      Math.min(1, (u - 0.80) / 0.18)
    );

    const maxIncome = Math.max(EPS, ...s.plans.map(p => p.income));
    const maxEfficiency = Math.max(EPS, ...s.plans.map(p => p.efficiency));

    return [...s.plans].sort((a, b) => {
      const score = p =>
        (1 - pressure) * p.income / maxIncome +
        pressure * p.efficiency / maxEfficiency;
      return score(b) - score(a);
    });
  }

  function admit(s, now) {
    if (
      s.mode !== "RUN" ||
      !s.wanted ||
      now < s.retryAt
    ) {
      return false;
    }

    if (!safeToLaunch(s, now)) {
      return false;
    }

    if (
      activeCount >=
        cfg.maxActiveBatches
    ) {
      return false;
    }

    const d = durations(s.host);

    if (
      !Object.values(d).every(
        x => Number.isFinite(x) && x > 0
      )
    ) {
      return false;
    }

    const earliest =
      now +
      Math.max(d.H, d.G, d.W) +
      cfg.launchLead;

    const finish = Math.max(
      earliest,
      s.nextFinish
    );

    // Do not admit batches far ahead
    // of their useful launch time.

    if (
      finish - earliest >
      Math.max(interval, 500)
    ) {
      return false;
    }

    // Hacking level can change between
    // planning and execution. Rebuild stale
    // plans while the target is stable.

    const currentPct =
      ns.hackAnalyze(s.host);

    const previousPct =
      s.plans[0]?.model.pct ?? 0;

    if (
      previousPct <= 0 ||
      Math.abs(
        currentPct - previousPct
      ) / previousPct > 0.005
    ) {
      player = ns.getPlayer();

      s.plans = buildPlans(s.host);
      s.lastPlan = now;

      if (!s.plans.length) {
        s.retryAt = now + 1000;
        return false;
      }
    }

    for (const plan of rankedPlans(s)) {
      const allocation =
        allocateBatch(plan);

      if (!allocation) continue;

      if (!launch(
        s,
        allocation,
        finish,
        d,
        false,
        plan
      )) {
        return false;
      }

      s.nextFinish =
        finish + interval;

      return true;
    }

    stats.noRam++;

    s.retryAt = now + 100;

    return false;
  }

  // --------------------------------------------------
  // Preparation
  // --------------------------------------------------

  function prepGrowThreads(t, cores) {
    if (hasFormulas) {
      const server = {
        ...t.server,

        hackDifficulty:
          t.minSecurity
      };

      return Math.max(
        1,
        Math.ceil(
          ns.formulas.hacking.growThreads(
            server,
            player,
            t.maxMoney,
            cores
          ) * 1.02
        )
      );
    }

    return Math.max(
      1,
      Math.ceil(
        ns.growthAnalyze(
          t.server.hostname,

          t.maxMoney /
            Math.max(1, t.money),

          cores
        ) * 1.03
      )
    );
  }

  function prepare(s, now, budget) {
    if (
      s.active.length ||
      now < s.retryAt
    ) {
      return false;
    }

    const t = readTarget(s.host);

    if (isPrepared(t)) {
      player = ns.getPlayer();

      s.plans = buildPlans(s.host);

      if (s.plans.length) {
        s.mode = "RUN";
        s.nextFinish = 0;
      } else {
        s.retryAt = now + 2000;
      }

      return false;
    }

    const d = durations(s.host);

    const finish =
      now +
      Math.max(d.H, d.G, d.W) +
      cfg.launchLead;

    const pool = allocationPool(budget);

    // Stage 1: reduce security first.

    if (
      t.securityDelta >
      cfg.prepSecurityTolerance
    ) {
      const weak = allocateWeaken(
        pool,
        t.securityDelta,
        true
      );

      if (!weak) {
        s.retryAt = now + 250;
        return false;
      }

      return launch(
        s,

        weak.map(w => ({
          ...w,
          phase: 0
        })),

        finish,
        d,
        true
      );
    }

    // Stage 2: restore money with a
    // compensating weaken.

    const growers = [...pool]
      .sort(
        (a, b) =>
          b.cores - a.cores ||
          b.free - a.free
      );

    for (const grower of growers) {
      let need = prepGrowThreads(
        t,
        grower.cores
      );

      const available = Math.floor(
        grower.free / ram.G
      );

      if (!Number.isFinite(need)) {
        need = available;
      }

      let threads = Math.min(
        available,
        need
      );

      while (threads >= 1) {
        const local = pool.map(
          w => ({ ...w })
        );

        if (!allocate(
          local,
          grower.host,
          "G",
          threads
        )) {
          break;
        }

        const weak = allocateWeaken(
          local,

          ns.growthAnalyzeSecurity(
            threads
          )
        );

        if (weak) {
          return launch(
            s,

            [
              {
                host: grower.host,
                k: "G",
                phase: 0,
                threads
              },

              ...weak.map(w => ({
                ...w,
                phase: 1
              }))
            ],

            finish,
            d,
            true
          );
        }

        if (threads === 1) break;

        threads = Math.max(
          1,
          Math.floor(threads * 0.75)
        );
      }
    }

    s.retryAt = now + 250;

    return false;
  }

  // --------------------------------------------------
  // Recovery
  // --------------------------------------------------

  function markFailure(s, b, reason) {
    if (b.failed) return;

    b.failed = true;

    stats.failed++;
    s.failed++;

    s.lastError = reason;

    stats.lastError =
      `${s.host}: ${reason}`;

    s.mode = "DRAIN";
  }

  function recover(s) {
    if (s.active.length) return;

    if (!s.wanted) {
      targets.delete(s.host);
      return;
    }

    stats.recoveries++;

    s.mode = "PREP";
    s.nextFinish = 0;
    s.retryAt = Date.now() + gap;
  }

  // --------------------------------------------------
  // Completion reconciliation
  // --------------------------------------------------

  function reconcile(now) {
    for (const s of targets.values()) {
      const remaining = [];

      for (const b of s.active) {
        // Avoid thousands of unnecessary
        // PID checks before completion is due.

        if (
          now <
          b.firstFinish - gap
        ) {
          remaining.push(b);
          continue;
        }

        let running = false;

        for (const op of b.ops) {
          if (op.done) continue;

          if (
            now <
            op.finish - gap / 2
          ) {
            running = true;
            continue;
          }

          if (ns.isRunning(op.pid)) {
            if (
              now >
              op.finish +
                cfg.completionGrace
            ) {
              ns.kill(op.pid);

              op.done = true;

              stats.lateExit++;

              markFailure(
                s,
                b,
                `late ${op.k}`
              );
            } else {
              running = true;
            }
          } else {
            op.done = true;

            if (
              now <
              op.finish - gap / 2
            ) {
              stats.earlyExit++;

              markFailure(
                s,
                b,
                `early ${op.k}`
              );
            }
          }
        }

        if (
          running ||
          b.ops.some(op => !op.done)
        ) {
          remaining.push(b);
          continue;
        }

        activeCount--;

        s.currentRam = Math.max(
          0,
          s.currentRam - b.ram
        );

        if (!b.prep && !b.failed) {
          stats.completed++;
          s.completed++;

          // Verify state only when the
          // final weaken has completed and
          // the next hack has not yet landed.

          const next = s.active.find(
            x =>
              !x.prep &&
              x.firstFinish > b.finish
          );

          const nextHack =
            next?.firstFinish ?? Infinity;

          if (
            now >= b.finish &&
            now < nextHack
          ) {
            const t = readTarget(s.host);

            if (
              t.moneyRatio <
              cfg.recoveryMoneyRatio
            ) {
              stats.moneyDrift++;

              markFailure(
                s,
                b,
                `money ${
                  (t.moneyRatio * 100)
                    .toFixed(2)
                }%`
              );
            }

            if (
              t.securityDelta >
              cfg.recoverySecurityTolerance
            ) {
              stats.securityDrift++;

              markFailure(
                s,
                b,
                `security +${
                  t.securityDelta.toFixed(3)
                }`
              );
            }
          }
        }
      }

      s.active = remaining;

      if (
        s.mode === "DRAIN" &&
        s.active.length === 0
      ) {
        recover(s);
      }

      // When no batches are active,
      // verify the target independently.

      if (
        s.mode === "RUN" &&
        s.active.length === 0
      ) {
        const t = readTarget(s.host);

        if (!isHealthy(t)) {
          s.mode = "PREP";
          s.nextFinish = 0;
        }
      }
    }
  }

  // --------------------------------------------------
  // Scheduler
  // --------------------------------------------------

  function schedule(now) {
    let launched = 0;

    const ready = [...targets.values()]
      .filter(s =>
        s.mode === "RUN" &&
        s.wanted
      )
      .sort((a, b) => {
        // Prefer profitable targets while
        // allowing smaller pipelines to fill
        // otherwise-unused capacity.

        const weight = s =>
          s.score /
          Math.sqrt(
            1 + s.active.length
          );

        return weight(b) - weight(a);
      });

    let progress = true;

    while (
      progress &&
      launched <
        cfg.maxLaunchesPerTick &&
      activeCount <
        cfg.maxActiveBatches &&
      totalFree >=
        Math.min(ram.H, ram.G, ram.W)
    ) {
      progress = false;

      for (const s of ready) {
        if (
          launched >=
            cfg.maxLaunchesPerTick ||
          activeCount >=
            cfg.maxActiveBatches
        ) {
          break;
        }

        if (admit(s, Date.now())) {
          launched++;
          progress = true;
        }
      }
    }

    // Prepare additional targets using
    // remaining RAM.

    const prepping = [...targets.values()]
      .filter(s =>
        s.wanted &&
        s.mode === "PREP"
      )
      .sort(
        (a, b) => b.score - a.score
      );

    const busyPrep = prepping.filter(
      s => s.active.length > 0
    ).length;

    // Use spare capacity to prepare more targets concurrently. Fall back to
    // the smaller limit as RAM approaches the requested utilization.
    const prepLimit = utilization < cfg.targetUtilization
      ? cfg.maxIdlePrepTargets
      : cfg.maxPrepTargets;

    let availablePrep = Math.max(
      0,
      prepLimit - busyPrep
    );

    for (const s of prepping) {
      if (
        availablePrep <= 0 ||
        activeCount >=
          cfg.maxActiveBatches
      ) {
        break;
      }

      if (s.active.length) continue;

      const waiting = prepping.filter(
        target => target.active.length === 0 && Date.now() >= target.retryAt
      ).length;
      const budget = totalFree / Math.max(1, Math.min(availablePrep, waiting));

      if (
        budget <
        Math.min(ram.G, ram.W)
      ) {
        break;
      }

      if (
        prepare(
          s,
          Date.now(),
          budget
        )
      ) {
        availablePrep--;
        launched++;
      }
    }

    return launched;
  }

  // --------------------------------------------------
  // Status display
  // --------------------------------------------------

  function formatMoney(n) {
    return `$${ns.format.number(n)}`;
  }

  function formatRam(n) {
    return ns.format.ram(n);
  }

  function heartbeat(now) {
    const elapsed =
      (now - lastRateTime) / 1000;

    if (elapsed > 0) {
      batchRate =
        (
          stats.completed -
          lastCompleted
        ) / elapsed;
    }

    lastCompleted = stats.completed;
    lastRateTime = now;

    let running = 0;
    let preparing = 0;
    let draining = 0;
    let ownedRam = 0;

    estimatedRate = 0;

    for (const s of targets.values()) {
      if (s.mode === "RUN") running++;
      if (s.mode === "PREP") preparing++;
      if (s.mode === "DRAIN") draining++;

      ownedRam += s.currentRam;

      for (const b of s.active) {
        if (b.prep || !b.plan) continue;

        estimatedRate +=
          b.plan.income *
          1000 /
          Math.max(
            1,
            b.plan.residence
          );
      }
    }

    const physicalUsed = workers.reduce(
      (sum, w) =>
        sum +
        ns.getServerUsedRam(w.host),
      0
    );

    const physicalRam = workers.reduce(
      (sum, w) =>
        sum + w.maxRam,
      0
    );

    const physicalUtil =
      physicalRam > 0
        ? physicalUsed /
          physicalRam * 100
        : 0;

    ns.clearLog();

    ns.print(
      "JIT HWGW | HYBRID BATCHER"
    );

    ns.print(
      "----------------------------------------"
    );

    ns.print(
      `Workers:      ${workers.length}`
    );

    ns.print(
      `Physical RAM: ${formatRam(physicalRam)}`
    );

    ns.print(
      `Usable RAM:   ${formatRam(totalCapacity)}`
    );

    ns.print(
      `Used RAM:     ${formatRam(physicalUsed)}`
    );

    ns.print(
      `Batch RAM:    ${formatRam(ownedRam)}`
    );

    ns.print(
      `Free RAM:     ${formatRam(totalFree)}`
    );

    ns.print(
      `Utilization:  ${physicalUtil.toFixed(2)}%`
    );

    ns.print(
      "----------------------------------------"
    );

    ns.print(
      `Targets: ${targets.size} ` +
      `RUN=${running} ` +
      `PREP=${preparing} ` +
      `DRAIN=${draining}`
    );

    ns.print(
      `Active: ${activeCount}/` +
      `${cfg.maxActiveBatches} ` +
      `Spacing: ${gap}ms`
    );

    const readyTargets = [...targets.values()].filter(s => s.wanted && s.mode === "RUN");
    const slotWaiting = readyTargets.filter(s => {
      const d = durations(s.host);
      const earliest = now + Math.max(d.H, d.G, d.W) + cfg.launchLead;
      return s.nextFinish - earliest > Math.max(interval, 500);
    }).length;
    const busyPrep = [...targets.values()].filter(s => s.wanted && s.mode === "PREP" && s.active.length > 0).length;
    const prepLimit = utilization < cfg.targetUtilization ? cfg.maxIdlePrepTargets : cfg.maxPrepTargets;
    ns.print(`Schedule: slot-wait=${slotWaiting}/${readyTargets.length} prep-active=${busyPrep}/${prepLimit} batch-interval=${interval}ms`);

    ns.print(
      `Launched: ${stats.launched} ` +
      `Completed: ${stats.completed} ` +
      `Failed: ${stats.failed}`
    );

    ns.print(
      `Batch rate: ${batchRate.toFixed(2)}/s`
    );

    ns.print(
      `Est. income: ${formatMoney(estimatedRate)}/s`
    );

    ns.print(
      `Prep waves: ${stats.prepWaves} ` +
      `Recoveries: ${stats.recoveries}`
    );

    ns.print(
      "----------------------------------------"
    );

    ns.print(
      `Exec failures: ${stats.execFailure} ` +
      `Deadlines: ${stats.deadline}`
    );

    ns.print(
      `Early exits: ${stats.earlyExit} ` +
      `Late exits: ${stats.lateExit}`
    );

    ns.print(
      `Money drift: ${stats.moneyDrift} ` +
      `Security drift: ${stats.securityDrift}`
    );

    ns.print(
      `Allocation misses: ${stats.noRam}`
    );

    ns.print(
      `Max launch time: ${stats.maxLaunchMs}ms`
    );

    if (stats.lastError) {
      ns.print(
        `Last fault: ${stats.lastError}`
      );
    }

    ns.print(
      "----------------------------------------"
    );

    const largestWorkers = [...workers]
      .sort(
        (a, b) => b.maxRam - a.maxRam
      )
      .slice(0, 5);

    for (const w of largestWorkers) {
      const used =
        ns.getServerUsedRam(w.host);

      const pct =
        used / w.maxRam * 100;

      ns.print(
        `${w.host.padEnd(18)} ` +
        `${pct.toFixed(1).padStart(5)}% ` +
        `${formatRam(used)}/` +
        `${formatRam(w.maxRam)}`
      );
    }

    ns.print(
      "----------------------------------------"
    );

    const sorted = [...targets.values()]
      .sort(
        (a, b) =>
          b.currentRam - a.currentRam ||
          b.score - a.score
      );

    for (const s of sorted.slice(0, 25)) {
      const t = readTarget(s.host);

      ns.print(
        `${s.host.padEnd(18)} ` +
        `${s.mode.padEnd(5)} ` +

        `m=${
          (t.moneyRatio * 100)
            .toFixed(1)
            .padStart(5)
        }% ` +

        `s=+${
          t.securityDelta
            .toFixed(2)
        } ` +

        `h=${
          (s.fraction * 100)
            .toFixed(1)
        }% ` +

        `b=${s.active.length} ` +
        `ram=${formatRam(s.currentRam)} ` +
        `ok=${s.completed} ` +
        `err=${s.failed}`
      );
    }
  }

  // --------------------------------------------------
  // Main loop
  // --------------------------------------------------

  discover();
  selectTargets();

  lastDiscovery = Date.now();
  lastReplan = Date.now();

  while (true) {
    const now = Date.now();

    reconcile(now);

    if (
      now - lastDiscovery >=
      cfg.discoveryInterval
    ) {
      discover();
      lastDiscovery = now;
    }

    if (
      now - lastReplan >=
      cfg.replanInterval
    ) {
      selectTargets();
      lastReplan = now;
    }

    refreshRam();

    const launched = schedule(now);

    if (
      now - lastHeartbeat >=
      cfg.heartbeatInterval
    ) {
      lastHeartbeat = now;

      heartbeat(now);
    }

    await ns.sleep(
      launched > 0
        ? cfg.busySleep
        : cfg.idleSleep
    );
  }
}
