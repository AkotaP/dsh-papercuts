/**
 * Offline host-half contracts: the PTC deadline patch applies to the mounted
 * runtime instance, the ACL guard repairs only the workspace-grant preparation
 * failure and retries exactly once, every feature tolerates a missing service,
 * and the health route admits an unauthenticated loopback probe.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const HOST = new URL('../lib/index.js', import.meta.url).href
const HOME = join(process.cwd(), '.tmp')

function fakeRuntime() {
  return {
    resolve(request) {
      return { program: request.program, cwd: '/workspace', timeoutMs: request.timeoutMs }
    },
  }
}

function fakeServer(routes) {
  return {
    register(route) {
      routes.push(route)
      return () => { routes.splice(routes.indexOf(route), 1) }
    },
  }
}

/**
 * Build the minimal context the host half touches.
 * @param {Record<string, unknown>} services - mounted services by name.
 * @returns {{ ctx: object, disposers: Array<{ label: string, dispose?: Function }>, injections: string[][] }} test rig.
 */
function fakeContext(services) {
  const disposers = []
  const injections = []
  const scope = () => ({
    get: (name) => services[name],
    effect: (execute, label) => {
      const dispose = execute()
      disposers.push({ label, dispose })
      return () => {}
    },
  })
  const ctx = {
    logger: { warn: () => {} },
    inject(deps, callback) {
      injections.push(deps)
      callback(scope(), {})
      return { dispose() {} }
    },
  }
  return { ctx, disposers, injections }
}

function response() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(body) { this.body = body },
  }
}

function preparationFailure(message = 'sandbox-local: windows-acl workspace grant failed: SetNamedSecurityInfoW failed with 5') {
  const error = new Error(message)
  error.code = 'SANDBOX_PREPARATION_FAILED'
  return error
}

/** A sandbox provider that fails its first `confine` calls with the ACL error. */
function fakeSandbox(failures = 1) {
  let remaining = failures
  const sandbox = {
    calls: [],
    async confine(argv, policy) {
      sandbox.calls.push({ argv, policy })
      if (remaining > 0) {
        remaining -= 1
        throw preparationFailure()
      }
      return { argv: ['confined', ...argv], enforcement: 'partial' }
    },
  }
  return sandbox
}

/** A fake icacls/whoami chain that records every invocation. */
function fakeCommands({ grantCode = 0 } = {}) {
  const calls = []
  const run = async (program, args) => {
    calls.push({ program, args })
    if (args.includes('/user')) return { code: 0, stdout: '"akota_pc\\akota","S-1-5-21-976423000-1514336836-1992540057-1001"\r\n', stderr: '' }
    if (args.length === 1) return { code: 0, stdout: 'AKOTA_PC\\akota:(OI)(CI)(M)\r\n', stderr: '' }
    if (args.includes('/grant')) return grantCode === 0
      ? { code: 0, stdout: 'Successfully processed 1 files; Failed processing 0 files\r\n', stderr: '' }
      : { code: grantCode, stdout: '', stderr: 'Access is denied.\r\n' }
    return { code: 1, stdout: '', stderr: 'unexpected command' }
  }
  return { calls, run }
}

/** Row config with every switch on unless the overrides say otherwise. */
function switchConfig(enabled = {}) {
  const ref = (value) => ({ get: () => value })
  const ptc = {}
  for (const key of ['ask', 'approval', 'jobs', 'agent', 'terminal']) ptc[key] = ref(enabled[key] !== false)
  return {
    layoutMemory: ref(true),
    aclRepair: ref(true),
    tempRepair: ref(enabled.tempRepair === true),
    ptc,
    keymap: {
      enabled: ref(enabled.keymap === true),
      enter: ref('send'),
      ctrlEnter: ref('newline'),
      shiftEnter: ref('steer'),
    },
  }
}

/** Row config with exactly one PTC option on. */
function onlyOption(option) {
  const enabled = { ask: false, approval: false, jobs: false, agent: false, terminal: false }
  enabled[option] = true
  return switchConfig(enabled)
}

test('host half is a single row named after the package', async () => {
  const host = await import(HOST)
  assert.equal(host.name, 'dsh-papercuts')
  assert.equal(typeof host.apply, 'function')
  // Every feature is an optional service, so the row never waits on one.
  assert.equal(host.inject, undefined)
})

test('a program that asks gets no deadline, one that does not keeps its budget', async () => {
  const host = await import(HOST)
  const runtime = fakeRuntime()
  const original = runtime.resolve
  const { ctx, injections } = fakeContext({ ptcRuntime: runtime })
  host.apply(ctx)
  assert.deepEqual(injections, [['ptcRuntime'], ['sandbox'], ['webServer']])
  assert.notEqual(runtime.resolve, original)
  const asks = runtime.resolve.call(runtime, {
    program: 'const answer = await tools.ask_user_question({ questions: [] })',
    timeoutMs: 120000,
  })
  assert.equal(asks.timeoutMs, null)
  const plain = runtime.resolve.call(runtime, {
    program: 'await tools.ops_bash({ command: "pwd" })',
    timeoutMs: 120000,
  })
  assert.equal(plain.timeoutMs, 120000)
})

test('an explicit null deadline stays null', async () => {
  const host = await import(HOST)
  const runtime = fakeRuntime()
  host.apply(fakeContext({ ptcRuntime: runtime }).ctx)
  const spec = runtime.resolve.call(runtime, {
    program: 'await tools.ask_user_question({ questions: [] })',
    timeoutMs: null,
  })
  assert.equal(spec.timeoutMs, null)
})

test('unloading restores the original resolve', async () => {
  const host = await import(HOST)
  const runtime = fakeRuntime()
  const original = runtime.resolve
  const { ctx, disposers } = fakeContext({ ptcRuntime: runtime })
  host.apply(ctx)
  for (const entry of disposers.reverse()) entry.dispose?.()
  assert.equal(runtime.resolve, original)
})

test('the health route is anonymous, loopback friendly and reports every feature', async () => {
  const host = await import(HOST)
  const routes = []
  const runtime = fakeRuntime()
  const { ctx } = fakeContext({ ptcRuntime: runtime, webServer: fakeServer(routes) })
  host.apply(ctx)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/dsh-papercuts/health')
  assert.equal(routes[0].auth, 'anonymous')
  const res = response()
  routes[0].handler({}, res)
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.loaded, true)
  assert.deepEqual(body.features.layoutMemory, { half: 'client', enabled: true })
  assert.deepEqual(body.features.ptc, { patched: true, options: { ask: true, approval: true, jobs: true, agent: true, terminal: true } })
  assert.deepEqual(body.features.aclRepair, { armed: false, enabled: true, repaired: [] })
  assert.deepEqual(body.features.tempRepair, { enabled: false, repaired: [] })
  assert.deepEqual(body.features.keymap, {
    half: 'client', enabled: false, enter: 'send', ctrlEnter: 'newline', shiftEnter: 'steer',
  })
})

test('a profile without the services still loads and reports inactive features', async () => {
  const host = await import(HOST)
  const routes = []
  const { ctx } = fakeContext({})
  host.apply(ctx)
  assert.equal(routes.length, 0)
  const servicesOnly = fakeContext({ webServer: fakeServer(routes) })
  host.apply(servicesOnly.ctx)
  assert.equal(routes.length, 1)
  const res = response()
  routes[0].handler({}, res)
  const body = JSON.parse(res.body)
  assert.equal(body.features.ptc.patched, false)
  assert.deepEqual(body.features.aclRepair.repaired, [])
})


test('the row config groups five PTC options, three standalone switches and the keymap options', async () => {
  const { Config } = await import(HOST)
  assert.equal(Config['~standard'].vendor, 'schemastery')
  assert.deepEqual(Object.keys(Config.dict).sort(), ['aclRepair', 'keymap', 'layoutMemory', 'ptc', 'tempRepair'])
  assert.deepEqual(Object.keys(Config.dict.ptc.dict).sort(), ['agent', 'approval', 'ask', 'jobs', 'terminal'])
  assert.deepEqual(Object.keys(Config.dict.keymap.dict).sort(), ['ctrlEnter', 'enabled', 'enter', 'shiftEnter'])
  const empty = Config['~standard'].validate(undefined)
  assert.equal(empty.issues, undefined)
  for (const key of ['layoutMemory', 'aclRepair']) {
    assert.equal(typeof empty.value[key].get, 'function')
    assert.equal(empty.value[key].get(), true)
  }
  assert.equal(empty.value.tempRepair.get(), false, 'temp repair defaults to off')
  assert.equal(Config.dict.tempRepair.meta.default, false)
  assert.equal(Config['~standard'].validate({ tempRepair: true }).value.tempRepair.get(), true)
  for (const key of ['ask', 'approval', 'jobs', 'agent', 'terminal']) {
    assert.equal(typeof empty.value.ptc[key].get, 'function')
    assert.equal(empty.value.ptc[key].get(), true)
    assert.equal(Config.dict.ptc.dict[key].meta.volatile, true)
  }
  const off = Config['~standard'].validate({ ptc: { ask: false }, layoutMemory: false })
  assert.equal(off.value.ptc.ask.get(), false)
  assert.equal(off.value.ptc.jobs.get(), true)
  assert.equal(off.value.layoutMemory.get(), false)
  assert.equal(Array.isArray(Config['~standard'].validate({ aclRepair: 'yes' }).issues), true)
  assert.equal(Array.isArray(Config['~standard'].validate({ ptc: { ask: 1 } }).issues), true)
  assert.equal(empty.value.keymap.enabled.get(), false, 'keymap override defaults to off')
  assert.equal(empty.value.keymap.enter.get(), 'send')
  assert.equal(empty.value.keymap.ctrlEnter.get(), 'newline')
  assert.equal(empty.value.keymap.shiftEnter.get(), 'steer')
  for (const key of ['enabled', 'enter', 'ctrlEnter', 'shiftEnter']) {
    assert.equal(Config.dict.keymap.dict[key].meta.volatile, true)
  }
  const custom = Config['~standard'].validate({ keymap: { enabled: true, enter: 'newline', ctrlEnter: 'send', shiftEnter: 'queue' } })
  assert.equal(custom.issues, undefined)
  assert.equal(custom.value.keymap.enabled.get(), true)
  assert.equal(custom.value.keymap.enter.get(), 'newline')
  assert.equal(custom.value.keymap.ctrlEnter.get(), 'send')
  assert.equal(custom.value.keymap.shiftEnter.get(), 'queue')
  assert.equal(Array.isArray(Config['~standard'].validate({ keymap: { enter: 'warp' } }).issues), true)
  assert.equal(Array.isArray(Config['~standard'].validate({ keymap: { enabled: 'yes' } }).issues), true)
  assert.equal(Array.isArray(Config['~standard'].validate({ keymap: [] }).issues), true)
  assert.match(JSON.stringify(Config.toJSON()), /\"volatile\":true/)
})

test('turning the switch off keeps the program budget', async () => {
  const host = await import(HOST)
  const runtime = fakeRuntime()
  const config = switchConfig({ ask: false })
  host.apply(fakeContext({ ptcRuntime: runtime }).ctx, config)
  const spec = runtime.resolve.call(runtime, {
    program: 'await tools.ask_user_question({ questions: [] })',
    timeoutMs: 120000,
  })
  assert.equal(spec.timeoutMs, 120000)
})

test('a switch turn-off survives after an in-place config update', async () => {
  const host = await import(HOST)
  const runtime = fakeRuntime()
  let askOn = true
  const ref = () => ({ get: () => askOn })
  const config = { layoutMemory: ref(), aclRepair: ref(), ptc: { ask: ref(), approval: ref(), jobs: ref(), agent: ref(), terminal: ref() } }
  host.apply(fakeContext({ ptcRuntime: runtime }).ctx, config)
  const ask = () => runtime.resolve.call(runtime, {
    program: 'await tools.ask_user_question({ questions: [] })',
    timeoutMs: 120000,
  }).timeoutMs
  assert.equal(ask(), null)
  // The Host writes the live reference in place; the patch reads it per call.
  askOn = false
  assert.equal(ask(), 120000)
})

test('each PTC option lifts the budget for its own call only', async () => {
  const host = await import(HOST)
  const cases = [
    ['ask', 'await tools.ask_user_question({ questions: [] })'],
    ['approval', 'await tools.ops_bash({ command: "pwd", sandbox_permissions: "danger-full-access", justification: "why" })'],
    ['jobs', 'await tools.job_output({ job_id: "j", wait: true })'],
    ['agent', 'await tools.wait_agent({ timeout_ms: 60000 })'],
    ['terminal', 'await tools.terminal_send({ sessionId: "t", text: "hi" })'],
  ]
  for (const [option, program] of cases) {
    const runtime = fakeRuntime()
    host.apply(fakeContext({ ptcRuntime: runtime }).ctx, onlyOption(option))
    assert.equal(runtime.resolve.call(runtime, { program, timeoutMs: 120000 }).timeoutMs, null, option + ' lifts its own call')
    assert.equal(runtime.resolve.call(runtime, { program: 'await tools.ops_bash({ command: "pwd" })', timeoutMs: 120000 }).timeoutMs, 120000, option + ' leaves other programs alone')
  }
  const runtime = fakeRuntime()
  host.apply(fakeContext({ ptcRuntime: runtime }).ctx, onlyOption('none'))
  assert.equal(runtime.resolve.call(runtime, { program: 'await tools.job_output({ job_id: "j", wait: true })', timeoutMs: 120000 }).timeoutMs, 120000)
})

test('armed turns on only once the wrapper is installed', async () => {
  const { createAclGuard } = await import(HOST)
  const report = { armed: false, repaired: [] }
  const guard = createAclGuard({ platform: 'win32', report })
  assert.equal(report.armed, false)
  createAclGuard({ platform: 'win32', report: { armed: false, repaired: [] } }).wrap({})
  const linux = { armed: false, repaired: [] }
  createAclGuard({ platform: 'linux', report: linux }).wrap({ confine: () => {} })
  assert.equal(linux.armed, false)
  const restore = guard.wrap(fakeSandbox(0))
  assert.equal(report.armed, true)
  restore()
  assert.equal(report.armed, false)
})

test('the temp repair stays off until its switch is on', async () => {
  const { createAclGuard, isTempGrantFailure } = await import(HOST)
  const tempFailure = () => {
    const error = new Error('sandbox-local: windows-acl temp grant materialization failed: SetNamedSecurityInfoW failed with 5')
    error.code = 'SANDBOX_PREPARATION_FAILED'
    return error
  }
  assert.equal(isTempGrantFailure(tempFailure()), true)
  assert.equal(isTempGrantFailure(preparationFailure()), false)
  assert.equal(isTempGrantFailure(null), false)

  const off = fakeCommands()
  const offGuard = createAclGuard({ platform: 'win32', run: off.run, tempdir: () => 'C:\\Temp' })
  const offSandbox = { async confine() { throw tempFailure() } }
  offGuard.wrap(offSandbox)
  await assert.rejects(offSandbox.confine([], { mode: 'workspace-write', workspaceRoot: process.cwd() }), /temp grant/)
  assert.equal(off.calls.length, 0)

  const on = fakeCommands()
  const tempReport = { repaired: [] }
  const guard = createAclGuard({ platform: 'win32', run: on.run, tempReport, tempdir: () => 'C:\\Temp', tempEnabled: () => true })
  let calls = 0
  const sandbox = {
    async confine(argv) {
      calls += 1
      if (calls === 1) throw tempFailure()
      return { argv, enforcement: 'partial' }
    },
  }
  const restore = guard.wrap(sandbox)
  const confined = await sandbox.confine(['cmd', '/c', 'exit', '0'], { mode: 'workspace-write', workspaceRoot: process.cwd() })
  assert.deepEqual(confined.argv, ['cmd', '/c', 'exit', '0'])
  assert.equal(calls, 2)
  assert.deepEqual(tempReport.repaired, ['C:\\Temp'])
  const grant = on.calls.find((call) => call.args.includes('/grant'))
  assert.ok(grant !== undefined)
  assert.deepEqual(grant.args, ['C:\\Temp', '/grant', '*S-1-5-21-976423000-1514336836-1992540057-1001:(OI)(CI)(WO)'])
  restore()
})

test('the ACL repair follows its switch', async () => {
  const { createAclGuard } = await import(HOST)
  const { calls, run } = fakeCommands()
  const guard = createAclGuard({ platform: 'win32', run, home: HOME, report: { armed: false, repaired: [] }, enabled: () => false })
  const failure = preparationFailure()
  const sandbox = { async confine() { throw failure } }
  guard.wrap(sandbox)
  await assert.rejects(sandbox.confine([], { mode: 'workspace-write', workspaceRoot: process.cwd() }), (error) => error === failure)
  assert.equal(calls.length, 0)
})
test('only the windows-acl workspace-grant failure is classified for repair', async () => {
  const { isWorkspaceGrantFailure } = await import(HOST)
  assert.equal(isWorkspaceGrantFailure(preparationFailure()), true)
  const unavailable = new Error('sandbox-local: no backend')
  unavailable.code = 'SANDBOX_UNAVAILABLE'
  assert.equal(isWorkspaceGrantFailure(unavailable), false)
  assert.equal(isWorkspaceGrantFailure(preparationFailure('windows-acl temp grant materialization failed')), false)
  assert.equal(isWorkspaceGrantFailure(null), false)
  assert.equal(isWorkspaceGrantFailure(new Error('boom')), false)
})

test('the repair grants WO to the signed-in SID and audits the old ACL', async () => {
  const { createAclGuard } = await import(HOST)
  const { calls, run } = fakeCommands()
  const report = { armed: false, repaired: [] }
  const guard = createAclGuard({ platform: 'win32', run, home: HOME, report })
  const root = 'E:\\ws'
  const result = await guard.repair(root)
  assert.deepEqual(result, { ok: true })
  assert.equal(report.armed, false, 'armed follows the wrapper, not the platform')
  assert.deepEqual(report.repaired, [root])
  assert.equal(calls.length, 3)
  assert.ok(calls[0].program.endsWith('whoami.exe'))
  assert.ok(calls[1].program.endsWith('icacls.exe'))
  assert.deepEqual(calls[1].args, [root])
  assert.deepEqual(calls[2].args, [root, '/grant', '*S-1-5-21-976423000-1514336836-1992540057-1001:(WO)'])
  const directory = join(HOME, 'dsh-papercuts', 'acl-backups')
  assert.equal(existsSync(directory), true)
  const audit = readdirSync(directory).filter((name) => name.endsWith('.txt'))
  assert.ok(audit.length > 0)
  assert.ok(audit.some((name) => readFileSync(join(directory, name), 'utf8').includes('# target: ' + root)))
})

test('the repair is attempted once per workspace root', async () => {
  const { createAclGuard } = await import(HOST)
  const { calls, run } = fakeCommands()
  const guard = createAclGuard({ platform: 'win32', run, home: HOME, report: { armed: false, repaired: [] } })
  const root = 'E:\\ws'
  await guard.repair(root)
  await guard.repair(root)
  assert.equal(calls.length, 3)
})

test('a failed grant leaves the reported state clean', async () => {
  const { createAclGuard } = await import(HOST)
  const { run } = fakeCommands({ grantCode: 5 })
  const report = { armed: false, repaired: [] }
  const guard = createAclGuard({ platform: 'win32', run, home: HOME, report })
  const result = await guard.repair('E:\\ws')
  assert.deepEqual(result, { ok: false, reason: 'grant' })
  assert.deepEqual(report.repaired, [])
})

test('the wrapper repairs, retries once and restores itself', async () => {
  const { createAclGuard } = await import(HOST)
  const { calls, run } = fakeCommands()
  const guard = createAclGuard({ platform: 'win32', run, home: HOME, report: { armed: false, repaired: [] } })
  const sandbox = fakeSandbox(1)
  const original = sandbox.confine
  const restore = guard.wrap(sandbox)
  assert.notEqual(sandbox.confine, original)
  assert.equal(guard.report.armed, true)
  const root = process.cwd()
  const confined = await sandbox.confine(['bash', '-lc', 'pwd'], { mode: 'workspace-write', workspaceRoot: root })
  assert.deepEqual(confined.argv, ['confined', 'bash', '-lc', 'pwd'])
  assert.equal(sandbox.calls.length, 2)
  assert.ok(calls.some((call) => call.args.includes('/grant')))
  restore()
  assert.equal(sandbox.confine, original)
  assert.equal(guard.report.armed, false)
})

test('the wrapper leaves every other failure fail-closed', async () => {
  const { createAclGuard } = await import(HOST)
  const { calls, run } = fakeCommands()
  const guard = createAclGuard({ platform: 'win32', run, home: HOME, report: { armed: false, repaired: [] } })
  const failing = {
    async confine() { throw preparationFailure('windows-acl temp grant materialization failed') },
  }
  guard.wrap(failing)
  await assert.rejects(failing.confine([], { mode: 'workspace-write', workspaceRoot: process.cwd() }), /temp grant/)
  assert.equal(calls.length, 0)
  const readOnly = {
    async confine() { throw preparationFailure() },
  }
  guard.wrap(readOnly)
  await assert.rejects(readOnly.confine([], { mode: 'read-only', workspaceRoot: process.cwd() }), /workspace grant/)
  assert.equal(calls.length, 0)
})

test('a failed repair rethrows the provider error unchanged', async () => {
  const { createAclGuard } = await import(HOST)
  const { run } = fakeCommands({ grantCode: 5 })
  const guard = createAclGuard({ platform: 'win32', run, home: HOME, report: { armed: false, repaired: [] } })
  const failure = preparationFailure()
  const sandbox = { async confine() { throw failure } }
  guard.wrap(sandbox)
  await assert.rejects(sandbox.confine([], { mode: 'workspace-write', workspaceRoot: process.cwd() }), (error) => error === failure)
})

test('the wrapper does nothing off Windows', async () => {
  const { createAclGuard } = await import(HOST)
  const { calls, run } = fakeCommands()
  const guard = createAclGuard({ platform: 'linux', run, home: HOME, report: { armed: false, repaired: [] } })
  const sandbox = fakeSandbox(1)
  const original = sandbox.confine
  const restore = guard.wrap(sandbox)
  assert.equal(sandbox.confine, original)
  restore()
  assert.equal(sandbox.confine, original)
  assert.equal(calls.length, 0)
})
