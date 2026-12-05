// @vitest-environment node
import test from 'node:test'
import assert from 'node:assert/strict'
import { emitPointer, fakeEnvironment, fakeFrame, fakeReact, loadClient, memoryStorage } from './harness.mjs'

function load() {
  const react = fakeReact()
  const { entry, module } = loadClient((name) => {
    if (name === 'react') return react.api
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return { Switch: function FakeSwitch(props) { return props } }
    throw new Error('unexpected module request: ' + name)
  })
  return { entry, module, react }
}

function internals() {
  return load().module.__internals
}

function stubGlobals() {
  const storage = memoryStorage()
  globalThis.window = {
    localStorage: storage,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
  }
  globalThis.document = {
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  return storage
}

test('bundle manifest: id, injected services, apply export', () => {
  const { entry, module } = load()
  assert.equal(entry.id, 'dsh-papercuts')
  assert.deepEqual(module.inject, ['slots', 'layout', 'locale'])
  assert.equal(typeof module.apply, 'function')
})

test('apply registers one invisible probe into shell.overlay', () => {
  const storage = stubGlobals()
  const { module, react } = load()
  const registrations = []
  const effects = []
  const form = {
    getSnapshot: () => ({ status: 'ready', value: { layoutMemory: true }, writable: true, revision: 1 }),
    subscribe: () => () => {},
    set: async () => true,
    mutate: async () => true,
  }
  const ctx = {
    layout: { panels: { setSidebar: () => {}, setRightbar: () => {} } },
    locale: { register: () => () => {} },
    slots: {
      inject: (ownerKey, callback) => { registrations.push({ ownerKey }); return callback() },
      register: (options, Component) => { registrations.push({ options, Component }); return () => {} },
    },
    inject: (deps, callback) => {
      callback({ get: () => ({ get: () => form }), effect: (fn) => { fn(); return () => {} } }, {})
      return { dispose() {} }
    },
    effect: (fn, label) => { const disposer = fn(); effects.push({ label, disposer }); return () => {} },
  }
  module.apply(ctx)
  assert.equal(registrations[0].ownerKey, 'shell.overlay')
  const registered = registrations[1]
  assert.equal(registered.options.name, 'shell.overlay')
  assert.equal(registered.options.id, 'papercuts-layout-memory')
  assert.equal(registered.options.order, 200)
  const injected = registered.options.inject()
  assert.equal(typeof injected.attach, 'function')
  assert.equal(registered.Component({ attach: injected.attach }), null)
  assert.equal(react.effects.length, 1)
  assert.deepEqual(react.effects[0].deps, [injected.attach])
  assert.ok(effects.some(entry => entry.label === 'papercuts: teardown'))
  assert.ok(effects.some(entry => entry.label === 'papercuts: probe'))
  assert.ok(effects.some(entry => entry.label === 'papercuts: switches'))
  const panel = registrations.find(entry => entry.options?.name === 'plugins.bundle.config')
  assert.equal(panel.options.key, 'dsh-papercuts')
  assert.equal(panel.options.locale, 'dsh-papercuts')
  assert.equal(typeof panel.Component, 'function')
  assert.ok(storage)
})


test('the switch store follows the shared form and detaches cleanly', async () => {
  const { createSwitchStore } = internals()
  const store = createSwitchStore()
  const snapshots = []
  store.subscribe(() => snapshots.push(store.getSnapshot()))
  assert.equal(store.getSnapshot(), undefined)
  assert.equal(await store.set(['layoutMemory'], true), false)
  const listeners = []
  const writes = []
  const form = {
    getSnapshot: () => ({ status: 'ready', value: { layoutMemory: false }, writable: true }),
    subscribe: (listener) => {
      listeners.push(listener)
      return () => { listeners.splice(listeners.indexOf(listener), 1) }
    },
    mutate: async (ops) => { writes.push(ops); return true },
  }
  store.attach(form)
  assert.equal(listeners.length, 1)
  assert.equal(store.getSnapshot().value.layoutMemory, false)
  assert.equal(snapshots.length, 1)
  assert.equal(await store.set(['layoutMemory'], true), true)
  assert.deepEqual(writes, [[{ op: 'set', path: ['layoutMemory'], value: true }]])
  store.detach()
  assert.equal(store.getSnapshot(), undefined)
  assert.equal(listeners.length, 0)
  assert.equal(snapshots.length, 2)
})

test('the switch panel renders one collapsible card per layer', () => {
  const { module } = load()
  const tree = module.__internals.FeatureSwitches({ view: 'page', t: (key) => key })
  const cards = tree.children.filter((child) => child !== null)
  assert.equal(cards.length, 3)
  assert.deepEqual(cards.map((card) => card.children[0].children[0].children[0].children[0]), ['layerUi', 'layerAgent', 'layerSystem'])
  assert.deepEqual(cards.map((card) => card.children[1].children.length), [1, 5, 2])
  assert.deepEqual(cards.flatMap((card) => card.children[1].children.map((row) => row.children[0].children[0].children[0])), [
    'layoutMemory', 'ptcAsk', 'ptcApproval', 'ptcJobs', 'ptcAgent', 'ptcTerminal', 'aclRepair', 'tempRepair',
  ])
  for (const card of cards) {
    const head = card.children[0]
    assert.equal(head.type, 'button')
    assert.equal(head.props['aria-expanded'], true)
  }
  const control = cards[1].children[1].children[0].children[1].children[0]
  assert.equal(typeof control.type, 'function')
  assert.equal(control.props.checked, true)
  assert.equal(control.props.disabled, true)
  assert.equal(module.__internals.FeatureSwitches({ view: 'summary', t: (key) => key }), null)
})
test('the card stylesheet replaces the tag a previous load left behind', () => {
  const { module } = load()
  const created = []
  const removed = []
  const existing = { remove: () => removed.push('old') }
  const doc = {
    head: {
      querySelectorAll: () => [existing],
      appendChild: (node) => created.push(node),
    },
    createElement: (tag) => ({ tag, dataset: {}, textContent: '', remove: () => removed.push('new') }),
  }
  const dispose = module.__internals.injectStyles(doc)
  assert.equal(removed.length, 1)
  assert.equal(created.length, 1)
  assert.equal(created[0].tag, 'style')
  assert.equal(created[0].dataset.pluginCss, 'dsh-papercuts')
  assert.match(created[0].textContent, /dsh-papercuts-card/)
  assert.equal(typeof module.__internals.injectStyles({ __ModuleLoader__: 1 }), 'function')
  dispose()
  assert.deepEqual(removed, ['old', 'new'])
})

test('resolveActions feature-detects the private action set', () => {
  const { resolveActions } = internals()
  const panels = { setSidebar: () => {}, setRightbar: () => {} }
  assert.deepEqual(Object.keys(resolveActions({ panels })).sort(), ['setRightbar', 'setSidebar'])
  assert.equal(resolveActions({}), null)
  assert.equal(resolveActions({ panels: { setSidebar: () => {} } }), null)
  assert.equal(resolveActions(null), null)
})

test('parseColumns reads the three-column inline template', () => {
  const { parseColumns } = internals()
  assert.deepEqual(parseColumns('280px minmax(400px, 1fr) minmax(0px, 720px)'), { sidebar: 280, rightbar: 720 })
  assert.deepEqual(parseColumns('340px minmax(0px, 1fr) minmax(0px, 0px)'), { sidebar: 340, rightbar: 0 })
  assert.deepEqual(parseColumns(' 420px   minmax(400px, 1fr)  minmax(0px, 1120px) '), { sidebar: 420, rightbar: 1120 })
  assert.equal(parseColumns(''), null)
  assert.equal(parseColumns('minmax(400px, 1fr)'), null)
  assert.equal(parseColumns(undefined), null)
})

test('preferences round-trip, validation and the legacy v1 shape', () => {
  const { STORAGE_KEY, readPreferences, writePreferences } = internals()
  const storage = memoryStorage()
  assert.deepEqual(readPreferences(storage), { left: null, right: null })
  writePreferences(storage, { left: 340, right: 900 })
  assert.deepEqual(readPreferences(storage), { left: 340, right: 900 })
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), { v: 1, left: 340, right: 900 })
  storage.setItem(STORAGE_KEY, '{not json')
  assert.deepEqual(readPreferences(storage), { left: null, right: null })
  storage.setItem(STORAGE_KEY, JSON.stringify({ v: 2, left: 340 }))
  assert.deepEqual(readPreferences(storage), { left: null, right: null })
  storage.setItem(STORAGE_KEY, JSON.stringify({ v: 1, left: 9000, right: 720 }))
  assert.deepEqual(readPreferences(storage), { left: 420, right: 720 })
  // The first build stored the right width with the viewport it was captured on.
  storage.setItem(STORAGE_KEY, JSON.stringify({ v: 1, left: 340, right: { px: 900, viewport: 1600 } }))
  assert.deepEqual(readPreferences(storage), { left: 340, right: 900 })
  assert.deepEqual(readPreferences(null), { left: null, right: null })
  const throwing = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
  assert.deepEqual(readPreferences(throwing), { left: null, right: null })
  writePreferences(throwing, { left: 300, right: null })
})

function controllerEnv(options = {}) {
  const frame = fakeFrame(options.frame)
  const storage = memoryStorage(options.storage)
  const calls = []
  const actions = options.actions === null ? null : {
    setSidebar: (px) => { calls.push(['setSidebar', px]) },
    setRightbar: (px) => { calls.push(['setRightbar', px]) },
  }
  const env = fakeEnvironment({ frame, storage })
  const { createController, STORAGE_KEY } = internals()
  const controller = createController({
    doc: env.doc,
    win: env.win,
    storage,
    actions,
  })
  return { frame, storage, calls, env, controller, STORAGE_KEY }
}

test('controller restores both widths on start', () => {
  const storage = memoryStorage({
    [internals().STORAGE_KEY]: JSON.stringify({ v: 1, left: 340, right: 720 }),
  })
  const frame = fakeFrame()
  const env = fakeEnvironment({ frame, storage })
  const calls = []
  const { createController } = internals()
  const controller = createController({ doc: env.doc, win: env.win, storage, actions: {
    setSidebar: (px) => { calls.push(['setSidebar', px]) },
    setRightbar: (px) => { calls.push(['setRightbar', px]) },
  } })
  controller.start()
  env.flushFrames()
  assert.deepEqual(calls, [['setSidebar', 340], ['setRightbar', 720]])
  controller.stop()
  assert.equal(env.listeners.length, 0)
  assert.ok(env.observers.every(observer => observer.disconnected))
})

test('controller skips the sidebar width while the sidebar is collapsed', () => {
  const frame = fakeFrame({ collapsed: true })
  const storage = memoryStorage({ [internals().STORAGE_KEY]: JSON.stringify({ v: 1, left: 340, right: 600 }) })
  const calls = []
  const env = fakeEnvironment({ frame, storage })
  const { createController } = internals()
  const controller = createController({ doc: env.doc, win: env.win, storage, actions: {
    setSidebar: (px) => calls.push(['setSidebar', px]),
    setRightbar: (px) => calls.push(['setRightbar', px]),
  } })
  controller.start()
  assert.deepEqual(calls, [['setRightbar', 600]])
  controller.stop()
})

test('controller records a dragged sidebar width after the gesture settles', () => {
  const { frame, storage, calls, env, controller, STORAGE_KEY } = controllerEnv({
    storage: {},
  })
  controller.start()
  env.flushFrames()
  frame.style.gridTemplateColumns = '380px minmax(400px, 1fr) minmax(0px, 720px)'
  emitPointer(env.listeners, 'pointerdown', 'sidebar')
  emitPointer(env.listeners, 'pointerup', 'sidebar')
  env.flushFrames()
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), {
    v: 1,
    left: 380,
    right: null,
  })
  controller.stop()
})

test('controller records a dragged right panel width', () => {
  const { frame, storage, env, controller, STORAGE_KEY } = controllerEnv({ storage: {} })
  controller.start()
  env.flushFrames()
  frame.style.gridTemplateColumns = '280px minmax(400px, 1fr) minmax(0px, 800px)'
  emitPointer(env.listeners, 'pointerdown', 'rightbar')
  emitPointer(env.listeners, 'pointerup', 'rightbar')
  env.flushFrames()
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), {
    v: 1,
    left: null,
    right: 800,
  })
  controller.stop()
})

test('controller ignores fullscreen right panels and closed tracks', () => {
  const fullscreen = controllerEnv({ frame: { fullscreen: true }, storage: {} })
  fullscreen.controller.start()
  fullscreen.env.flushFrames()
  const { STORAGE_KEY } = fullscreen
  fullscreen.frame.style.gridTemplateColumns = '280px minmax(400px, 1fr) minmax(0px, 1200px)'
  emitPointer(fullscreen.env.listeners, 'pointerdown', 'rightbar')
  emitPointer(fullscreen.env.listeners, 'pointerup', 'rightbar')
  fullscreen.env.flushFrames()
  assert.equal(fullscreen.storage.getItem(STORAGE_KEY), null)
  fullscreen.controller.stop()

  const closedTrack = controllerEnv({ storage: {} })
  closedTrack.controller.start()
  closedTrack.env.flushFrames()
  closedTrack.frame.style.gridTemplateColumns = '280px minmax(0px, 1fr) minmax(0px, 0px)'
  emitPointer(closedTrack.env.listeners, 'pointerdown', 'rightbar')
  emitPointer(closedTrack.env.listeners, 'pointerup', 'rightbar')
  closedTrack.env.flushFrames()
  assert.equal(closedTrack.storage.getItem(closedTrack.STORAGE_KEY), null)
  closedTrack.controller.stop()
})

test('controller re-applies the sidebar width when the sidebar reopens', () => {
  const frame = fakeFrame({ collapsed: true })
  const storage = memoryStorage({ [internals().STORAGE_KEY]: JSON.stringify({ v: 1, left: 340, right: null }) })
  const calls = []
  const env = fakeEnvironment({ frame, storage })
  const { createController } = internals()
  const controller = createController({ doc: env.doc, win: env.win, storage, actions: {
    setSidebar: (px) => calls.push(['setSidebar', px]),
    setRightbar: (px) => calls.push(['setRightbar', px]),
  } })
  controller.start()
  env.flushFrames()
  assert.deepEqual(calls, [])
  const observer = env.observers[0]
  frame.removeAttribute('data-sidebar-collapsed')
  observer.callback()
  env.flushFrames()
  assert.deepEqual(calls, [['setSidebar', 340]])
  controller.stop()
})

test('controller replays the right width when the frame widens again', () => {
  const frame = fakeFrame({ width: 1200 })
  const storage = memoryStorage({ [internals().STORAGE_KEY]: JSON.stringify({ v: 1, left: null, right: 900 }) })
  const calls = []
  const env = fakeEnvironment({ frame, storage })
  const { createController } = internals()
  const controller = createController({ doc: env.doc, win: env.win, storage, actions: {
    setSidebar: (px) => calls.push(['setSidebar', px]),
    setRightbar: (px) => calls.push(['setRightbar', px]),
  } })
  controller.start()
  env.flushFrames()
  // The load-time restore already clamped against the narrow frame.
  assert.deepEqual(calls, [['setRightbar', 900]])
  calls.length = 0
  frame.width = 1600
  env.resizeObservers[0].callback()
  env.flushFrames()
  assert.deepEqual(calls, [['setRightbar', 900]])
  controller.stop()
  assert.ok(env.resizeObservers.every(observer => observer.disconnected))
})

test('controller skips the replay while a drag owns the width', () => {
  const { frame, calls, env, controller } = controllerEnv({
    frame: { width: 1200 },
    storage: { [internals().STORAGE_KEY]: JSON.stringify({ v: 1, left: null, right: 900 }) },
  })
  controller.start()
  env.flushFrames()
  calls.length = 0
  emitPointer(env.listeners, 'pointerdown', 'rightbar')
  frame.width = 1600
  env.resizeObservers[0].callback()
  env.flushFrames()
  assert.deepEqual(calls, [])
  controller.stop()
})

test('controller records the rendered right width, not the template ceiling', () => {
  const { frame, storage, env, controller, STORAGE_KEY } = controllerEnv({ storage: {} })
  controller.start()
  env.flushFrames()
  frame.style.gridTemplateColumns = '280px minmax(400px, 1fr) minmax(0px, 900px)'
  frame.computed = '280px 480px 440px'
  emitPointer(env.listeners, 'pointerdown', 'rightbar')
  emitPointer(env.listeners, 'pointerup', 'rightbar')
  env.flushFrames()
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), { v: 1, left: null, right: 440 })
  controller.stop()
})

test('controller records the right width while the sidebar is collapsed', () => {
  const { frame, storage, env, controller, STORAGE_KEY } = controllerEnv({
    frame: { collapsed: true },
    storage: {},
  })
  controller.start()
  env.flushFrames()
  frame.style.gridTemplateColumns = '0px minmax(400px, 1fr) minmax(0px, 700px)'
  emitPointer(env.listeners, 'pointerdown', 'rightbar')
  emitPointer(env.listeners, 'pointerup', 'rightbar')
  env.flushFrames()
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), { v: 1, left: null, right: 700 })
  controller.stop()
})

test('controller degrades to record-only without layout actions', () => {
  const { frame, storage, env, controller, STORAGE_KEY } = controllerEnv({ storage: {}, actions: null })
  controller.start()
  env.flushFrames()
  frame.style.gridTemplateColumns = '360px minmax(400px, 1fr) minmax(0px, 720px)'
  emitPointer(env.listeners, 'pointerdown', 'sidebar')
  emitPointer(env.listeners, 'pointerup', 'sidebar')
  env.flushFrames()
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), { v: 1, left: 360, right: null })
  controller.stop()
})
