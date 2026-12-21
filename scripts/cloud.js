// Purchase a maxed cloud server
/** @param {NS} ns */
export async function main(ns) {
  const hostname = String(ns.args[0] ?? "cloud").replace(/\s+/g, "");
  const name = hostname.length > 0 ? hostname : "cloud";

  const maxRam = ns.cloud.getRamLimit();
  const serverLimit = ns.cloud.getServerLimit();
  const owned = ns.cloud.getServerNames();

  if (owned.length >= serverLimit) {
    ns.tprint(`FAIL: cloud server limit reached (${owned.length}/${serverLimit}).`);
    return;
  }

  const cost = ns.cloud.getServerCost(maxRam);
  if (!Number.isFinite(cost)) {
    ns.tprint(`FAIL: invalid server cost (${cost}) for ${ns.format.ram(maxRam)}.`);
    return;
  }

  const money = ns.getServerMoneyAvailable("home");
  ns.tprint(`Plan: ${name} | ${ns.format.ram(maxRam)} | Cost $${ns.format.number(cost)} | Cash $${ns.format.number(money)}`);

  if (money < cost) {
    ns.tprint(`FAIL: short by $${ns.format.number(cost - money)}.`);
    return;
  }

  const purchased = ns.cloud.purchaseServer(name, maxRam);
  if (purchased === "") {
    ns.tprint("FAIL: purchaseServer() failed (invalid name, limit reached, or cash changed).");
    return;
  }

  ns.tprint(`SUCCESS: purchased ${purchased} (${ns.format.ram(maxRam)}) for $${ns.format.number(cost)}.`);
}
