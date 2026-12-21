/** @param {NS} ns **/
export async function main(ns) {
  ns.disableLog("ALL");
  ns.clearLog();

  const flags = ns.flags([
    ["script", ""],
    ["no-tail", false],
    ["debug", false],
  ]);

  const scriptName = ns.getScriptName();
  const directory = scriptName.slice(0, scriptName.lastIndexOf("/") + 1);
  const targetScript = String(flags.script || `${directory}stonks.js`);
  const noTail = Boolean(flags["no-tail"]);
  const debug = Boolean(flags.debug);

  if (!noTail) {
    try {
      ns.ui.openTail();
      ns.ui.resizeTail(760, 420);
    } catch {}
  }

  await liquidate(ns, targetScript, debug);
}

/** Stop the trader and sell all positions. Returns true only on verified success. */
export async function liquidate(ns, targetScript = "stonks.js", debug = false) {

  ns.print("=== liquidate.js ===");
  ns.tprint(`liquidate.js: stopping ${targetScript} and liquidating stock positions`);

  let servers;
  try {
    servers = scanAllServers(ns);
  } catch (e) {
    ns.tprint(`ERROR: Cannot scan network; liquidation aborted: ${String(e)}`);
    return false;
  }

  const stopped = killScriptEverywhere(ns, servers, targetScript, debug);
  const killed = stopped.killed;
  ns.print(`Killed ${killed} running ${targetScript} process(es).`);
  ns.tprint(`Killed ${killed} running ${targetScript} process(es).`);

  // Give killed scripts a moment to exit so they cannot immediately rebuy.
  await ns.sleep(250);

  for (const host of servers) {
    try {
      if (ns.ps(host).some(proc => proc.filename === targetScript)) {
        stopped.errors.push(`${targetScript} is still running on ${host}`);
      }
    } catch (e) {
      stopped.errors.push(`Cannot verify processes on ${host}: ${String(e)}`);
    }
  }
  if (stopped.errors.length) {
    for (const error of stopped.errors) ns.tprint(`ERROR: ${error}`);
    ns.tprint("Liquidation aborted because the trader could not be verified stopped.");
    return false;
  }

  const result = liquidateStocks(ns, debug);

  ns.print("");
  ns.print("=== Liquidation Summary ===");
  ns.print(`Long positions sold:   ${result.longCount}`);
  ns.print(`Short positions sold:  ${result.shortCount}`);
  ns.print(`Gross returned:        ${money(result.grossReturned)}`);
  ns.print(`Cash now:              ${money(ns.getServerMoneyAvailable("home"))}`);

  for (const error of result.errors) ns.tprint(`ERROR: ${error}`);
  const status = result.errors.length ? "Liquidation incomplete" : "Liquidation complete";
  ns.tprint(`${status}. Sold ${result.longCount} long(s), covered ${result.shortCount} short(s), gross returned ${money(result.grossReturned)}.`);
  return result.errors.length === 0;
}

function scanAllServers(ns) {
  const seen = new Set(["home"]);
  const stack = ["home"];

  while (stack.length > 0) {
    const host = stack.pop();

    for (const next of ns.scan(host)) {
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(next);
    }
  }

  return [...seen];
}

function killScriptEverywhere(ns, servers, targetScript, debug) {
  let killed = 0;
  const errors = [];

  for (const host of servers) {
    let processes = [];

    try {
      processes = ns.ps(host);
    } catch (e) {
      errors.push(`Cannot inspect processes on ${host}: ${String(e)}`);
      continue;
    }

    for (const proc of processes) {
      if (proc.filename !== targetScript) continue;

      try {
        const ok = ns.kill(proc.pid);
        if (ok) {
          killed++;
          ns.print(`Killed ${proc.filename} on ${host} args=[${proc.args.join(", ")}]`);
        } else if (ns.isRunning(proc.pid)) errors.push(`Could not stop ${proc.filename} on ${host} (PID ${proc.pid})`);
      } catch (e) {
        errors.push(`Cannot stop ${proc.filename} on ${host}: ${String(e)}`);
      }
    }
  }

  return { killed, errors };
}

function liquidateStocks(ns, debug) {
  const S = ns.stock;

  const result = {
    longCount: 0,
    shortCount: 0,
    grossReturned: 0,
    errors: [],
  };

  let symbols = [];

  try {
    symbols = S.getSymbols();
  } catch (e) {
    result.errors.push(`Could not read stock symbols. Do you have stock market API access? ${String(e)}`);
    return result;
  }

  for (const sym of symbols) {
    let pos;

    try {
      pos = S.getPosition(sym);
    } catch (e) {
      result.errors.push(`Cannot read position for ${sym}: ${String(e)}`);
      continue;
    }

    const [longShares, longAvg, shortShares, shortAvg] = pos;

    if (longShares > 0) {
      try {
        const expectedGain = S.getSaleGain(sym, longShares, "L");
        const salePrice = S.sellStock(sym, longShares);

        if (salePrice > 0) {
          const basis = longShares * longAvg;
          const pnl = expectedGain - basis;

          result.longCount++;
          result.grossReturned += expectedGain;

          ns.print(`SELL LONG ${sym.padEnd(6)} shares=${shares(longShares)} price=${money(salePrice)} returned=${money(expectedGain)} pnl=${money(pnl)}`);
        } else {
          result.errors.push(`Sale failed for long ${sym}`);
        }
      } catch (e) {
        result.errors.push(`Cannot sell long ${sym}: ${String(e)}`);
      }
    }

    if (shortShares > 0) {
      try {
        const expectedGain = S.getSaleGain(sym, shortShares, "S");
        const salePrice = S.sellShort(sym, shortShares);

        if (salePrice > 0) {
          result.shortCount++;
          result.grossReturned += expectedGain;

          ns.print(`COVER SHORT ${sym.padEnd(6)} shares=${shares(shortShares)} price=${money(salePrice)} returned=${money(expectedGain)} avg=${money(shortAvg)}`);
        } else {
          result.errors.push(`Cover failed for short ${sym}`);
        }
      } catch (e) {
        result.errors.push(`Cannot cover short ${sym}: ${String(e)}`);
      }
    }

    try {
      const [remainingLong, , remainingShort] = S.getPosition(sym);
      if (remainingLong > 0 || remainingShort > 0) {
        result.errors.push(`${sym} still has ${remainingLong} long and ${remainingShort} short shares`);
      }
    } catch (e) {
      result.errors.push(`Cannot verify position for ${sym}: ${String(e)}`);
    }
  }

  return result;
}

function shares(n) {
  if (!Number.isFinite(n)) return "n/a";
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)}t`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}b`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}m`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(2)}k`;
  return `${Math.floor(n)}`;
}

function money(n) {
  if (!Number.isFinite(n)) return "$n/a";

  const sign = n < 0 ? "-" : "";
  n = Math.abs(n);

  if (n >= 1e18) return `${sign}$${(n / 1e18).toFixed(3)}Q`;
  if (n >= 1e15) return `${sign}$${(n / 1e15).toFixed(3)}q`;
  if (n >= 1e12) return `${sign}$${(n / 1e12).toFixed(3)}t`;
  if (n >= 1e9) return `${sign}$${(n / 1e9).toFixed(3)}b`;
  if (n >= 1e6) return `${sign}$${(n / 1e6).toFixed(3)}m`;
  if (n >= 1e3) return `${sign}$${(n / 1e3).toFixed(3)}k`;
  return `${sign}$${n.toFixed(2)}`;
}
