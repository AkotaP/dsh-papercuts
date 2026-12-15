/**
 * dsh-papercuts — host half.
 *
 * One bundle row carries three unrelated papercuts:
 *
 * 1. Untimed ask. A `run_code` program that calls `ask_user_question` is handed
 *    to the PTC runtime with an explicit `timeoutMs: null` deadline, so the
 *    nested blocking ask waits for the user instead of expiring together with
 *    the program budget. The runtime already supports that state (resolve,
 *    run and the execution timer all treat `null` as "no deadline"); only the
 *    tool schema refuses it. This half patches the mounted `ctx.ptcRuntime`
 *    instance rather than importing the runtime class: a second copy of
 *    @deepseek-ai/dsh-ptc-runtime-node resolved from this package would be a
 *    different module instance, and patching its prototype would patch
 *    nothing the host actually runs.
 * 2. Layout memory. Width memory is a browser-side concern; the client half
 *    owns localStorage, the frame DOM and the layout actions. This half adds
 *    one read-only health route so an install can be verified without
 *    opening a page.
 * 3. Windows ACL sandbox repair. The bundled windows-acl backend applies the
 *    capability ACE, the ambient-delete deny and the Low mandatory label in
 *    ONE SetNamedSecurityInfoW call. The label lives in the SACL and is
 *    therefore gated on WRITE_OWNER, which a workspace that grants only
 *    Modify does not have: the whole call fails, the provider throws
 *    SANDBOX_PREPARATION_FAILED, and every workspace-write command in that
 *    workspace is blocked. The module that owns the call sits inside the
 *    installation archive and cannot be imported here, so this half repairs
 *    the precondition instead of the call: on exactly that failure it grants
 *    the signed-in user WRITE_OWNER on the workspace root (the
 *    same direction the bundled diagnose-windows-sandbox-acl skill takes)
 *    and retries the wrap once. Nothing else about the backend changes, and
 *    a failed repair rethrows the original fail-closed error untouched.
 *
 * The host-side seams are optional services: a profile without a PTC
 * runtime or a sandbox provider still loads the rest of the bundle.
 *
 * @module dsh-papercuts
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export const name = 'dsh-papercuts'

/** Model-facing tool whose presence in a program lifts the execution deadline. */
const ASK_TOOL = 'ask_user_question'

/** Health route path; also the install probe documented in README.md. */
const HEALTH_PATH = '/dsh-papercuts/health'

/** Provider error code raised before a confined command is allowed to run. */
const PREPARATION_FAILED = 'SANDBOX_PREPARATION_FAILED'

/** The one right the ACL backend needs for the label; icacls itself covers the DACL edit. */
const ACL_GRANT = '(WO)'

/** The temp root grant must reach the private temp directories created under it. */
const ACL_GRANT_TEMP = '(OI)(CI)(WO)'

/** Give up on one repair command after this long; the sandbox stays fail-closed. */
const ACL_COMMAND_TIMEOUT_MS = 20_000


/* ---------- configuration ---------- */

/** Symbol the Host uses to recognize a live config reference (shared across copies). */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** Options under the PTC time-limit group, in page order. */
const PTC_OPTIONS = ['ask', 'approval', 'jobs', 'agent', 'terminal']

/** Composer enter-key behaviors accepted by the keymap group. */
const KEYMAP_BEHAVIORS = ['send', 'newline', 'steer', 'queue']

/** Defaults of the opt-in composer keymap: switch off keeps DSH untouched. */
const KEYMAP_DEFAULTS = {
  enabled: false,
  enter: 'send',
  ctrlEnter: 'newline',
  shiftEnter: 'steer',
}

/**
 * Program tokens that mark a call whose own waiting must not be cut by the
 * program budget. Textual detection is deliberate: a program is a string, and
 * these are the tools whose designed waits the budget would otherwise preempt.
 */
const PTC_TOKENS = {
  ask: ['ask_user_question'],
  approval: ['sandbox_permissions'],
  jobs: ['job_output'],
  agent: ['wait_agent'],
  terminal: ['terminal_send'],
}

/** One line under each PTC option on the plugin page. */
const PTC_HINTS = {
  ask: 'ask_user_question: a blocking question is never cut by the program budget.',
  approval: 'sandbox_permissions: waiting for approval is never cut by the program budget.',
  jobs: 'job_output: a background job wait is never cut by the program budget.',
  agent: 'wait_agent: waiting for an agent is never cut by the program budget.',
  terminal: 'terminal_send: waiting for a terminal is never cut by the program budget.',
}

/** One line under the two standalone switches. */
const SWITCH_HINTS = {
  layoutMemory: 'Remember the sidebar and right panel widths across reloads.',
  aclRepair: 'Repair the Windows workspace ACL and retry once when preparation fails.',
  tempRepair: 'Repair the %TEMP% root when the sandbox cannot grant its private temp directory (changes the whole temp tree).',
}

/** One line under each composer keymap field. */
const KEYMAP_HINTS = {
  enabled: 'Take over Enter, Ctrl+Enter and Shift+Enter in the composer; off keeps DSH native behavior.',
  enter: 'Behavior for Enter.',
  ctrlEnter: 'Behavior for Ctrl+Enter (Cmd+Enter on macOS).',
  shiftEnter: 'Behavior for Shift+Enter.',
}

/**
 * A frozen live reference: the Host updates it in place when the switch
 * changes, so apply() can read the current value on every call.
 */
function volatileRef(value) {
  let current = value
  return Object.freeze({
    get: () => current,
    [VOLATILE_WRITE]: (next) => { current = next },
  })
}

/** Schemastery-shaped descriptor: the Host reads type/meta/dict and rebuilds its form from toJSON. */
function descriptor(node) {
  return {
    type: node.type,
    meta: { ...node.meta },
    ...(node.dict === undefined ? {} : {
      dict: Object.fromEntries(Object.entries(node.dict).map(([key, child]) => [key, descriptor(child)])),
    }),
    toJSON() { return JSON.parse(JSON.stringify({ ...this, toJSON: undefined })) },
  }
}

/** One boolean leaf. */
function booleanField(description, defaultValue = true) {
  return { type: 'boolean', meta: { volatile: true, default: defaultValue, description } }
}

/** One string leaf; behavior options are validated by the standard schema below. */
function stringField(description, defaultValue) {
  return { type: 'string', meta: { volatile: true, default: defaultValue, description } }
}

/** Read one boolean from a raw section, defaulting to on. */
function readBoolean(input, key, label, fallback = true) {
  const candidate = input[key] === undefined ? fallback : input[key]
  if (typeof candidate !== 'boolean') throw new Error(label + ' must be boolean')
  return candidate
}

/** Read one string from a fixed set of behaviors. */
function readBehavior(input, key, label, fallback) {
  const candidate = input[key] === undefined ? fallback : input[key]
  if (typeof candidate !== 'string' || !KEYMAP_BEHAVIORS.includes(candidate)) {
    throw new Error(label + ' must be one of ' + KEYMAP_BEHAVIORS.join(', '))
  }
  return candidate
}

/** Read one raw section as an object. */
function readSection(input, key) {
  const section = input[key] === undefined || input[key] === null ? {} : input[key]
  if (typeof section !== 'object' || Array.isArray(section)) throw new Error(key + ' must be an object')
  return section
}

/**
 * Row config: the PTC time-limit group plus two standalone switches. The Host
 * renders them on the plugin page and writes them back without reloading.
 */
export const Config = Object.assign(descriptor({
  type: 'object',
  meta: {},
  dict: {
    ptc: {
      type: 'object',
      meta: {},
      dict: Object.fromEntries(PTC_OPTIONS.map((key) => [key, booleanField(PTC_HINTS[key])])),
    },
    layoutMemory: booleanField(SWITCH_HINTS.layoutMemory),
    aclRepair: booleanField(SWITCH_HINTS.aclRepair),
    tempRepair: booleanField(SWITCH_HINTS.tempRepair, false),
    keymap: {
      type: 'object',
      meta: {},
      dict: {
        enabled: booleanField(KEYMAP_HINTS.enabled, KEYMAP_DEFAULTS.enabled),
        enter: stringField(KEYMAP_HINTS.enter, KEYMAP_DEFAULTS.enter),
        ctrlEnter: stringField(KEYMAP_HINTS.ctrlEnter, KEYMAP_DEFAULTS.ctrlEnter),
        shiftEnter: stringField(KEYMAP_HINTS.shiftEnter, KEYMAP_DEFAULTS.shiftEnter),
      },
    },
  },
}), {
  '~standard': {
    version: 1,
    // The Host compares raw configs through this marker; the descriptor above
    // carries exactly the fields that comparison walks.
    vendor: 'schemastery',
    validate(raw) {
      try {
        const input = raw === null || raw === undefined ? {} : raw
        if (typeof input !== 'object' || Array.isArray(input)) throw new Error('config must be an object')
        const ptcInput = readSection(input, 'ptc')
        const ptc = {}
        for (const key of PTC_OPTIONS) ptc[key] = volatileRef(readBoolean(ptcInput, key, 'ptc.' + key))
        const keymapInput = readSection(input, 'keymap')
        const keymap = {
          enabled: volatileRef(readBoolean(keymapInput, 'enabled', 'keymap.enabled', KEYMAP_DEFAULTS.enabled)),
          enter: volatileRef(readBehavior(keymapInput, 'enter', 'keymap.enter', KEYMAP_DEFAULTS.enter)),
          ctrlEnter: volatileRef(readBehavior(keymapInput, 'ctrlEnter', 'keymap.ctrlEnter', KEYMAP_DEFAULTS.ctrlEnter)),
          shiftEnter: volatileRef(readBehavior(keymapInput, 'shiftEnter', 'keymap.shiftEnter', KEYMAP_DEFAULTS.shiftEnter)),
        }
        return {
          value: {
            ptc,
            layoutMemory: volatileRef(readBoolean(input, 'layoutMemory', 'layoutMemory')),
            aclRepair: volatileRef(readBoolean(input, 'aclRepair', 'aclRepair')),
            tempRepair: volatileRef(readBoolean(input, 'tempRepair', 'tempRepair', false)),
            keymap,
          },
        }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
      }
    },
  },
})

/**
 * Current value of one switch path; an absent or unknown reference means on.
 * @param {object} config - the validated row config.
 * @param {string[]} path - e.g. [ptc, ask].
 * @returns {boolean} whether the feature runs.
 */
function isSwitchOn(config, path) {
  let node = config
  for (const key of path) {
    if (node === null || node === undefined) return true
    node = node[key]
  }
  if (node === null || node === undefined || typeof node.get !== 'function') return true
  return node.get() !== false
}

/** Read one live value by path; an absent node yields the fallback. */
function configValueAt(config, path, fallback = undefined) {
  let node = config
  for (const key of path) {
    if (node === null || node === undefined) return fallback
    node = node[key]
  }
  if (node === null || node === undefined || typeof node.get !== 'function') return fallback
  return node.get()
}

/**
 * Whether a program mentions a call whose own waiting must not be cut.
 * @param {unknown} request - PTC run request.
 * @param {(option: string) => boolean} isOn - PTC option reader.
 * @returns {boolean} true when the program text matches an enabled option.
 */
function mentionsBlockingCall(request, isOn) {
  const program = request === null || request === undefined ? undefined : request.program
  if (typeof program !== 'string') return false
  for (const option of PTC_OPTIONS) {
    if (!isOn(option)) continue
    if (PTC_TOKENS[option].some((token) => program.includes(token))) return true
  }
  return false
}

/**
 * Lift the program budget for programs that wait on a call with its own timing.
 * @param {object} runtime - the mounted ptcRuntime service.
 * @param {(option: string) => boolean} isOn - PTC option reader.
 * @param {(value: boolean) => void} report - feature-state callback for the health route.
 * @returns {() => void} restores the previous resolve when invoked.
 */
function patchProgramBudget(runtime, isOn, report) {
  const original = runtime.resolve
  const patched = function resolveWithLiftedBudget(request) {
    const spec = original.call(this, request)
    if (spec === null || spec === undefined) return spec
    // A null deadline is already the desired state; leave it untouched.
    if (spec.timeoutMs === null) return spec
    if (!mentionsBlockingCall(request, isOn)) return spec
    return { ...spec, timeoutMs: null }
  }
  runtime.resolve = patched
  report(true)
  return () => {
    if (runtime.resolve === patched) runtime.resolve = original
    report(false)
  }
}

/** Absolute path of a Windows system tool, independent of PATH. */
function systemTool(fileName) {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', fileName)
}

/**
 * Whether an error is the windows-acl workspace-grant preparation failure this
 * plugin repairs. Only that step is caused by the missing WRITE_OWNER: the
 * temp grant, the temp-root check and the runner chain raise other codes or
 * other steps, and changing the workspace DACL would not help them.
 * @param {unknown} error - the failure thrown by `ctx.sandbox.confine`.
 * @returns {boolean} true for the workspace-grant preparation failure.
 */
export function isWorkspaceGrantFailure(error) {
  if (error === null || error === undefined) return false
  if (error.code !== PREPARATION_FAILED) return false
  const message = typeof error.message === 'string' ? error.message : ''
  return message.includes('windows-acl workspace grant')
}

/**
 * Whether an error is the private-temp-directory grant failure. The private
 * directory is created under the host temp root, so that root is what a repair
 * has to widen.
 * @param {unknown} error - the failure thrown by `ctx.sandbox.confine`.
 * @returns {boolean} true for the temp grant preparation failure.
 */
export function isTempGrantFailure(error) {
  if (error === null || error === undefined) return false
  if (error.code !== PREPARATION_FAILED) return false
  const message = typeof error.message === 'string' ? error.message : ''
  return message.includes('windows-acl temp grant materialization')
}

/**
 * Run one host command and collect its output. Never rejects: a missing
 * executable or a timeout becomes a non-zero exit so the caller keeps the
 * original fail-closed error instead of masking it with a spawn failure.
 * @param {string} program - absolute executable path.
 * @param {readonly string[]} args - arguments.
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>} the settled result.
 */
function runCommand(program, args) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    }
    let child
    try {
      child = spawn(program, [...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      // A confined or policy-restricted host can refuse the spawn outright.
      stderr = String(error)
      finish(-1)
      return
    }
    timer = setTimeout(() => {
      child.kill()
      finish(-1)
    }, ACL_COMMAND_TIMEOUT_MS)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout = (stdout + chunk).slice(-16_384) })
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4_096) })
    child.once('error', (error) => { stderr = (stderr + String(error)).slice(-4_096); finish(-1) })
    child.once('close', (code) => finish(code ?? -1))
  })
}

/**
 * Build the ACL repair guard: the `confine` wrapper, its per-workspace cache,
 * and the state the health route reports.
 * @param {object} [deps] - injectable environment (tests).
 * @param {string} [deps.platform] - platform selector (defaults to process.platform).
 * @param {Function} [deps.run] - command runner (defaults to runCommand).
 * @param {Function} [deps.log] - warning sink (defaults to a no-op).
 * @param {string} [deps.home] - DSH home for the ACL audit files.
 * @param {() => boolean} [deps.enabled] - live workspace-repair switch reader.
 * @param {() => boolean} [deps.tempEnabled] - live temp-repair switch reader (default off).
 * @param {Function} [deps.tempdir] - temp root provider (tests).
 * @param {{ armed: boolean, repaired: string[] }} [deps.report] - live workspace feature state.
 * @param {{ repaired: string[] }} [deps.tempReport] - live temp feature state.
 * @returns {{ report: object, repair: Function, wrap: Function }} the guard.
 */
export function createAclGuard(deps = {}) {
  const platform = deps.platform ?? process.platform
  const run = deps.run ?? runCommand
  const log = deps.log ?? (() => {})
  const home = deps.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const enabled = deps.enabled ?? (() => true)
  const tempEnabled = deps.tempEnabled ?? (() => false)
  const tempRoot = deps.tempdir ?? (() => tmpdir())
  const report = deps.report ?? { armed: false, repaired: [] }
  const tempReport = deps.tempReport ?? { repaired: [] }
  // Armed means the wrapper is installed on a live provider, not that the host is Windows.
  report.armed = false
  const attempts = new Map()
  let identity

  /** The signed-in user's SID, so the grant never depends on name resolution. */
  async function currentUserSid() {
    if (identity !== undefined) return identity
    const result = await run(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'])
    const match = result.code === 0 ? /S-1-[0-9-]+/u.exec(result.stdout) : null
    identity = match === null ? undefined : match[0]
    return identity
  }

  /**
   * Keep a readable copy of the ACL as it was before the repair. The file is
   * the audit trail; nothing reads it back automatically.
   */
  function writeAudit(root, dump, grant) {
    try {
      const directory = join(home, 'dsh-papercuts', 'acl-backups')
      mkdirSync(directory, { recursive: true })
      const name = createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 16)
      const body = [
        '# dsh-papercuts ACL audit ' + new Date().toISOString(),
        '# target: ' + root,
        '# repaired: grant ' + grant + ' to the signed-in user (icacls)',
        ...dump.split(/\r?\n/u).map((line) => '# ' + line),
      ].join('\n')
      const file = join(directory, name + '.txt')
      writeFileSync(file, body + '\n', { encoding: 'utf8' })
      return file
    } catch (error) {
      log('acl repair: could not write the audit file for ' + root + ': ' + String(error))
      return undefined
    }
  }

  /** One repair attempt for one target root. */
  async function attempt(root, grant, targetReport) {
    try {
      return await attemptOnce(root, grant, targetReport)
    } catch (error) {
      log('acl repair: repair itself failed for ' + root + ': ' + String(error))
      return { ok: false, reason: 'error' }
    }
  }

  /** The repair steps; any throw is caught by attempt(). */
  async function attemptOnce(root, grant, targetReport) {
    const sid = await currentUserSid()
    if (sid === undefined) {
      log('acl repair: could not read the signed-in user SID; leaving the sandbox fail-closed')
      return { ok: false, reason: 'identity' }
    }
    const icacls = systemTool('icacls.exe')
    const before = await run(icacls, [root])
    writeAudit(root, before.stdout, grant)
    const applied = await run(icacls, [root, '/grant', '*' + sid + ':' + grant])
    if (applied.code !== 0) {
      log('acl repair: icacls grant failed for ' + root + ': ' + (applied.stderr.trim() || ('exit ' + applied.code)))
      return { ok: false, reason: 'grant' }
    }
    if (!targetReport.repaired.includes(root)) targetReport.repaired.push(root)
    log('acl repair: granted ' + grant + ' to ' + sid + ' on ' + root)
    return { ok: true }
  }

  /** Repair one target at most once per provider lifetime. */
  function repair(root, grant = ACL_GRANT, targetReport = report) {
    const key = grant + '|' + root
    if (!attempts.has(key)) attempts.set(key, attempt(root, grant, targetReport))
    return attempts.get(key)
  }

  /**
   * Wrap a sandbox provider so a grant preparation failure first repairs the
   * workspace root (or the temp root, when that switch is on) and then retries
   * the wrap once. Every other failure, and a failed repair, keeps the
   * provider fail-closed.
   * @param {object} sandbox - the mounted ctx.sandbox provider.
   * @returns {() => void} restores the original method when invoked.
   */
  function wrap(sandbox) {
    if (platform !== 'win32') return () => {}
    if (sandbox === null || sandbox === undefined || typeof sandbox.confine !== 'function') return () => {}
    const original = sandbox.confine
    const hadOwn = Object.prototype.hasOwnProperty.call(sandbox, 'confine')
    const patched = async function confineWithAclRepair(argv, policy, signal) {
      try {
        return await original.call(this, argv, policy, signal)
      } catch (error) {
        if (policy === null || policy === undefined || policy.mode !== 'workspace-write') throw error
        if (signal?.aborted === true) throw error
        let target
        let grant
        let targetReport
        if (isWorkspaceGrantFailure(error)) {
          if (!enabled()) throw error
          target = policy.workspaceRoot
          grant = ACL_GRANT
          targetReport = report
        } else if (isTempGrantFailure(error)) {
          if (!tempEnabled()) throw error
          target = tempRoot()
          grant = ACL_GRANT_TEMP
          targetReport = tempReport
        } else {
          throw error
        }
        if (typeof target !== 'string' || !isAbsolute(target)) throw error
        let repaired
        try {
          repaired = await repair(target, grant, targetReport)
        } catch {
          // A repair that cannot even report a verdict keeps the provider fail-closed.
          throw error
        }
        if (!repaired.ok) throw error
        // The first attempt threw before any child ran; the retry is the same wrap.
        return await original.call(this, argv, policy, signal)
      }
    }
    sandbox.confine = patched
    report.armed = true
    return () => {
      if (sandbox.confine === patched) {
        if (hadOwn) sandbox.confine = original
        else delete sandbox.confine
      }
      report.armed = false
    }
  }

  return { report, repair, wrap }
}

/**
 * Install the papercuts on one host context.
 * @param {object} ctx - plugin lifecycle owner.
 * @param {object} [config] - validated row config; each switch is a live reference.
 */
export function apply(ctx, config) {
  /** Live feature state reported by the health route. */
  const features = {
    ptcPatched: false,
    aclRepair: { armed: false, repaired: [] },
    tempRepair: { repaired: [] },
  }
  // Without a validated config (direct apply in tests) fall back to the schema defaults.
  const settings = config === null || config === undefined ? Config['~standard'].validate(undefined).value : config
  /** One switch path as it stands now; live references apply a page toggle at once. */
  const on = (path) => isSwitchOn(settings, path)

  const log = (message) => {
    const logger = ctx.logger
    if (logger !== null && logger !== undefined && typeof logger.warn === 'function') logger.warn(message)
    else console.warn('[papercuts]', message)
  }

  ctx.inject(['ptcRuntime'], (scope) => {
    const runtime = scope.get('ptcRuntime')
    if (runtime === null || runtime === undefined || typeof runtime.resolve !== 'function') return
    scope.effect(
      () => patchProgramBudget(runtime, (option) => on(['ptc', option]), (active) => { features.ptcPatched = active }),
      'papercuts: ptc budget',
    )
  })

  ctx.inject(['sandbox'], (scope) => {
    const sandbox = scope.get('sandbox')
    const guard = createAclGuard({
      report: features.aclRepair,
      tempReport: features.tempRepair,
      log,
      enabled: () => on(['aclRepair']),
      tempEnabled: () => on(['tempRepair']),
    })
    scope.effect(() => guard.wrap(sandbox), 'papercuts: acl repair')
  })

  ctx.inject(['webServer'], (scope) => {
    const server = scope.get('webServer')
    if (server === null || server === undefined) return
    scope.effect(() => server.register({
      kind: 'prefix',
      path: HEALTH_PATH,
      // A loopback probe carries no browser cookie; DSH 0.2.3 defaults named
      // routes to 'required', which would reject it before the handler runs.
      auth: 'anonymous',
      handler: (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          loaded: true,
          features: {
            layoutMemory: { half: 'client', enabled: on(['layoutMemory']) },
            aclRepair: {
              armed: features.aclRepair.armed,
              enabled: on(['aclRepair']),
              repaired: features.aclRepair.repaired,
            },
            tempRepair: {
              enabled: on(['tempRepair']),
              repaired: features.tempRepair.repaired,
            },
            ptc: {
              patched: features.ptcPatched,
              options: Object.fromEntries(PTC_OPTIONS.map((option) => [option, on(['ptc', option])])),
            },
            keymap: {
              half: 'client',
              enabled: configValueAt(settings, ['keymap', 'enabled'], false) === true,
              enter: configValueAt(settings, ['keymap', 'enter'], KEYMAP_DEFAULTS.enter),
              ctrlEnter: configValueAt(settings, ['keymap', 'ctrlEnter'], KEYMAP_DEFAULTS.ctrlEnter),
              shiftEnter: configValueAt(settings, ['keymap', 'shiftEnter'], KEYMAP_DEFAULTS.shiftEnter),
            },
          },
        }))
      },
    }), 'papercuts: health route')
  })
}
