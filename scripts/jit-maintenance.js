const DEFAULT_SCAN_INTERVAL = 15000;

/** @param {NS} ns */
export async function main(ns) {
  ns.disableLog("ALL");
  const scriptName = ns.getScriptName();
  const directory = scriptName.slice(0, scriptName.lastIndexOf("/") + 1);
  const WORKERS = ["jit-hack.js", "jit-grow.js", "jit-weaken.js"].map(name => directory + name);

  const backdoorMode = String(ns.args[0] ?? "auto").toLowerCase();
  const reset = ns.getResetInfo();
  const backdoors = backdoorMode === "true" ||
    (backdoorMode === "auto" &&
      (reset.currentNode === 4 || reset.ownedSF.has(4)));

  const interval = Number(
    ns.args[1] ?? DEFAULT_SCAN_INTERVAL
  );

  if (
    !Number.isFinite(interval) ||
    interval < 1000
  ) {
    throw Error("Invalid scan interval");
  }

  const cracks = [
    ["BruteSSH.exe", h => ns.brutessh(h)],
    ["FTPCrack.exe", h => ns.ftpcrack(h)],
    ["relaySMTP.exe", h => ns.relaysmtp(h)],
    ["HTTPWorm.exe", h => ns.httpworm(h)],
    ["SQLInject.exe", h => ns.sqlinject(h)]
  ];

  const warned = new Set();

  while (true) {
    const paths = new Map([
      ["home", []]
    ]);

    const queue = ["home"];

    // Discover the entire network and retain paths.

    for (const h of queue) {
      for (const n of ns.scan(h)) {
        if (!paths.has(n)) {
          paths.set(
            n,
            [...paths.get(h), n]
          );

          queue.push(n);
        }
      }
    }

    const available = cracks.filter(
      ([file]) => ns.fileExists(file, "home")
    );

    // Root servers and deploy workers.

    for (const h of queue) {
      if (
        !ns.hasRootAccess(h) &&
        available.length >=
          ns.getServerNumPortsRequired(h)
      ) {
        try {
          for (const [, open] of available) {
            open(h);
          }

          ns.nuke(h);

          ns.print(`Rooted ${h}`);
        } catch (e) {
          if (!warned.has(h)) {
            ns.print(`${h}: ${e}`);
            warned.add(h);
          }
        }
      }

      if (
        h !== "home" &&
        ns.hasRootAccess(h) &&
        ns.getServerMaxRam(h) > 0
      ) {
        const missing = WORKERS.filter(
          f => !ns.fileExists(f, h)
        );

        if (missing.length) {
          const copied = await ns.scp(
            missing,
            h,
            "home"
          );

          if (!copied) {
            ns.print(
              `Deployment failed: ${h}`
            );
          } else {
            ns.print(
              `Workers deployed: ${h}`
            );
          }
        }
      }
    }

    // Optional automatic backdoors.
    // Requires Singularity API access.

    if (backdoors) {
      const candidates = queue
        .filter(h => {
          const s = ns.getServer(h);

          return (
            h !== "home" &&
            h !== "darkweb" &&
            h !== "w0r1d_d43m0n" &&
            !s.purchasedByPlayer &&
            !s.backdoorInstalled &&
            s.hasAdminRights &&
            s.requiredHackingSkill <=
              ns.getHackingLevel()
          );
        })
        .sort(
          (a, b) =>
            ns.getServerRequiredHackingLevel(a) -
            ns.getServerRequiredHackingLevel(b)
        );

      if (candidates.length) {
        const h = candidates[0];

        try {
          if (!ns.singularity.connect("home")) {
            throw Error("Cannot connect home");
          }

          for (const hop of paths.get(h)) {
            if (!ns.singularity.connect(hop)) {
              throw Error(
                `Cannot connect ${hop}`
              );
            }
          }

          await ns.singularity.installBackdoor();

          ns.print(
            `Backdoor installed: ${h}`
          );
        } catch (e) {
          ns.print(
            `Backdoor failed: ${e}`
          );
        } finally {
          try {
            ns.singularity.connect("home");
          } catch {}
        }
      }
    }

    await ns.sleep(interval);
  }
}
