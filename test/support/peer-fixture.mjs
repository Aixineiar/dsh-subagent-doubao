// A live `PeerSession` wired to the fake child, the fake parent, and the fake runtime.
//
// Every unit test builds its peer here, so the wiring a test needs to assert on — the agent, the
// parent's deliveries, the delays that were armed — is returned next to the session instead of
// hiding inside the test. Nothing in this file starts a process, opens a socket, or reads disk.

import { PeerSession } from '../../src/peer-session.mjs'
import { FakeAcpAgent } from './fake-acp.mjs'
import { createFakeParent } from './fake-parent.mjs'
import { createFakeRuntime } from './fake-runtime.mjs'

/**
 * The working directory the peer is configured with.
 *
 * It has to exist: `PeerSession.ensureStarted` checks the directory before a child is started in it,
 * exactly as the host does, so a made-up path would fail every test that starts a session. The
 * repository root stands in, because nothing in these tests writes to it.
 */
export const FAKE_CWD = process.cwd()

/**
 * Build the configuration `PeerSession` reads.
 * @param {object} [overrides] - fields to replace.
 * @returns {object} the config.
 */
export function createConfig (overrides = {}) {
  return {
    doubaoExe: 'fake-doubao.exe',
    args: ['-y'],
    permission: 'allow',
    approvalFallback: 'reject',
    cwd: FAKE_CWD,
    waitSeconds: 900,
    askTimeoutSeconds: 600,
    wakeParentOnMessage: true,
    steerOnBusy: true,
    steerQueueLimit: 20,
    progress: 'status',
    notifyUnexpectedExit: true,
    cancelOnAbort: true,
    disposeGraceMs: 3000,
    ...overrides,
  }
}

/**
 * Build a peer session and everything it talks to.
 * @param {object} [options] - wiring and behaviour.
 * @param {FakeAcpAgent} [options.agent] - the fake agent; a fresh one when omitted.
 * @param {object} [options.agentOptions] - passed to a fresh agent.
 * @param {object} [options.parent] - the recording parent; a fresh one when omitted.
 * @param {object} [options.parentOptions] - passed to a fresh parent.
 * @param {object} [options.config] - overrides for the peer config.
 * @param {number} [options.timeScale] - delay compression for the runtime; defaults to 1.
 * @param {() => object[]} [options.mcpServers] - MCP declarations for `session/new`.
 * @param {() => Promise<object|undefined>} [options.recall] - stored conversation lookup.
 * @param {(facts: object) => Promise<void>} [options.remember] - stored conversation write.
 * @param {() => Promise<void>} [options.forget] - stored conversation delete.
 * @param {(request: object) => Promise<object>} [options.requestApproval] - permission answers.
 * @returns {{session: PeerSession, agent: FakeAcpAgent, parent: object, config: object,
 *   runtime: object, dispose: () => Promise<void>}} the peer.
 */
export function createPeer (options = {}) {
  const agent = options.agent ?? new FakeAcpAgent(options.agentOptions)
  const parent = options.parent ?? createFakeParent(options.parentOptions)
  const config = createConfig(options.config)
  const runtime = createFakeRuntime(agent, { timeScale: options.timeScale })

  const session = new PeerSession({
    name: 'default',
    parent,
    parentName: 'lead',
    config,
    runtime,
    mcpServers: options.mcpServers ?? (() => []),
    onStderr: () => {},
    requestApproval: options.requestApproval,
    recall: options.recall,
    remember: options.remember,
    forget: options.forget,
  })

  return {
    session,
    agent,
    parent,
    config,
    runtime,
    /**
     * Release the child and cancel every armed delay.
     * @returns {Promise<void>} settles once both are done.
     */
    async dispose () {
      await session.dispose()
      runtime.clear()
    },
  }
}
