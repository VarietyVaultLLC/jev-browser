// Runs onIdle once nothing has happened for `ms`. start() when a call begins, end() when it finishes:
// a call that runs longer than `ms` is never cut off. The timer never keeps the process alive.
export function idleTimer(ms, onIdle) {
  let timer, running = 0;
  const arm = () => { clearTimeout(timer); if (ms > 0 && running === 0) { timer = setTimeout(onIdle, ms); timer.unref?.(); } };
  return {
    start() { running++; clearTimeout(timer); },
    end() { running = Math.max(0, running - 1); arm(); },
    stop() { clearTimeout(timer); },
  };
}
