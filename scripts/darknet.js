// Darknet crawler/spreader for Bitburner 3.x
const STATUS_PORT = 940215;
const STATUS_KIND = "bbrs-darknet-status-v1";
const STATUS_INTERVAL = 15_000;
const STATUS_STALE = 90_000;
const STOP_PORT = 940216;
const STOP_KIND = "bbrs-darknet-stop-v1";

/** @param {NS} ns */
export async function main(ns) {
  ns.disableLog("ALL");
  ns.clearLog();

  const opts = ns.flags([
    ["delay", 250],
    ["summary", 60_000],
    ["retry", 30_000],
    ["tries-per-host", 100],
    ["max-factorios-length", 4],
    ["child-threads", 1],
    ["phish", false],
    ["verbose", false],
    ["tail", false],
    ["child", false],
    ["generation", 0],
  ]);

  for (const name of ["delay", "summary", "retry", "tries-per-host", "max-factorios-length", "child-threads"]) {
    if (!Number.isSafeInteger(Number(opts[name])) || Number(opts[name]) < 1) {
      ns.tprint(`Invalid --${name}: expected a positive integer.`);
      return;
    }
  }

  if (!opts.child || opts.tail) ns.ui.openTail();
  opts.generation = opts.child ? Number(opts.generation) : Date.now();

  function stopRequested() {
    const signal = ns.port.peek(STOP_PORT);
    return signal?.kind === STOP_KIND && signal.time >= opts.generation;
  }
  opts.stopRequested = stopRequested;

  const script = ns.getScriptName();
  const passFile = "/darknet-passwords.txt";

  const state = {
    known: readKnownPasswords(ns, passFile),
    authOk: new Set(),
    authFailAt: new Map(),
    crackPos: new Map(),
    ramAt: new Map(),
    openedCaches: new Set(),
    reports: new Map(),
    lastReport: 0,
    lastSummary: 0,
    stats: {
      loops: 0,
      probes: 0,
      unlocked: 0,
      sessions: 0,
      spread: 0,
      ram: 0,
      caches: 0,
      authAttempts: 0,
      failedHosts: 0,
      phish: 0,
    },
  };

  log(ns, `darknet.js started on ${ns.getHostname()}`);

  while (true) {
    if (stopRequested()) {
      log(ns, "cleanup requested; stopping");
      return;
    }
    state.stats.loops++;

    await localMaintenance(ns, state, opts);

    const neighbors = safeProbe(ns);
    state.stats.probes++;

    for (const host of neighbors) {
      if (stopRequested()) return;
      const details = getDetails(ns, host);
      if (!isUsableNeighbor(details)) continue;

      const authed = await ensureSession(ns, host, details, passFile, state, opts);
      if (stopRequested()) return;
      if (!authed) continue;

      await freeNeighborRam(ns, host, state, opts);
      if (stopRequested()) return;
      await spread(ns, host, script, passFile, state, opts);
    }

    publishStatus(ns, state, opts);
    if (!opts.child) collectStatus(ns, state);
    printSummary(ns, state, opts);

    try {
      await ns.dnet.nextMutation();
    } catch {
      await ns.sleep(Number(opts.delay));
    }
  }
}

async function localMaintenance(ns, state, opts) {
  await openLocalCaches(ns, state);
  if (opts.phish) await phishing(ns, state);

  try {
    const here = ns.getHostname();
    if (ns.dnet.isDarknetServer(here)) {
      const details = getDetails(ns);
      if (details?.isOnline && Number(details.blockedRam ?? 0) > 0) {
        await ns.dnet.memoryReallocation();
        state.stats.ram++;
        log(ns, `ram-local: ${here}`);
      }
    }
  } catch {}
}

function safeProbe(ns) {
  try {
    return ns.dnet.probe();
  } catch {
    return [];
  }
}

function getDetails(ns, host) {
  try {
    return host ? ns.dnet.getServerDetails(host) : ns.dnet.getServerDetails();
  } catch {
    return null;
  }
}

function isUsableNeighbor(details) {
  return Boolean(details?.isOnline && details?.isConnectedToCurrentServer);
}

async function ensureSession(ns, host, details, passFile, state, opts) {
  if (details.hasSession) {
    state.authOk.add(host);
    return true;
  }

  if (state.authOk.has(host)) {
    const refreshed = getDetails(ns, host);
    if (refreshed?.hasSession) return true;
    state.authOk.delete(host);
  }

  const known = state.known[host]?.password;
  if (known !== undefined && tryConnect(ns, host, known)) {
    state.authOk.add(host);
    state.stats.sessions++;
    vlog(ns, opts, `session: ${host} saved-pass`);
    return true;
  }

  const now = Date.now();
  const lastFail = state.authFailAt.get(host) ?? 0;
  if (now - lastFail < Number(opts.retry)) return false;

  const result = await crackHost(ns, host, details, state, opts);
  if (result.ok) {
    rememberPassword(ns, passFile, state, host, result.password, details);
    state.authOk.add(host);
    state.authFailAt.delete(host);
    state.stats.unlocked++;
    log(ns, `unlocked: ${host} model=${details.modelId}`);
    return true;
  }

  state.authFailAt.set(host, now);
  state.stats.failedHosts++;
  if (result.tried > 0) {
    vlog(ns, opts, `locked: ${host} model=${details.modelId} tried=${result.tried}`);
  }
  return false;
}

function tryConnect(ns, host, password) {
  try {
    return ns.dnet.connectToSession(host, password)?.success === true;
  } catch {
    return false;
  }
}

async function crackHost(ns, host, details, state, opts) {
  const model = String(details?.modelId ?? "");
  const maxTries = Number(opts["tries-per-host"]);
  let tried = 0;

  if (await tryAuth(ns, host, "")) {
    return { ok: true, password: "", tried: 1 };
  }
  tried++;

  if (model === "CloudBlare(tm)") {
    const pass = solveCloudBlare(details);
    if (pass !== null) {
      const ok = await tryAuth(ns, host, pass);
      tried++;
      if (ok) return { ok: true, password: pass, tried };
    }
    return { ok: false, password: "", tried };
  }

  if (model === "Factori-OS") {
    const length = Number(details.passwordLength ?? 0);
    const maxLen = Number(opts["max-factorios-length"]);
    if (!length || length < 1 || length > maxLen) return { ok: false, password: "", tried };

    const key = crackKey(host, details);
    const start = state.crackPos.get(key) ?? 0;
    const end = Math.min(10 ** length, start + maxTries);

    for (let i = start; i < end; i++) {
      if (opts.stopRequested()) return { ok: false, password: "", tried };
      const pass = String(i).padStart(length, "0");
      const ok = await tryAuth(ns, host, pass);
      tried++;
      state.stats.authAttempts++;

      if (ok) {
        state.crackPos.delete(key);
        return { ok: true, password: pass, tried };
      }
      await ns.sleep(1);
    }

    if (end >= 10 ** length) state.crackPos.delete(key);
    else state.crackPos.set(key, end);
  }

  return { ok: false, password: "", tried };
}

async function tryAuth(ns, host, password) {
  try {
    return (await ns.dnet.authenticate(host, password))?.success === true;
  } catch {
    return false;
  }
}

function solveCloudBlare(details) {
  const data = String(details?.data ?? "");
  let digits = data.replace(/\D/g, "");
  if (!digits) return null;

  const length = Number(details?.passwordLength ?? 0);
  if (length > 0 && digits.length > length) digits = digits.slice(-length);
  return digits;
}

function crackKey(host, details) {
  return [
    host,
    details?.modelId ?? "",
    details?.passwordLength ?? "",
    details?.passwordFormat ?? "",
    details?.passwordHint ?? "",
    details?.data ?? "",
  ].join("|");
}

async function spread(ns, host, script, passFile, state, opts) {
  if (isRunning(ns, host, script)) return;

  const files = [script];
  if (ns.fileExists(passFile, ns.getHostname())) files.push(passFile);

  try {
    if (!ns.scp(files, host)) {
      vlog(ns, opts, `copy-failed: ${host}`);
      return;
    }
  } catch {
    return;
  }

  try {
    const args = [
      "--child",
      "--generation", Number(opts.generation),
      "--delay", Number(opts.delay),
      "--summary", Number(opts.summary),
      "--retry", Number(opts.retry),
      "--tries-per-host", Number(opts["tries-per-host"]),
      "--max-factorios-length", Number(opts["max-factorios-length"]),
      "--child-threads", Number(opts["child-threads"]),
    ];
    if (opts.phish) args.push("--phish");
    if (opts.verbose) args.push("--verbose");

    const pid = ns.exec(
      script,
      host,
      { threads: Number(opts["child-threads"]), preventDuplicates: true },
      ...args,
    );

    if (pid > 0) {
      state.stats.spread++;
      log(ns, `spread: ${host} pid=${pid}`);
    }
  } catch {}
}

function isRunning(ns, host, script) {
  try {
    return ns.ps(host).some((p) => p.filename === script);
  } catch {
    return false;
  }
}

async function freeNeighborRam(ns, host, state, opts) {
  const now = Date.now();
  const last = state.ramAt.get(host) ?? 0;
  if (now - last < 10_000) return;

  let blocked = 0;
  try {
    const details = getDetails(ns, host);
    blocked = Number(details?.blockedRam ?? ns.dnet.getBlockedRam(host) ?? 0);
  } catch {
    return;
  }

  if (blocked <= 0) {
    state.ramAt.set(host, now);
    return;
  }

  try {
    const result = await ns.dnet.memoryReallocation(host);
    state.ramAt.set(host, now);
    if (result?.success !== false) {
      state.stats.ram++;
      log(ns, `ram: ${host} blocked=${fmtRam(ns, blocked)}`);
    } else {
      vlog(ns, opts, `ram-failed: ${host} ${result?.message ?? ""}`);
    }
  } catch {
    state.ramAt.set(host, now);
  }
}

async function openLocalCaches(ns, state) {
  let files = [];
  try {
    files = ns.ls(ns.getHostname(), ".cache");
  } catch {
    return;
  }

  for (const file of files) {
    if (state.openedCaches.has(file)) continue;
    try {
      const res = ns.dnet.openCache(file, true);
      if (res?.success !== false) {
        state.openedCaches.add(file);
        state.stats.caches++;
        log(ns, `cache: ${file}`);
      }
    } catch {}
    await ns.sleep(1);
  }
}

async function phishing(ns, state) {
  try {
    const host = ns.getHostname();
    if (!ns.dnet.isDarknetServer(host)) return;
    const res = await ns.dnet.phishingAttack();
    if (res?.success !== false) state.stats.phish++;
  } catch {}
}

function readKnownPasswords(ns, passFile) {
  try {
    if (!ns.fileExists(passFile, ns.getHostname())) return {};
    const raw = ns.read(passFile).trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function rememberPassword(ns, passFile, state, host, password, details) {
  state.known[host] = {
    password,
    modelId: details?.modelId ?? "",
    length: details?.passwordLength ?? 0,
    format: details?.passwordFormat ?? "",
    data: details?.data ?? "",
    learnedAt: Date.now(),
  };

  try {
    ns.write(passFile, JSON.stringify(state.known, null, 2), "w");
  } catch {}
}

function printSummary(ns, state, opts) {
  const now = Date.now();
  if (now - state.lastSummary < Number(opts.summary)) return;
  state.lastSummary = now;

  ns.print(
    [
      "summary",
      `host=${ns.getHostname()}`,
      `loops=${state.stats.loops}`,
      `known=${Object.keys(state.known).length}`,
      `sessions=${state.authOk.size}`,
      `unlocked=${state.stats.unlocked}`,
      `spread=${state.stats.spread}`,
      `ram=${state.stats.ram}`,
      `caches=${state.stats.caches}`,
      `authAttempts=${state.stats.authAttempts}`,
      `failedHosts=${state.authFailAt.size}`,
    ].join(" | "),
  );

  if (!opts.child) {
    const active = [...state.reports.values()].filter(report => now - report.time <= STATUS_STALE);
    const totals = { unlocked: 0, spread: 0, ram: 0, caches: 0, authAttempts: 0, failedHosts: 0 };
    for (const report of active) {
      for (const key of Object.keys(totals)) totals[key] += report.stats[key] || 0;
    }
    ns.print(`network | reporting=${active.length} | unlocked=${totals.unlocked} | spread=${totals.spread} | ram=${totals.ram} | caches=${totals.caches} | authAttempts=${totals.authAttempts} | failedHosts=${totals.failedHosts} (active instance totals)`);
    for (const report of active) {
      ns.print(`  ${report.host} pid=${report.pid} loops=${report.stats.loops} unlocked=${report.stats.unlocked} spread=${report.stats.spread} caches=${report.stats.caches} failures=${report.stats.failedHosts} age=${Math.floor((now - report.time) / 1000)}s`);
    }
  }
}

function publishStatus(ns, state, opts) {
  const now = Date.now();
  if (now - state.lastReport < STATUS_INTERVAL) return;
  state.lastReport = now;
  const report = { kind: STATUS_KIND, host: ns.getHostname(), pid: ns.pid, time: now, stats: { ...state.stats } };
  if (opts.child) ns.port.tryWrite(STATUS_PORT, report);
  else state.reports.set(`${report.host}:${report.pid}`, report);
}

function collectStatus(ns, state) {
  while (!ns.port.isEmpty(STATUS_PORT)) {
    const report = ns.port.peek(STATUS_PORT);
    if (!report || report.kind !== STATUS_KIND) {
      ns.print(`WARNING: status port ${STATUS_PORT} is in use by another script.`);
      break;
    }
    ns.port.read(STATUS_PORT);
    if (typeof report.host === "string" && Number.isFinite(report.pid) && Number.isFinite(report.time) && report.stats) {
      state.reports.set(`${report.host}:${report.pid}`, report);
    }
  }
  const now = Date.now();
  for (const [key, report] of state.reports) {
    if (now - report.time > STATUS_STALE) state.reports.delete(key);
  }
}

function fmtRam(ns, ram) {
  try {
    return ns.format.ram(ram);
  } catch {
    return `${ram}GB`;
  }
}

function log(ns, msg) {
  ns.print(`[${new Date().toLocaleTimeString()}] ${msg}`);
}

function vlog(ns, opts, msg) {
  if (opts.verbose) log(ns, msg);
}

export function autocomplete() {
  return [
    "--tail", "--verbose", "--phish", "--delay", "250", "--summary", "60000",
    "--retry", "30000", "--tries-per-host", "100", "--max-factorios-length", "4",
    "--child-threads", "1",
  ];
}
