// Buy and max Hacknet nodes for Bitburner 3.x

const LEVEL_TARGET = 200;
const RAM_TARGET = 64;
const CORE_TARGET = 16;

/** @param {NS} ns */
export async function main(ns) {
  const count = Math.max(1, Number(ns.args[0]) || 1);
  ns.disableLog("sleep");
  ns.disableLog("getServerMoneyAvailable");

  const completed = [];

  for (let n = 0; n < count; n++) {
    const maxNodes = ns.hacknet.maxNumNodes();
    if (Number.isFinite(maxNodes) && ns.hacknet.numNodes() >= maxNodes) {
      ns.tprint(`FAIL: Reached max Hacknet nodes (${completed.length}/${count}).`);
      return;
    }

    const purchaseCost = ns.hacknet.getPurchaseNodeCost();
    if (!canAfford(ns, purchaseCost)) {
      ns.tprint(`FAIL: Need ${money(ns, purchaseCost)}, have ${money(ns, cash(ns))}.`);
      return;
    }

    const index = ns.hacknet.purchaseNode();
    if (index < 0) {
      ns.tprint("FAIL: purchaseNode() failed.");
      return;
    }

    const quote = getUpgradeCountsAndCosts(ns, index);
    if (!quote.valid || !canAfford(ns, quote.totalCost)) {
      ns.tprint(`FAIL: Cannot max node ${index} (need ${money(ns, quote.totalCost)}, have ${money(ns, cash(ns))}).`);
      return;
    }

    if (!maxNode(ns, index, quote)) {
      printNodeStats(ns, index);
      return;
    }

    completed.push(index);
    ns.tprint(`Maxed Hacknet node ${index} (${n + 1}/${count}).`);
  }

  ns.tprint(`Done. Completed nodes: ${completed.join(", ")}`);
}

function cash(ns) {
  return ns.getServerMoneyAvailable("home");
}

function canAfford(ns, cost) {
  return Number.isFinite(cost) && cost >= 0 && cash(ns) >= cost;
}

function money(ns, value) {
  return Number.isFinite(value) ? `$${ns.format.number(value)}` : "$Infinity";
}

function getUpgradeCountsAndCosts(ns, index) {
  const stats = ns.hacknet.getNodeStats(index);

  const levelCount = Math.max(0, LEVEL_TARGET - stats.level);
  const ramCount = stats.ram < RAM_TARGET ? Math.ceil(Math.log2(RAM_TARGET / stats.ram)) : 0;
  const coreCount = Math.max(0, CORE_TARGET - stats.cores);

  const levelCost = levelCount > 0 ? ns.hacknet.getLevelUpgradeCost(index, levelCount) : 0;
  const ramCost = ramCount > 0 ? ns.hacknet.getRamUpgradeCost(index, ramCount) : 0;
  const coreCost = coreCount > 0 ? ns.hacknet.getCoreUpgradeCost(index, coreCount) : 0;

  const valid = [levelCost, ramCost, coreCost].every((c) => Number.isFinite(c) && c >= 0);

  return {
    valid,
    levelCount,
    ramCount,
    coreCount,
    levelCost,
    ramCost,
    coreCost,
    totalCost: levelCost + ramCost + coreCost,
  };
}

function maxNode(ns, index, quote) {
  const steps = [
    ["level", quote.levelCount, quote.levelCost, (i, c) => ns.hacknet.upgradeLevel(i, c)],
    ["ram", quote.ramCount, quote.ramCost, (i, c) => ns.hacknet.upgradeRam(i, c)],
    ["core", quote.coreCount, quote.coreCost, (i, c) => ns.hacknet.upgradeCore(i, c)],
  ];

  for (const [label, count, cost, fn] of steps) {
    if (count <= 0) continue;
    if (!canAfford(ns, cost)) {
      ns.tprint(`FAIL: Need ${money(ns, cost)} for node ${index} ${label}.`);
      return false;
    }
    if (!fn(index, count)) {
      ns.tprint(`FAIL: upgrade ${label} failed on node ${index}.`);
      return false;
    }
  }

  const stats = ns.hacknet.getNodeStats(index);
  return stats.level >= LEVEL_TARGET && stats.ram >= RAM_TARGET && stats.cores >= CORE_TARGET;
}

function printNodeStats(ns, index) {
  const stats = ns.hacknet.getNodeStats(index);
  ns.tprint(`Node ${index}: level=${stats.level}/${LEVEL_TARGET}, ram=${stats.ram}/${RAM_TARGET}, cores=${stats.cores}/${CORE_TARGET}`);
}
