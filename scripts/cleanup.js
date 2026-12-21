import { liquidate } from "./liquidate.js";

// Stop automation and optionally remove its deployed scripts.
/** @param {NS} ns */
export async function main(ns) {
  ns.disableLog("ALL");
  const scriptName = ns.getScriptName();
  const directory = scriptName.slice(0, scriptName.lastIndexOf("/") + 1);
  const CONTROLLERS = new Set(["jit-batcher.js", "jit-maintenance.js", "stonks.js", "darknet.js"].map(name => directory + name));
  const WORKERS = new Set(["jit-hack.js", "jit-grow.js", "jit-weaken.js"].map(name => directory + name));
  const FILES = new Set([...CONTROLLERS, ...WORKERS]);
  const opts = parseArgs(ns.args);
  if (!opts) {
    ns.tprint("Usage: run cleanup.js [--files] [--include-home-files] [--dry-run] [--target hostname]");
    return;
  }

  const hosts = collectHosts(ns);
  if (opts.target && !hosts.includes(opts.target)) {
    ns.tprint(`Unknown host: ${opts.target}`);
    return;
  }
  const selected = opts.target ? [opts.target] : hosts;
  let killed = 0, deleted = 0, errors = 0;

  if (!opts.target) {
    if (opts.dryRun) {
      ns.tprint("would request all darknet crawlers to stop");
    } else {
      const port = 940216;
      const kind = "bbrs-darknet-stop-v1";
      const existing = ns.port.peek(port);
      if (existing !== "NULL PORT DATA" && existing?.kind !== kind) {
        ns.tprint(`ERROR: darknet stop port ${port} is used by another script.`);
        errors++;
      } else {
        if (existing?.kind === kind) ns.port.read(port);
        if (ns.port.tryWrite(port, { kind, time: Date.now() })) {
          ns.tprint("Requested darknet crawlers to stop; copies exit when their current operation finishes.");
        } else {
          ns.tprint("ERROR: could not send the darknet stop request.");
          errors++;
        }
      }
    }
  }

  if (opts.target) {
    ns.tprint("Targeted cleanup skips stock liquidation because positions are global.");
  } else if (opts.dryRun) {
    ns.tprint("would stop the stock trader and liquidate all stock positions");
  } else if (!await liquidate(ns, `${directory}stonks.js`)) {
    ns.tprint("ERROR: stock liquidation did not complete.");
    errors++;
  }

  if (opts.target) {
    for (const host of hosts) {
      if (host === opts.target) continue;
      try {
        if (ns.ps(host).some(p => CONTROLLERS.has(p.filename))) {
          ns.tprint(`WARNING: an automation script is running on ${host} and may restart or redeploy work on ${opts.target}.`);
        }
      } catch (e) {
        ns.tprint(`WARNING: cannot inspect ${host}: ${String(e)}`);
      }
    }
  }

  // Stop controllers across the selected hosts before stopping any workers.
  for (const group of [CONTROLLERS, WORKERS]) {
    for (const host of selected) {
      let processes;
      try { processes = ns.ps(host); }
      catch (e) { ns.tprint(`ERROR: cannot inspect ${host}: ${String(e)}`); errors++; continue; }
      for (const process of processes) {
        if (process.pid === ns.pid || !group.has(process.filename)) continue;
        if (opts.dryRun) {
          ns.tprint(`would kill ${host}:${process.pid} ${process.filename}`);
        } else if (ns.kill(process.pid)) {
          ns.tprint(`killed ${host}:${process.pid} ${process.filename}`);
          killed++;
        } else if (ns.isRunning(process.pid)) {
          ns.tprint(`ERROR: could not stop ${host}:${process.pid} ${process.filename}`);
          errors++;
        }
      }
    }
  }

  if (opts.files) {
    for (const host of selected) {
      if (host === "home" && !opts.includeHomeFiles) {
        ns.tprint("skip protected automation files on home");
        continue;
      }
      let processes;
      try { processes = ns.ps(host); }
      catch (e) { ns.tprint(`ERROR: cannot verify ${host}: ${String(e)}`); errors++; continue; }
      for (const file of FILES) {
        if (!ns.fileExists(file, host)) continue;
        if (opts.dryRun) {
          ns.tprint(`would delete ${host}:${file}`);
        } else if (processes.some(p => p.filename === file)) {
          ns.tprint(`ERROR: ${host}:${file} is still running; not deleted`);
          errors++;
        } else if (ns.rm(file, host)) {
          ns.tprint(`deleted ${host}:${file}`);
          deleted++;
        } else {
          ns.tprint(`ERROR: could not delete ${host}:${file}`);
          errors++;
        }
      }
    }
  }
  ns.tprint(`Cleanup ${errors ? "incomplete" : "complete"}. killed=${killed} deleted=${deleted} errors=${errors}${opts.dryRun ? " (dry run)" : ""}`);
}

function collectHosts(ns) {
  const seen = new Set(["home"]);
  const queue = ["home"];
  for (const host of queue) {
    for (const next of ns.scan(host)) {
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return queue;
}

function parseArgs(args) {
  const opts = { files: false, includeHomeFiles: false, dryRun: false, target: null };
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === "--files") opts.files = true;
    else if (arg === "--include-home-files") opts.includeHomeFiles = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--target" && i + 1 < args.length && !String(args[i + 1]).startsWith("--")) opts.target = String(args[++i]);
    else return null;
  }
  if (opts.includeHomeFiles && !opts.files) return null;
  return opts;
}
