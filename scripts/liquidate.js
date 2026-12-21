/** @param {NS} ns **/
export async function main(ns) {
  ns.disableLog("ALL");
  ns.clearLog();

  const flags = ns.flags([
    ["script", "stonks.js"],
    ["no-tail", false],
    ["debug", false],
  ]);

  const targetScript = String(flags.script);
  const noTail = Boolean(flags["no-tail"]);
  const debug = Boolean(flags.debug);

  if (!noTail) {
    try {
      ns.ui.openTail();
      ns.ui.resizeTail(760, 420);
    } catch {}
  }

  ns.print("=== liquidate.js ===");
  ns.tprint(`liquidate.js: stopping ${targetScript} and liquidating stock positions`);

  const servers = scanAllServers(ns);

  const killed = killScriptEverywhere(ns, servers, targetScript, debug);
  ns.print(`Killed ${killed} running ${targetScript} process(es).`);
  ns.tprint(`Killed ${killed} running ${targetScript} process(es).`);

  // Give killed scripts a moment to exit so they cannot immediately rebuy.
  await ns.sleep(250);

  const result = liquidateStocks(ns, debug);

  ns.print("");
  ns.print("=== Liquidation Summary ===");
  ns.print(`Long positions sold:   ${result.longCount}`);
  ns.print(`Short positions sold:  ${result.shortCount}`);
  ns.print(`Gross returned:        ${money(result.grossReturned)}`);
  ns.print(`Cash now:              ${money(ns.getServerMoneyAvailable("home"))}`);

  ns.tprint(`Liquidation complete. Sold ${result.longCount} long(s), covered ${result.shortCount} short(s), gross returned ${money(result.grossReturned)}.`);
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

  for (const host of servers) {
    let processes = [];

    try {
      processes = ns.ps(host);
    } catch (e) {
      if (debug) ns.print(`ps failed on ${host}: ${String(e)}`);
      continue;
    }

    for (const proc of processes) {
      if (proc.filename !== targetScript) continue;

      try {
        const ok = ns.kill(proc.filename, host, ...proc.args);
        if (ok) {
          killed++;
          ns.print(`Killed ${proc.filename} on ${host} args=[${proc.args.join(", ")}]`);
        }
      } catch (e) {
        if (debug) ns.print(`kill failed for ${proc.filename} on ${host}: ${String(e)}`);
      }
    }
  }

  return killed;
}

function liquidateStocks(ns, debug) {
  const S = ns.stock;

  const result = {
    longCount: 0,
    shortCount: 0,
    grossReturned: 0,
  };

  let symbols = [];

  try {
    symbols = S.getSymbols();
  } catch (e) {
    ns.tprint(`ERROR: Could not read stock symbols. Do you have stock market API access? ${String(e)}`);
    return result;
  }

  for (const sym of symbols) {
    let pos;

    try {
      pos = S.getPosition(sym);
    } catch (e) {
      if (debug) ns.print(`getPosition failed for ${sym}: ${String(e)}`);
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
        }
      } catch (e) {
        ns.print(`ERROR selling long ${sym}: ${String(e)}`);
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
        }
      } catch (e) {
        ns.print(`ERROR covering short ${sym}: ${String(e)}`);
      }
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
