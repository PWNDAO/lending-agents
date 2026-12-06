// Keeps the agent map fresh inside a long-running process (the x402 gateway): a rebuild on a schedule, and one on
// request when someone asks about an agent the map does not have yet. Bounded three ways so nobody can run up a bill:
//   - at most one build at a time, and none sooner than minGapMs after the last one started (requests in between
//     only learn when the next build may start);
//   - each build asks the model for at most `limits` new agents and pairs; the rest waits for the next build;
//   - a daily model budget in USD: once spent, builds still crawl and score, but ask the model nothing.
// build({ offline, limits }) returns the map; its classify.costUsd and judge.costUsd are what that build spent.

export function mapRefresher({ build, everyMs = 60 * 60e3, minGapMs = 15 * 60e3, dailyUsd = 0.5, limits = { agents: 40, pairs: 120 },
  firstDelayMs = 60e3, log = () => {}, now = () => Date.now() }) {
  const s = { running: false, lastStart: 0, lastEnd: 0, lastError: null, lastReason: null, lastCostUsd: 0, day: "", spentUsd: 0, builds: 0 };
  let timer = null, current = null;
  const today = () => new Date(now()).toISOString().slice(0, 10);

  async function run(reason) {
    if (today() !== s.day) Object.assign(s, { day: today(), spentUsd: 0 });
    const offline = s.spentUsd >= dailyUsd;
    Object.assign(s, { running: true, lastStart: now(), lastReason: reason, lastError: null });
    log(`map: rebuilding (${reason}${offline ? ", model budget spent for today" : ""})`);
    try {
      const map = await build({ offline, limits });
      const cost = (map.classify?.costUsd ?? 0) + (map.judge?.costUsd ?? 0);
      Object.assign(s, { lastCostUsd: +cost.toFixed(5), spentUsd: +(s.spentUsd + cost).toFixed(5), builds: s.builds + 1 });
      log(`map: rebuilt, ${map.agents?.length ?? "?"} agents, ${map.pairs?.length ?? "?"} pairs, $${cost.toFixed(4)}`);
    } catch (e) {
      s.lastError = e.message; log(`map: rebuild failed: ${e.message}`);
    } finally {
      Object.assign(s, { running: false, lastEnd: now() }); current = null;
    }
  }

  // Start a build unless one is running or the last one started less than minGapMs ago.
  function request(reason = "request") {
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
    state: () => ({ ...s, everyMin: everyMs / 60e3, minGapMin: minGapMs / 60e3, dailyUsd, limits }),
  };
}
