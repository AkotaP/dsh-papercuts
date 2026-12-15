// @vitest-environment node
import test from 'node:test'
import assert from 'node:assert/strict'
import { emitPointer, fakeEnvironment, fakeFrame, fakeReact, loadClient, memoryStorage } from './harness.mjs'

function load(windowExtras = {}) {
  const react = fakeReact()
  const { entry, module } = loadClient((name) => {
    if (name === 'react') return react.api
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return { Switch: function FakeSwitch(props) { return props } }
    throw new Error('unexpected module request: ' + name)
  }, windowExtras)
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
  assert.ok(effects.some(entry => entry.label === 'papercuts: keymap teardown'))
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

test('the switch panel tabs between modules and renders only the active one', () => {
  const { module } = load()
  const tree = module.__internals.FeatureSwitches({ view: 'page', t: (key) => key })
  const parts = tree.children.filter((child) => child !== null)
  assert.equal(parts.length, 2)
  const tabs = parts[0]
  assert.equal(tabs.props.className, 'dsh-papercuts-tabs')
  assert.equal(tabs.props.role, 'tablist')
  assert.deepEqual(tabs.children.map((tab) => tab.children[0]), ['layerUi', 'layerAgent', 'layerSystem'])
  assert.deepEqual(tabs.children.map((tab) => tab.props['aria-selected']), [true, false, false])
  const panel = parts[1]
  assert.equal(panel.type, 'section')
  assert.equal(panel.props.className, 'dsh-papercuts-card')
  assert.equal(panel.props.role, 'tabpanel')
  assert.equal(panel.children[0].children[0].children[0], 'layerUi')
  const rows = panel.children[1].children
  assert.equal(rows.length, 1)
  assert.equal(rows[0].children[0].children[0].children[0], 'layoutMemory')
  const control = rows[0].children[1].children[0]
  assert.equal(typeof control.type, 'function')
  assert.equal(control.props.checked, true)
  assert.equal(control.props.disabled, true)
  assert.equal(module.__internals.FeatureSwitches({ view: 'summary', t: (key) => key }), null)
})

test('the conversation module groups PTC and keymap under collapsible entries', () => {
  const storage = memoryStorage({ 'dsh-papercuts.module.v1': 'agent' })
  {
    const { module } = load({ localStorage: storage })
    const tree = module.__internals.FeatureSwitches({ view: 'page', t: (key) => key })
    const panel = tree.children.filter((child) => child !== null)[1]
    assert.equal(panel.children[0].children[0].children[0], 'layerAgent')
    const groups = panel.children[1].children
    assert.equal(groups.length, 2)
    assert.equal(groups[0].children[0].props.className, 'dsh-papercuts-groupHead')
    assert.equal(groups[0].children[0].props['aria-expanded'], true)
    assert.equal(groups[0].children[0].children[0].children[0].children[0], 'groupPtc')
    assert.equal(groups[0].children[1].children.length, 5)
    assert.deepEqual(groups[0].children[1].children.map((row) => row.children[0].children[0].children[0]), [
      'ptcAsk', 'ptcApproval', 'ptcJobs', 'ptcAgent', 'ptcTerminal',
    ])
    assert.equal(groups[1].children[0].children[0].children[0].children[0], 'groupKeymap')
    const keymapRows = groups[1].children[1].children
    assert.deepEqual(keymapRows.map((row) => row.children[0].children[0].children[0]), [
      'keymapEnabled', 'keymapEnter', 'keymapCtrlEnter', 'keymapShiftEnter',
    ])
    const switchControl = keymapRows[0].children[1].children[0]
    assert.equal(typeof switchControl.type, 'function')
    assert.equal(switchControl.props.checked, true)
    assert.equal(switchControl.props.disabled, true)
    const selectControl = keymapRows[1].children[1].children[0]
    assert.equal(selectControl.type, module.__internals.BehaviorSelect)
    assert.equal(selectControl.props.value, 'send')
    assert.equal(selectControl.props.disabled, true)
    assert.deepEqual(selectControl.props.options.map((option) => option.id), ['send', 'newline', 'steer', 'queue'])
    assert.deepEqual(selectControl.props.options.map((option) => option.label), ['behaviorSend', 'behaviorNewline', 'behaviorSteer', 'behaviorQueue'])
    const select = module.__internals.BehaviorSelect(selectControl.props)
    assert.equal(select.type, 'select')
    assert.equal(select.props.value, 'send')
    assert.equal(select.props.disabled, true)
    assert.deepEqual(select.children.map((option) => option.props.value), ['send', 'newline', 'steer', 'queue'])
    assert.equal(keymapRows[2].children[1].children[0].props.value, 'newline')
    assert.equal(keymapRows[3].children[1].children[0].props.value, 'steer')

    storage.setItem('dsh-papercuts.cards.v1', JSON.stringify({ keymap: true }))
    const collapsedTree = module.__internals.FeatureSwitches({ view: 'page', t: (key) => key })
    const collapsedPanel = collapsedTree.children.filter((child) => child !== null)[1]
    const collapsedKeymap = collapsedPanel.children[1].children[1]
    assert.equal(collapsedKeymap.children[0].props['aria-expanded'], false)
    assert.equal(collapsedKeymap.children[1], null)

    storage.setItem('dsh-papercuts.module.v1', 'system')
    const systemTree = module.__internals.FeatureSwitches({ view: 'page', t: (key) => key })
    const systemPanel = systemTree.children.filter((child) => child !== null)[1]
    assert.equal(systemPanel.children[0].children[0].children[0], 'layerSystem')
    const systemGroups = systemPanel.children[1].children
    assert.equal(systemGroups.length, 1)
    assert.equal(systemGroups[0].children[0].children[0].children[0].children[0], 'groupAcl')
    assert.deepEqual(systemGroups[0].children[1].children.map((row) => row.children[0].children[0].children[0]), [
      'aclRepair', 'tempRepair',
    ])
  }
})

test('the keymap select uses the theme-aware primitives menu when available', () => {
  const react = fakeReact()
  const { module } = loadClient((name) => {
    if (name === 'react') return react.api
    if (name === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        Switch: function FakeSwitch(props) { return props },
        Menu: function FakeMenu(props) { return props },
        IconChevronDownOutlineRegular: function FakeChevron(props) { return props },
      }
    }
    throw new Error('unexpected module request: ' + name)
  })
  const options = [
    { id: 'send', label: '发送' },
    { id: 'newline', label: '换行' },
    { id: 'steer', label: '插话' },
    { id: 'queue', label: '排队' },
  ]
  const element = module.__internals.BehaviorSelect({
    label: '回车', value: 'newline', options, disabled: false, onChange: () => {},
  })
  assert.equal(element.type.name, 'FakeMenu')
  assert.equal(element.props.open, false)
  assert.equal(element.props.selectedId, 'newline')
  assert.deepEqual(element.props.items, options)
  assert.equal(element.props.align, 'end')
  assert.equal(element.props.portal, true)
  assert.equal(element.props.anchor.type, 'button')
  assert.equal(element.props.anchor.props['aria-label'], '回车')
  assert.equal(element.props.anchor.props.disabled, false)
  assert.equal(element.props.anchor.children[0].children[0], '换行')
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

function keyEvent(overrides = {}) {
  return {
    key: 'Enter', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
    repeat: false, isComposing: false, keyCode: 13, target: null,
    prevented: false, stopped: false, immediate: false,
    preventDefault() { this.prevented = true },
    stopPropagation() { this.stopped = true },
    stopImmediatePropagation() { this.immediate = true },
    getModifierState: () => false,
    ...overrides,
  }
}

function keymapEnv(options = {}) {
  const docListeners = []
  const execCalls = []
  let menuOpen = false
  const doc = {
    querySelector: (selector) => (selector === '[data-menu-material]' && menuOpen ? {} : null),
    addEventListener: (type, handler, capture) => docListeners.push({ type, handler, capture }),
    removeEventListener: (type, handler, capture) => {
      const index = docListeners.findIndex(entry => entry.type === type && entry.handler === handler && entry.capture === capture)
      if (index !== -1) docListeners.splice(index, 1)
    },
    execCommand: (command, ui, value) => {
      execCalls.push([command, ui, value])
      return options.execResult !== undefined ? options.execResult : true
    },
  }
  class FakeKeyboardEvent {
    constructor(type, init) {
      this.type = type
      Object.assign(this, init)
      this.prevented = false
    }
    preventDefault() { this.prevented = true }
  }
  class FakeInputEvent {
    constructor(type, init) { this.type = type; Object.assign(this, init) }
  }
  const dispatched = []
  const root = {
    isContentEditable: true,
    textContent: options.text !== undefined ? options.text : 'hello',
    attrs: new Set(options.attrs ?? []),
    hasAttribute(name) { return this.attrs.has(name) },
    getAttribute(name) { return name === 'contenteditable' ? 'true' : null },
    closest(selector) { return selector === '[data-composer-input]' ? this : null },
    dispatchEvent(event) {
      dispatched.push(event)
      if (typeof options.onDispatch === 'function') options.onDispatch(event)
      return true
    },
  }
  const win = { KeyboardEvent: FakeKeyboardEvent, InputEvent: FakeInputEvent }
  const config = options.config ?? { enabled: true, enter: 'send', ctrlEnter: 'newline', shiftEnter: 'steer' }
  const busy = { value: options.busyEnter ?? 'queue' }
  const { createKeymapController } = internals()
  const controller = createKeymapController({
    doc, win, getConfig: () => config, getBusyEnter: () => busy.value,
  })
  return {
    doc, win, root, controller, config, busy, docListeners, execCalls, dispatched,
    setMenuOpen: (value) => { menuOpen = value },
  }
}

test('keymap config defaults are off and invalid behavior values fall back', () => {
  const { readKeymap, KEYMAP_DEFAULTS } = internals()
  assert.deepEqual(readKeymap(undefined), KEYMAP_DEFAULTS)
  assert.deepEqual(readKeymap({ value: { keymap: { enabled: true } } }), {
    enabled: true, enter: 'send', ctrlEnter: 'newline', shiftEnter: 'steer',
  })
  assert.equal(readKeymap({ value: { keymap: { enabled: true, enter: 'warp' } } }).enter, 'send')
  assert.equal(readKeymap({ value: { keymap: { enabled: 'yes' } } }).enabled, false)
  assert.equal(readKeymap({ value: { keymap: { enabled: true, ctrlEnter: 'queue', shiftEnter: 'newline' } } }).ctrlEnter, 'queue')
})

test('Enter gestures classify plain, Ctrl/Cmd and Shift combinations', () => {
  const { classifyEnterGesture } = internals()
  assert.equal(classifyEnterGesture(keyEvent()), 'enter')
  assert.equal(classifyEnterGesture(keyEvent({ ctrlKey: true })), 'ctrlEnter')
  assert.equal(classifyEnterGesture(keyEvent({ metaKey: true })), 'ctrlEnter')
  assert.equal(classifyEnterGesture(keyEvent({ shiftKey: true })), 'shiftEnter')
  assert.equal(classifyEnterGesture(keyEvent({ shiftKey: true, ctrlKey: true })), null)
  assert.equal(classifyEnterGesture(keyEvent({ ctrlKey: true, metaKey: true })), null)
  assert.equal(classifyEnterGesture(keyEvent({ altKey: true })), null)
  assert.equal(classifyEnterGesture(keyEvent({ key: 'a' })), null)
  assert.equal(classifyEnterGesture(keyEvent({ getModifierState: (name) => name === 'AltGraph' })), null)
})

test('a disabled keymap switch leaves every Enter gesture to DSH', () => {
  const env = keymapEnv({ config: { enabled: false, enter: 'newline', ctrlEnter: 'newline', shiftEnter: 'newline' } })
  const event = keyEvent({ target: env.root })
  env.controller.handleKeyDown(event)
  assert.equal(event.prevented, false)
  assert.equal(env.dispatched.length, 0)
  assert.equal(env.execCalls.length, 0)
})

test('the enabled keymap intercepts gestures and applies the configured behavior', () => {
  const env = keymapEnv({ text: 'hello' })
  const plain = keyEvent({ target: env.root })
  env.controller.handleKeyDown(plain)
  assert.equal(plain.prevented, true)
  assert.equal(plain.immediate, true)
  assert.equal(env.dispatched.length, 1)
  assert.equal(env.dispatched[0].key, 'Enter')
  assert.equal(env.dispatched[0].ctrlKey, false)
  assert.equal(env.dispatched[0].shiftKey, false)

  env.dispatched.length = 0
  const ctrl = keyEvent({ target: env.root, ctrlKey: true })
  env.controller.handleKeyDown(ctrl)
  assert.equal(ctrl.prevented, true)
  assert.equal(env.dispatched.length, 1)
  assert.equal(env.dispatched[0].key, 'Enter')
  assert.equal(env.dispatched[0].shiftKey, true, 'newline rides DSH native Shift+Enter line-break handling')
  assert.equal(env.dispatched[0].ctrlKey, false)

  env.dispatched.length = 0
  const shift = keyEvent({ target: env.root, shiftKey: true })
  env.controller.handleKeyDown(shift)
  assert.equal(shift.prevented, true)
  assert.equal(env.dispatched.length, 1)
  assert.equal(env.dispatched[0].ctrlKey, true, 'steer while busyEnter is queue uses accelerated Enter')
})

test('queue and steer resolve the synthetic Enter flag under the busy-Enter preference', () => {
  const run = (action, busyEnter, text) => {
    const env = keymapEnv({
      config: { enabled: true, enter: action, ctrlEnter: 'newline', shiftEnter: 'newline' },
      busyEnter,
      text,
    })
    env.controller.handleKeyDown(keyEvent({ target: env.root }))
    return env.dispatched[0].ctrlKey
  }
  assert.equal(run('queue', 'queue', 'hi'), false)
  assert.equal(run('queue', 'steer', 'hi'), true)
  assert.equal(run('steer', 'queue', 'hi'), true)
  assert.equal(run('steer', 'steer', 'hi'), false)
  assert.equal(run('steer', 'queue', ''), true, 'empty draft steer keeps the queue-steer gesture')
  assert.equal(run('queue', 'steer', ''), false, 'empty draft queue must not steer the queue')
})

test('the keymap stands aside during composition, open menus and non-composer targets', () => {
  const composing = keymapEnv()
  const composingEvent = keyEvent({ target: composing.root, isComposing: true })
  composing.controller.handleKeyDown(composingEvent)
  assert.equal(composingEvent.prevented, false)
  const legacy = keyEvent({ target: composing.root, keyCode: 229 })
  composing.controller.handleKeyDown(legacy)
  assert.equal(legacy.prevented, false)
  const marking = keymapEnv({ attrs: ['data-composer-composing'] })
  const markingEvent = keyEvent({ target: marking.root })
  marking.controller.handleKeyDown(markingEvent)
  assert.equal(markingEvent.prevented, false)
  const menu = keymapEnv()
  menu.setMenuOpen(true)
  const menuEvent = keyEvent({ target: menu.root })
  menu.controller.handleKeyDown(menuEvent)
  assert.equal(menuEvent.prevented, false)
  const outside = keymapEnv()
  const outsideEvent = keyEvent({ target: { closest: () => null } })
  outside.controller.handleKeyDown(outsideEvent)
  assert.equal(outsideEvent.prevented, false)
  const inert = keymapEnv({ attrs: [] })
  inert.root.isContentEditable = false
  inert.root.getAttribute = () => 'false'
  const inertEvent = keyEvent({ target: inert.root })
  inert.controller.handleKeyDown(inertEvent)
  assert.equal(inertEvent.prevented, false)
})

test('sends ignore key repeat while newline keeps its own synthetic gesture', () => {
  const repeat = keymapEnv()
  const repeated = keyEvent({ target: repeat.root, repeat: true })
  repeat.controller.handleKeyDown(repeated)
  assert.equal(repeated.prevented, true)
  assert.equal(repeat.dispatched.length, 0)
  const newline = keymapEnv({
    config: { enabled: true, enter: 'newline', ctrlEnter: 'newline', shiftEnter: 'newline' },
  })
  newline.controller.handleKeyDown(keyEvent({ target: newline.root, repeat: true }))
  assert.equal(newline.dispatched.length, 1)
  assert.equal(newline.dispatched[0].shiftKey, true)
})

test('the synthetic Enter is not intercepted a second time and stop removes the listener', () => {
  const env = keymapEnv({
    onDispatch: () => {
      for (const entry of [...env.docListeners]) entry.handler(keyEvent({ target: env.root }))
    },
  })
  env.controller.start()
  assert.equal(env.docListeners.length, 1)
  assert.equal(env.docListeners[0].type, 'keydown')
  assert.equal(env.docListeners[0].capture, true)
  env.docListeners[0].handler(keyEvent({ target: env.root }))
  assert.equal(env.dispatched.length, 1, 'the synthetic keydown must not recurse')
  env.controller.stop()
  assert.equal(env.docListeners.length, 0)
})

test('readBusyEnter follows the conversation form and falls back to queue', () => {
  const { readBusyEnter } = internals()
  assert.equal(readBusyEnter(undefined), 'queue')
  assert.equal(readBusyEnter({ get: () => ({ getSnapshot: () => ({ value: { busyEnter: 'steer' } }) }) }), 'steer')
  assert.equal(readBusyEnter({ get: () => ({ getSnapshot: () => ({ value: { busyEnter: 'queue' } }) }) }), 'queue')
  assert.equal(readBusyEnter({ get: () => ({ getSnapshot: () => ({ value: undefined }) }) }), 'queue')
  assert.equal(readBusyEnter({ get: () => { throw new Error('missing') } }), 'queue')
})
