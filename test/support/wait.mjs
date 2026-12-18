// Poll a predicate until it holds, so a test can wait on an observable fact instead of a fixed sleep.
//
// The unit tests run against real timers and a real (in-memory) stream pair, so a fact becomes true
// after some number of event-loop turns rather than at a computable instant. Waiting on the fact
// keeps a slow machine from failing the suite and a hung build from hanging it.

/**
 * Wait for a predicate to become true.
 * @param {() => boolean} predicate - the fact to poll.
 * @param {{timeoutMs?: number, label?: string}} [options] - budget and the failure message subject.
 * @returns {Promise<void>} settles as soon as the predicate holds.
 * @throws {Error} when the budget runs out first.
 */
export async function waitFor (predicate, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5000
  const deadline = Date.now() + timeoutMs
  const label = options.label ?? 'condition'
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  if (predicate()) return
  throw new Error(`waitFor: ${label} did not become true within ${timeoutMs} ms`)
}
