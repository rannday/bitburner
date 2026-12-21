/** @param {NS} ns */
export async function main(ns) {
  const target = String(ns.args[0]);
  const finishAt = Number(ns.args[1] ?? Date.now());
  const duration = Number(ns.args[2] ?? 0);
  const delay = Math.max(0, finishAt - Date.now() - duration);

  await ns.weaken(target, { additionalMsec: delay });
}
