// Stock trader for Bitburner 3.x

/** @param {NS} ns */
export async function main(ns) {
  ns.disableLog("ALL");
  ns.clearLog();

  const flags = ns.flags([
    ["mode", "normal"],

    ["reserve", -1],
    ["max-portfolio", -1],
    ["max-per-stock", -1],
    ["buy", -1],
    ["sell", -1],
    ["strong-buy", -1],
    ["weak-sell", -1],

    ["shorts", false],
    ["short-buy", -1],
    ["short-sell", -1],

    ["min-trade", -1],
    ["min-shares", 10],
    ["max-buy-per-cycle", -1],

    ["rotate", true],
    ["take-profit", false],
    ["take-profit-pct", 0.35],
    ["stop-loss", true],
    ["stop-loss-pct", 0.08],

    ["top-up", true],
    ["top-up-buy", -1],
    ["underinvested-threshold", -1],
    ["underinvested-buy-bonus", -1],
    ["underinvested-cycle-bonus", -1],
    ["capacity-deploy", true],
    ["capacity-buy", -1],
    ["capacity-cycle-bonus", -1],

    ["cycle-ms", 6000],
    ["auto-upgrade", true],
    ["liquidate", false],
    ["no-tail", false],
    ["debug", false],

    ["show-watch", false],
    ["show-trades", false],
    ["show-diagnostics", true],
    ["max-positions", 12],
    ["max-watch", 6],
    ["max-trades", 4],
    ["positions-sort", "value"],
    ["min-position-value", 0],
  ]);

  const mode = String(flags.mode).toLowerCase();
  const preset = getPreset(mode);

  const CFG = {
    mode,
    reserve: pickNum(flags.reserve, preset.reserve),
    maxPortfolio: clamp(pickNum(flags["max-portfolio"], preset.maxPortfolio), 0.01, 1),
    maxPerStock: clamp(pickNum(flags["max-per-stock"], preset.maxPerStock), 0.01, 1),

    buy: clamp(pickNum(flags.buy, preset.buy), 0.501, 0.999),
    sell: clamp(pickNum(flags.sell, preset.sell), 0.501, 0.999),
    strongBuy: clamp(pickNum(flags["strong-buy"], preset.strongBuy), 0.501, 0.999),
    weakSell: clamp(pickNum(flags["weak-sell"], preset.weakSell), 0.501, 0.999),

    shorts: Boolean(flags.shorts),
    shortBuy: clamp(pickNum(flags["short-buy"], preset.shortBuy), 0.001, 0.499),
    shortSell: clamp(pickNum(flags["short-sell"], preset.shortSell), 0.001, 0.499),

    minTrade: Math.max(0, pickNum(flags["min-trade"], preset.minTrade)),
    minShares: Math.max(1, Math.floor(Number(flags["min-shares"]))),
    maxBuyPerCycle: clamp(pickNum(flags["max-buy-per-cycle"], preset.maxBuyPerCycle), 0.01, 1),

    rotate: Boolean(flags.rotate),
    takeProfit: Boolean(flags["take-profit"]),
    takeProfitPct: Math.max(0, Number(flags["take-profit-pct"])),
    stopLoss: Boolean(flags["stop-loss"]),
    stopLossPct: Math.max(0, Number(flags["stop-loss-pct"])),

    topUp: Boolean(flags["top-up"]),
    topUpBuy: clamp(pickNum(flags["top-up-buy"], preset.topUpBuy), 0.501, 0.999),

    underinvestedThreshold: clamp(pickNum(flags["underinvested-threshold"], preset.underinvestedThreshold), 0.01, 1),
    underinvestedBuyBonus: clamp(pickNum(flags["underinvested-buy-bonus"], preset.underinvestedBuyBonus), 0, 0.20),
    underinvestedCycleBonus: clamp(pickNum(flags["underinvested-cycle-bonus"], preset.underinvestedCycleBonus), 0, 1),

    capacityDeploy: Boolean(flags["capacity-deploy"]),
    capacityBuy: clamp(pickNum(flags["capacity-buy"], preset.capacityBuy), 0.501, 0.999),
    capacityCycleBonus: clamp(pickNum(flags["capacity-cycle-bonus"], preset.capacityCycleBonus), 0, 1),

    cycleMs: Math.max(1000, Number(flags["cycle-ms"])),
    autoUpgrade: Boolean(flags["auto-upgrade"]),
    liquidate: Boolean(flags.liquidate),
    noTail: Boolean(flags["no-tail"]),
    debug: Boolean(flags.debug),

    showWatch: Boolean(flags["show-watch"]),
    showTrades: Boolean(flags["show-trades"]),
    showDiagnostics: Boolean(flags["show-diagnostics"]),
    maxPositions: Math.max(3, Math.floor(Number(flags["max-positions"]))),
    maxWatch: Math.max(1, Math.floor(Number(flags["max-watch"]))),
    maxTrades: Math.max(1, Math.floor(Number(flags["max-trades"]))),

    positionsSort: normalizeSort(flags["positions-sort"]),
    minPositionValue: Math.max(0, Number(flags["min-position-value"])),
  };

  if (!CFG.noTail) {
    try {
      ns.ui.openTail();
      ns.ui.resizeTail(1040, 680);
    } catch {}
  }

  const S = ns.stock;
  if (CFG.autoUpgrade) tryBuyAccess(ns);

  if (!safe(() => S.hasTixApiAccess(), false)) {
    ns.tprint("ERROR: No TIX API access.");
    return;
  }

  if (!safe(() => S.has4SDataTixApi(), false)) {
    ns.tprint("ERROR: No 4S Market Data TIX API access.");
    return;
  }

  const symbols = S.getSymbols();

  if (CFG.liquidate) {
    liquidateAll(ns, symbols, CFG);
    return;
  }

  let rows = symbols.map((sym) => snapshot(ns, sym, CFG)).filter(Boolean);
  let totals = accountTotals(ns, rows, CFG);

  const state = {
    startTime: Date.now(),
    startWealth: totals.wealth,
    realizedPnl: 0,
    realizedWins: 0,
    realizedLosses: 0,
    longBuys: 0,
    longSells: 0,
    shortBuys: 0,
    shortSells: 0,
    lastAction: "starting",
    tradeLog: [],
    diag: emptyDiag(),
  };

  ns.tprint(`stonks-v6.js started. mode=${CFG.mode}, startWealth=${money(state.startWealth)}, shorts=${CFG.shorts}`);

  while (true) {
    try {
      if (CFG.autoUpgrade) tryBuyAccess(ns);

      rows = symbols.map((sym) => snapshot(ns, sym, CFG)).filter(Boolean);
      for (const row of rows) exitPositions(ns, row, CFG, state);

      rows = symbols.map((sym) => snapshot(ns, sym, CFG)).filter(Boolean);
      totals = accountTotals(ns, rows, CFG);
      enterPositions(ns, rows, totals, CFG, state);

      rows = symbols.map((sym) => snapshot(ns, sym, CFG)).filter(Boolean);
      totals = accountTotals(ns, rows, CFG);
      state.diag = buildDiagnostics(ns, rows, totals, CFG);

      printStatus(ns, rows, totals, CFG, state);
    } catch (e) {
      ns.print(`ERROR: ${String(e)}`);
      ns.tprint(`stonks-v6.js ERROR: ${String(e)}`);
      await ns.sleep(CFG.cycleMs);
    }

    await waitForStockTick(ns, CFG.cycleMs);
  }
}

function getPreset(mode) {
  const presets = {
    conservative: {
      reserve: 1e9, maxPortfolio: 0.70, maxPerStock: 0.10,
      buy: 0.585, sell: 0.525, strongBuy: 0.65, weakSell: 0.535,
      shortBuy: 0.415, shortSell: 0.475, minTrade: 2e8, maxBuyPerCycle: 0.15,
      topUpBuy: 0.60, underinvestedThreshold: 0.50, underinvestedBuyBonus: 0.01,
      underinvestedCycleBonus: 0.10, capacityBuy: 0.575, capacityCycleBonus: 0.10,
    },
    normal: {
      reserve: 1e9, maxPortfolio: 0.90, maxPerStock: 0.25,
      buy: 0.555, sell: 0.515, strongBuy: 0.64, weakSell: 0.53,
      shortBuy: 0.445, shortSell: 0.485, minTrade: 1e8, maxBuyPerCycle: 0.50,
      topUpBuy: 0.555, underinvestedThreshold: 0.65, underinvestedBuyBonus: 0.02,
      underinvestedCycleBonus: 0.30, capacityBuy: 0.535, capacityCycleBonus: 0.30,
    },
    aggressive: {
      reserve: 1e9, maxPortfolio: 0.98, maxPerStock: 0.40,
      buy: 0.535, sell: 0.505, strongBuy: 0.61, weakSell: 0.515,
      shortBuy: 0.465, shortSell: 0.495, minTrade: 5e7, maxBuyPerCycle: 0.85,
      topUpBuy: 0.535, underinvestedThreshold: 0.80, underinvestedBuyBonus: 0.025,
      underinvestedCycleBonus: 0.15, capacityBuy: 0.515, capacityCycleBonus: 0.15,
    },
  };
  return presets[mode] || presets.normal;
}

function snapshot(ns, sym, CFG) {
  const S = ns.stock;
  try {
    const [longShares, longAvg, shortShares, shortAvg] = S.getPosition(sym);
    const price = S.getPrice(sym);
    const ask = S.getAskPrice(sym);
    const bid = S.getBidPrice(sym);
    const forecast = S.getForecast(sym);
    const volatility = S.getVolatility(sym);
    const maxShares = S.getMaxShares(sym);

    const longValue = longShares > 0 ? S.getSaleGain(sym, longShares, "L") : 0;
    const shortValue = shortShares > 0 ? S.getSaleGain(sym, shortShares, "S") : 0;
    const longBasis = longShares * longAvg;
    const shortBasis = shortShares * shortAvg;
    const longPnl = longShares > 0 ? longValue - longBasis : 0;
    const shortPnl = shortShares > 0 ? shortValue - shortBasis : 0;
    const longPnlPct = longBasis > 0 ? longPnl / longBasis : 0;
    const shortPnlPct = shortBasis > 0 ? shortPnl / shortBasis : 0;
    const spreadPct = price > 0 ? Math.max(0, ask - bid) / price : 0;

    return {
      sym, price, ask, bid, forecast, volatility, maxShares,
      longShares, longAvg, longValue, longBasis, longPnl, longPnlPct,
      shortShares, shortAvg, shortValue, shortBasis, shortPnl, shortPnlPct,
      spreadPct,
      longScore: (forecast - 0.5) * Math.max(volatility, 1e-6),
      shortScore: (0.5 - forecast) * Math.max(volatility, 1e-6),
    };
  } catch (e) {
    if (CFG.debug) ns.print(`snapshot failed for ${sym}: ${String(e)}`);
    return null;
  }
}

function exitPositions(ns, row, CFG, state) {
  const S = ns.stock;

  if (row.longShares >= CFG.minShares) {
    const forecastBad = row.forecast < CFG.sell;
    const rotateOut = CFG.rotate && row.forecast < CFG.weakSell;
    const stopLoss = CFG.stopLoss && row.longPnlPct <= -CFG.stopLossPct;
    const takeProfit = CFG.takeProfit && row.longPnlPct >= CFG.takeProfitPct && row.forecast < CFG.strongBuy;

    if (forecastBad || rotateOut || stopLoss || takeProfit) {
      const expectedGain = S.getSaleGain(row.sym, row.longShares, "L");
      const salePrice = S.sellStock(row.sym, row.longShares);
      if (salePrice > 0) {
        const pnl = expectedGain - row.longBasis;
        state.realizedPnl += pnl;
        state.longSells++;
        if (pnl >= 0) state.realizedWins++; else state.realizedLosses++;
        const reason = forecastBad ? "forecast" : rotateOut ? "rotate" : stopLoss ? "stop" : "profit";
        recordTrade(state, `SELL LONG ${row.sym} ${shares(row.longShares)} ${money(pnl)} reason=${reason}`);
      }
    }
  }

  if (CFG.shorts && row.shortShares >= CFG.minShares) {
    const forecastBad = row.forecast > CFG.shortSell;
    const rotateOut = CFG.rotate && row.forecast > 1 - CFG.weakSell;
    const stopLoss = CFG.stopLoss && row.shortPnlPct <= -CFG.stopLossPct;
    const takeProfit = CFG.takeProfit && row.shortPnlPct >= CFG.takeProfitPct && row.forecast > 1 - CFG.strongBuy;

    if (forecastBad || rotateOut || stopLoss || takeProfit) {
      const expectedGain = S.getSaleGain(row.sym, row.shortShares, "S");
      const salePrice = S.sellShort(row.sym, row.shortShares);
      if (salePrice > 0) {
        const pnl = expectedGain - row.shortBasis;
        state.realizedPnl += pnl;
        state.shortSells++;
        if (pnl >= 0) state.realizedWins++; else state.realizedLosses++;
        const reason = forecastBad ? "forecast" : rotateOut ? "rotate" : stopLoss ? "stop" : "profit";
        recordTrade(state, `COVER SHORT ${row.sym} ${shares(row.shortShares)} ${money(pnl)} reason=${reason}`);
      }
    }
  }
}

function enterPositions(ns, rows, totals, CFG, state) {
  const S = ns.stock;
  let cashRoom = Math.max(0, ns.getServerMoneyAvailable("home") - CFG.reserve);
  let portfolioRoom = Math.max(0, totals.maxPortfolioValue - totals.stockValue);
  if (cashRoom < CFG.minTrade || portfolioRoom < CFG.minTrade) return;

  const underinvested = totals.stockPct < CFG.maxPortfolio * CFG.underinvestedThreshold;
  const effectiveBuy = underinvested ? Math.max(0.501, CFG.buy - CFG.underinvestedBuyBonus) : CFG.buy;
  const capacityMode = CFG.capacityDeploy && underinvested;
  const openBuyFloor = capacityMode ? Math.min(effectiveBuy, CFG.capacityBuy) : effectiveBuy;
  const topUpFloor = capacityMode ? Math.min(CFG.topUpBuy, CFG.capacityBuy) : CFG.topUpBuy;
  const cycleBonus = (underinvested ? CFG.underinvestedCycleBonus : 0) + (capacityMode ? CFG.capacityCycleBonus : 0);
  const cycleBudget = cashRoom * clamp(CFG.maxBuyPerCycle + cycleBonus, 0.01, 1);

  let spent = 0;
  const candidates = buildCandidates(rows, totals, CFG, openBuyFloor, topUpFloor).sort((a, b) => b.score - a.score);

  for (const c of candidates) {
    cashRoom = Math.max(0, ns.getServerMoneyAvailable("home") - CFG.reserve);
    const remaining = Math.max(0, cycleBudget - spent);
    if (cashRoom < CFG.minTrade || portfolioRoom < CFG.minTrade || remaining < CFG.minTrade) break;

    const budget = Math.min(cashRoom, portfolioRoom, c.room, remaining);
    if (budget < CFG.minTrade) continue;

    const qty = affordableShares(ns, c.sym, c.type, budget, c.maxShares);
    if (qty < CFG.minShares) continue;

    const expectedCost = S.getPurchaseCost(c.sym, qty, c.type);
    if (expectedCost > cashRoom || expectedCost < CFG.minTrade) continue;

    const price = c.type === "L" ? S.buyStock(c.sym, qty) : S.buyShort(c.sym, qty);
    if (price > 0) {
      spent += expectedCost;
      portfolioRoom -= expectedCost;
      if (c.type === "L") state.longBuys++; else state.shortBuys++;
      recordTrade(state, `${c.action} ${c.type === "L" ? "LONG" : "SHORT"} ${c.sym} ${shares(qty)} cost=${money(expectedCost)}`);
    }
  }
}

function buildCandidates(rows, totals, CFG, openBuyFloor, topUpFloor) {
  const out = [];
  for (const row of rows) {
    const heldValue = row.longValue + row.shortValue;
    const room = Math.max(0, totals.investableWealth * CFG.maxPerStock - heldValue);
    if (room < CFG.minTrade) continue;

    const longHeld = row.longShares >= CFG.minShares;
    const shortHeld = row.shortShares >= CFG.minShares;
    const remLong = Math.max(0, row.maxShares - row.longShares);
    const remShort = Math.max(0, row.maxShares - row.shortShares);

    if (!shortHeld && remLong >= CFG.minShares && (row.forecast >= openBuyFloor || (CFG.topUp && longHeld && row.forecast >= topUpFloor))) {
      out.push({
        sym: row.sym, type: "L", action: longHeld ? "ADD" : "OPEN",
        score: scoreSide(row.forecast - 0.5, row.volatility, row.longPnlPct, longHeld),
        room, maxShares: remLong,
      });
    }

    if (CFG.shorts && !longHeld && remShort >= CFG.minShares && row.forecast <= CFG.shortBuy) {
      out.push({
        sym: row.sym, type: "S", action: shortHeld ? "ADD" : "OPEN",
        score: scoreSide(0.5 - row.forecast, row.volatility, row.shortPnlPct, shortHeld),
        room, maxShares: remShort,
      });
    }
  }
  return out;
}

function scoreSide(edge, volatility, pnlPct, isTopUp) {
  const vol = Math.max(volatility, 1e-6);
  const mom = pnlPct > 0 ? Math.min(5e-4, pnlPct * 1e-5) : 0;
  return edge * vol + mom + (isTopUp ? 1e-6 : 0);
}

function buildDiagnostics(ns, rows, totals, CFG) {
  const S = ns.stock;
  const cashRoom = Math.max(0, ns.getServerMoneyAvailable("home") - CFG.reserve);
  const portfolioRoom = Math.max(0, totals.maxPortfolioValue - totals.stockValue);
  const diag = emptyDiag();
  diag.cashRoom = cashRoom;
  diag.portfolioRoom = portfolioRoom;
  diag.stockPct = totals.stockPct;
  diag.underinvested = totals.stockPct < CFG.maxPortfolio * CFG.underinvestedThreshold;

  for (const row of rows) {
    const heldValue = row.longValue + row.shortValue;
    const room = Math.max(0, totals.investableWealth * CFG.maxPerStock - heldValue);
    const longHeld = row.longShares >= CFG.minShares;
    const shortHeld = row.shortShares >= CFG.minShares;
    const remLong = Math.max(0, row.maxShares - row.longShares);
    const remShort = Math.max(0, row.maxShares - row.shortShares);

    if (remLong < CFG.minShares && longHeld) diag.maxedLong++;
    if (remShort < CFG.minShares && shortHeld) diag.maxedShort++;
    if (room < CFG.minTrade) { diag.perStockCapBlocked++; continue; }

    if (!longHeld && !shortHeld) {
      if (row.forecast >= CFG.buy) diag.openLongCandidates++; else diag.forecastBlockedLong++;
      if (CFG.shorts) {
        if (row.forecast <= CFG.shortBuy) diag.openShortCandidates++; else diag.forecastBlockedShort++;
      }
    }
    if (CFG.topUp && longHeld && !shortHeld) {
      if (row.forecast >= CFG.topUpBuy) diag.topUpLongCandidates++;
    }
    if (CFG.topUp && CFG.shorts && shortHeld && !longHeld) {
      if (row.forecast <= CFG.shortBuy) diag.topUpShortCandidates++;
    }

    const capBudget = Math.min(cashRoom, portfolioRoom, room);
    const affLong = remLong > 0 ? affordableShares(ns, row.sym, "L", capBudget, remLong) : 0;
    if (affLong >= CFG.minShares && row.forecast >= Math.min(CFG.buy, CFG.capacityBuy)) {
      diag.estimatedLongCapacity += S.getPurchaseCost(row.sym, affLong, "L");
    }
    if (CFG.shorts) {
      const affShort = remShort > 0 ? affordableShares(ns, row.sym, "S", capBudget, remShort) : 0;
      if (affShort >= CFG.minShares && row.forecast <= CFG.shortBuy) {
        diag.estimatedShortCapacity += S.getPurchaseCost(row.sym, affShort, "S");
      }
    }
  }
  diag.estimatedTotalCapacity = diag.estimatedLongCapacity + diag.estimatedShortCapacity;
  return diag;
}

function emptyDiag() {
  return {
    cashRoom: 0, portfolioRoom: 0, stockPct: 0, underinvested: false,
    openLongCandidates: 0, openShortCandidates: 0, topUpLongCandidates: 0, topUpShortCandidates: 0,
    maxedLong: 0, maxedShort: 0, perStockCapBlocked: 0, forecastBlockedLong: 0, forecastBlockedShort: 0,
    estimatedLongCapacity: 0, estimatedShortCapacity: 0, estimatedTotalCapacity: 0,
  };
}

function affordableShares(ns, sym, type, budget, maxShares) {
  const S = ns.stock;
  let lo = 0;
  let hi = Math.floor(maxShares);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (S.getPurchaseCost(sym, mid, type) <= budget) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function accountTotals(ns, rows, CFG) {
  const cash = ns.getServerMoneyAvailable("home");
  const stockValue = rows.reduce((sum, r) => sum + r.longValue + r.shortValue, 0);
  const unrealizedPnl = rows.reduce((sum, r) => sum + r.longPnl + r.shortPnl, 0);
  const wealth = cash + stockValue;
  const investableWealth = Math.max(0, wealth - CFG.reserve);
  return {
    cash, stockValue, unrealizedPnl, wealth, investableWealth,
    maxPortfolioValue: investableWealth * CFG.maxPortfolio,
    stockPct: wealth > 0 ? stockValue / wealth : 0,
  };
}

function liquidateAll(ns, symbols, CFG) {
  const S = ns.stock;
  let longCount = 0;
  let shortCount = 0;
  let gross = 0;

  for (const sym of symbols) {
    const [longShares, longAvg, shortShares, shortAvg] = S.getPosition(sym);
    if (longShares >= CFG.minShares) {
      const expected = S.getSaleGain(sym, longShares, "L");
      const price = S.sellStock(sym, longShares);
      if (price > 0) {
        longCount++;
        gross += expected;
        ns.tprint(`Sold LONG ${sym}: ${shares(longShares)} pnl=${money(expected - longShares * longAvg)}`);
      }
    }
    if (shortShares >= CFG.minShares) {
      const expected = S.getSaleGain(sym, shortShares, "S");
      const price = S.sellShort(sym, shortShares);
      if (price > 0) {
        shortCount++;
        gross += expected;
        ns.tprint(`Covered SHORT ${sym}: ${shares(shortShares)} pnl=${money(expected - shortShares * shortAvg)}`);
      }
    }
  }
  ns.tprint(`Liquidation complete. longs=${longCount}, shorts=${shortCount}, gross=${money(gross)}`);
}

function tryBuyAccess(ns) {
  const S = ns.stock;
  try { if (!S.hasTixApiAccess()) S.purchaseTixApi(); } catch {}
  try { if (!S.hasWseAccount()) S.purchaseWseAccount(); } catch {}
  try { if (S.hasTixApiAccess() && !S.has4SDataTixApi()) S.purchase4SMarketDataTixApi(); } catch {}
  try { if (S.hasWseAccount() && !S.has4SData()) S.purchase4SMarketData(); } catch {}
}

function printStatus(ns, rows, totals, CFG, state) {
  ns.clearLog();
  const uptime = Date.now() - state.startTime;
  const net = totals.wealth - state.startWealth;
  const totalPnl = state.realizedPnl + totals.unrealizedPnl;
  const closed = state.realizedWins + state.realizedLosses;

  const openAll = rows.filter((r) => r.longShares >= CFG.minShares || r.shortShares >= CFG.minShares);
  const openShown = sortPositions(
    openAll.filter((r) => r.longValue + r.shortValue >= CFG.minPositionValue),
    CFG.positionsSort
  );

  ns.print(`=== stonks-v6.js | ${CFG.mode} | ${ns.format.time(uptime)} ===`);
  ns.print(`Wealth ${money(totals.wealth)}  Net ${money(net)}  Cash ${money(totals.cash)}  Stocks ${money(totals.stockValue)} (${pct(totals.stockPct)})`);
  ns.print(`PnL ${money(totalPnl)} (R:${money(state.realizedPnl)} U:${money(totals.unrealizedPnl)})  W/L ${state.realizedWins}/${state.realizedLosses} (${closed ? pct(state.realizedWins / closed) : "0%"})`);
  ns.print(`Last: ${truncate(state.lastAction, 95)}`);
  ns.print("");
  ns.print("SYM     FRCST    VAL       PNL     PNL%    SHARES");
  for (const r of openShown.slice(0, CFG.maxPositions)) {
    if (r.longShares >= CFG.minShares) {
      ns.print(`${padRight(r.sym, 7)} ${padLeft(pctShort(r.forecast), 6)}  ${padLeft(moneyShort(r.longValue), 9)}  ${padLeft(moneyShort(r.longPnl), 9)}  ${padLeft(pctShort(r.longPnlPct), 7)}  ${padLeft(shares(r.longShares), 8)}`);
    }
    if (r.shortShares >= CFG.minShares) {
      ns.print(`${padRight(r.sym + "S", 7)} ${padLeft(pctShort(r.forecast), 6)}  ${padLeft(moneyShort(r.shortValue), 9)}  ${padLeft(moneyShort(r.shortPnl), 9)}  ${padLeft(pctShort(r.shortPnlPct), 7)}  ${padLeft(shares(r.shortShares), 8)}`);
    }
  }

  if (CFG.showDiagnostics) {
    ns.print("");
    ns.print(`CashRoom ${money(state.diag.cashRoom)}  PortRoom ${money(state.diag.portfolioRoom)}  Cand L/S ${state.diag.openLongCandidates}/${state.diag.openShortCandidates}  Maxed L/S ${state.diag.maxedLong}/${state.diag.maxedShort}`);
  }

  if (CFG.showWatch) {
    const watch = [...rows].filter((r) => r.forecast >= Math.min(CFG.buy, CFG.capacityBuy)).sort((a, b) => b.longScore - a.longScore).slice(0, CFG.maxWatch);
    ns.print("");
    ns.print("WATCH");
    for (const r of watch) ns.print(`${padRight(r.sym, 6)} f=${pctShort(r.forecast)} vol=${pctShort(r.volatility)} spread=${pctShort(r.spreadPct)}`);
  }

  if (CFG.showTrades) {
    ns.print("");
    ns.print("RECENT");
    const recent = state.tradeLog.slice(-CFG.maxTrades);
    if (recent.length === 0) ns.print("(none)"); else for (const line of recent) ns.print(line);
  }
}

function sortPositions(rows, sortMode) {
  const arr = [...rows];
  if (sortMode === "pnl") return arr.sort((a, b) => Math.abs(b.longPnl + b.shortPnl) - Math.abs(a.longPnl + a.shortPnl));
  if (sortMode === "forecast") return arr.sort((a, b) => Math.max(b.forecast, 1 - b.forecast) - Math.max(a.forecast, 1 - a.forecast));
  return arr.sort((a, b) => (b.longValue + b.shortValue) - (a.longValue + a.shortValue));
}

function recordTrade(state, msg) {
  const ts = new Date().toLocaleTimeString();
  state.lastAction = msg;
  state.tradeLog.push(`${ts} ${msg}`);
  if (state.tradeLog.length > 40) state.tradeLog.shift();
}

async function waitForStockTick(ns, fallbackMs) {
  try { await ns.stock.nextUpdate(); } catch { await ns.sleep(fallbackMs); }
}

function safe(fn, fallback) { try { return fn(); } catch { return fallback; } }
function pickNum(v, fallback) { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : fallback; }
function clamp(n, lo, hi) { return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo; }
function normalizeSort(v) { const s = String(v || "value").toLowerCase(); return ["pnl", "forecast", "value"].includes(s) ? s : "value"; }
function truncate(s, maxLen) { s = String(s ?? ""); return s.length <= maxLen ? s : `${s.slice(0, Math.max(0, maxLen - 3))}...`; }
function pct(n) { return Number.isFinite(n) ? `${(n * 100).toFixed(2)}%` : "n/a"; }
function pctShort(n) { return Number.isFinite(n) ? `${(n * 100).toFixed(1)}%` : "n/a"; }
function shares(n) { return Number.isFinite(n) ? nsFormatCompact(n) : "n/a"; }
function money(n) { return Number.isFinite(n) ? `${n < 0 ? "-" : ""}$${Math.abs(n).toExponential(2)}` : "$n/a"; }
function moneyShort(n) {
  if (!Number.isFinite(n)) return "$n/a";
  const sign = n < 0 ? "-" : "";
  const v = Math.abs(n);
  if (v >= 1e15) return `${sign}$${(v / 1e15).toFixed(2)}q`;
  if (v >= 1e12) return `${sign}$${(v / 1e12).toFixed(2)}t`;
  if (v >= 1e9) return `${sign}$${(v / 1e9).toFixed(2)}b`;
  if (v >= 1e6) return `${sign}$${(v / 1e6).toFixed(2)}m`;
  if (v >= 1e3) return `${sign}$${(v / 1e3).toFixed(2)}k`;
  return `${sign}$${v.toFixed(0)}`;
}
function nsFormatCompact(n) {
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)}t`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}b`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}m`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(2)}k`;
  return `${Math.floor(n)}`;
}
function padLeft(s, len) { return String(s).padStart(len, " "); }
function padRight(s, len) { return String(s).padEnd(len, " "); }
