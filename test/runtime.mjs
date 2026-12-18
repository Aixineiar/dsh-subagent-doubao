// Node's own process and timer primitives, shaped like the host's runtime seam.
//
// The peer session reaches the operating system through `runtime.spawn(spec)` and
// `runtime.timeout(callback, delay)`. Inside DSH those are `ctx.subprocess.spawn` and
// `ctx.timer.timeout`; outside it there is no such service, so the smoke test supplies this
// adapter and drives the same code the host drives.

import { spawn } from 'node:child_process'

/**
 * Build the node-backed runtime.
 * @returns {{spawn: (spec: object) => object, timeout: (callback: () => void, delay: number) => (() => void)}}
 *   the runtime.
 */
export function nodeRuntime () {
  return {
    spawn (spec) {
      const [exe, ...args] = spec.argv
      const child = spawn(exe, args, {
        cwd: spec.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...spec.env },
      })
      const done = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }))
      })
      const gone = done.then(() => true, () => true)
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        terminate () {
          try {
            child.kill()
          } catch { /* already gone */ }
        },
        waitForExit () {
          return gone
        },
      }
    },
    timeout (callback, delay) {
      const timer = setTimeout(callback, delay)
      timer.unref?.()
      return () => clearTimeout(timer)
    },
  }
}
