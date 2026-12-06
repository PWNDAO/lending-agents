// Keeps the agent map fresh inside a long-running process (the x402 gateway): a rebuild on a schedule, and one on
// request when someone asks about an agent the map does not have yet. Bounded three ways so nobody can run up a bill:
//   - at most one build at a time, and none sooner than minGapMs after the last one started (requests in between
//     only learn when the next build may start);
//   - each build asks the model for at most `limits` new agents and pairs; the rest waits for the next build;
//   - a daily model budget in USD: once spent, builds still crawl and score, but ask the model nothing.
// build({ offline, limits, prefer }) returns the map (prefer: agent ids someone asked about, served first); its classify, discover and judge costUsd are what that build spent.

export function mapRefresher({ build, everyMs = 60 * 60e3, minGapMs = 15 * 60e3, dailyUsd = 0.5, limits = { agents: 40, pairs: 120 },
  firstDelayMs = 60e3, log = () => {}, now = () => Date.now() }) {
  const s = { running: false, lastStart: 0, lastEnd: 0, lastError: null, lastReason: null, lastCostUsd: 0, day: "", spentUsd: 0, builds: 0 };
  let timer = null, current = null, prefer = new Set();
  const today = () => new Date(now()).toISOString().slice(0, 10);

  async function run(reason) {
    if (today() !== s.day) Object.assign(s, { day: today(), spentUsd: 0 });
    const offline = s.spentUsd >= dailyUsd;
    Object.assign(s, { running: true, lastStart: now(), lastReason: reason, lastError: null });
    const asked = [...prefer]; prefer = new Set();
    log(`map: rebuilding (${reason}${offline ? ", model budget spent for today" : ""})`);
    try {
      const map = await build({ offline, limits, prefer: asked });
      const cost = (map.classify?.costUsd ?? 0) + (map.discover?.costUsd ?? 0) + (map.judge?.costUsd ?? 0);
      Object.assign(s, { lastCostUsd: +cost.toFixed(5), spentUsd: +(s.spentUsd + cost).toFixed(5), builds: s.builds + 1 });
      log(`map: rebuilt, ${map.agents?.length ?? "?"} agents, ${map.pairs?.length ?? "?"} pairs, $${cost.toFixed(4)}`);
    } catch (e) {
      s.lastError = e.message; log(`map: rebuild failed: ${e.message}`);
      for (const id of asked) prefer.add(id);
    } finally {
      Object.assign(s, { running: false, lastEnd: now() }); current = null;
    }
  }

  // Start a build unless one is running or the last one started less than minGapMs ago.
  // agent: an id to serve first in this build, or the next one if this request cannot start it.
  function request(reason = "request", { agent } = {}) {
    if (agent && prefer.size < 50) prefer.add(agent);
    const nextAt = s.lastStart ? s.lastStart + minGapMs : 0;
    if (s.running) return { started: false, running: true, nextAt };
    if (now() < nextAt) return { started: false, running: false, nextAt };
    current = run(reason);
    return { started: true, running: true, nextAt: now() + minGapMs };
  }

  return {
    request,
    start() {
      if (everyMs > 0 && !timer) {
        setTimeout(() => request("startup"), firstDelayMs).unref?.();
        timer = setInterval(() => request("schedule"), everyMs); timer.unref?.();
      }
      return this;
    },
    stop() { clearInterval(timer); timer = null; },
    done: () => current ?? Promise.resolve(),
    state: () => ({ ...s, waiting: prefer.size, everyMin: everyMs / 60e3, minGapMin: minGapMs / 60e3, dailyUsd, limits }),
  };
}
