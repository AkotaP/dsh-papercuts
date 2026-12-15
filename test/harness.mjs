/**
 * Offline harness: loads the shipped client bundle into a stub module table.
 * No browser, no DSH, no network.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Load lib/client.js as a browser bundle.
 * @param {(name: string) => unknown} requireImpl - module-table stub.
 * @param {Record<string, unknown>} [windowExtras] - extra browser-window fields (localStorage, observers…).
 * @returns {{ entry: { id: string, factory: Function }, module: Record<string, any> }} captured entry and exports.
 */
export function loadClient(requireImpl, windowExtras = {}) {
  const path = fileURLToPath(new URL('../lib/client.js', import.meta.url))
  const code = readFileSync(path, 'utf8')
  let entry = null
  const loader = { load: (candidate) => { entry = candidate } }
  new Function('window', code)({ __ModuleLoader__: loader, ...windowExtras })
  if (entry === null) throw new Error('client bundle did not call __ModuleLoader__.load')
  return { entry, module: entry.factory(requireImpl) }
}

/**
 * Minimal React stub. The bundle only calls useEffect on its probe; tests drive
 * the effect callback explicitly.
 * @returns {{ effects: Array<{ fn: Function, deps: unknown }>, api: { useEffect: Function } }} stub.
 */
export function fakeReact() {
  const effects = []
  return {
    effects,
    api: {
      useEffect: (fn, deps) => { effects.push({ fn, deps }) },
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
      useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    },
  }
}

/**
 * In-memory localStorage replacement.
 * @param {Record<string, string>} [initial] - seeded entries.
 * @returns {Storage & { data: Map<string, string> }} stub storage.
 */
export function memoryStorage(initial) {
  const data = new Map(Object.entries(initial ?? {}))
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)) },
    removeItem: (key) => { data.delete(key) },
  }
}

/**
 * Frame element stub with the inline grid template the AppFrame renders.
 * @param {{ template?: string, width?: number, collapsed?: boolean, fullscreen?: boolean }} [options] - frame state.
 * @returns {Record<string, any>} frame stub.
 */
export function fakeFrame(options = {}) {
  const {
    template = '280px minmax(400px, 1fr) minmax(0px, 720px)',
    width = 1600,
    collapsed = false,
    fullscreen = false,
    computed,
  } = options
  const attrs = new Set()
  if (collapsed) attrs.add('data-sidebar-collapsed')
  if (fullscreen) attrs.add('data-rightbar-fullscreen')
  const frame = {
    attrs,
    style: { gridTemplateColumns: template },
    /** Resolved columns the fake engine would report; undefined falls back. */
    computed,
    width,
    hasAttribute: (name) => attrs.has(name),
    setAttribute: (name) => { attrs.add(name) },
    removeAttribute: (name) => { attrs.delete(name) },
    getBoundingClientRect: () => ({ width: frame.width }),
  }
  return frame
}

/**
 * DOM/window stub pair plus a manual rAF pump.
 * @param {{ frame: any, storage: any }} options - frame and storage.
 * @returns {Record<string, any>} environment.
 */
export function fakeEnvironment({ frame, storage }) {
  const listeners = []
  const observers = []
  const resizeObservers = []
  const scheduled = []

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.disconnected = false
      this.observed = null
      observers.push(this)
    }

    observe(target, options) { this.observed = { target, options } }

    disconnect() { this.disconnected = true }
  }

  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback
      this.disconnected = false
      this.observed = null
      resizeObservers.push(this)
    }

    observe(target) { this.observed = target }

    disconnect() { this.disconnected = true }
  }

  const doc = {
    listeners,
    querySelector: (selector) => (selector === '[data-rightbar-col]' ? { parentElement: frame } : null),
    addEventListener: (type, handler, capture) => { listeners.push({ type, handler, capture }) },
    removeEventListener: (type, handler, capture) => {
      const index = listeners.findIndex(entry => entry.type === type && entry.handler === handler && entry.capture === capture)
      if (index !== -1) listeners.splice(index, 1)
    },
  }

  const win = {
    requestAnimationFrame: (fn) => {
      scheduled.push(fn)
      return scheduled.length
    },
    cancelAnimationFrame: () => {},
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    // The engine resolves tracks to pixels; the stub reports the template
    // unless a test seeds the resolved columns.
    getComputedStyle: (element) => ({
      gridTemplateColumns: element === null || element === undefined
        ? ''
        : element.computed ?? element.style?.gridTemplateColumns ?? '',
    }),
  }

  /**
   * Run scheduled animation frames until no new ones appear.
   * @returns {number} how many turns ran.
   */
  const flushFrames = () => {
    let turns = 0
    while (scheduled.length > 0 && turns < 16) {
      const batch = scheduled.splice(0, scheduled.length)
      for (const fn of batch) fn()
      turns += 1
    }
    return turns
  }

  return { doc, win, storage, observers, resizeObservers, listeners, scheduled, flushFrames }
}

/**
 * Record one pointer event on the document listeners.
 * @param {Array<{ type: string, handler: Function }>} listeners - registered listeners.
 * @param {'pointerdown' | 'pointerup'} type - event type.
 * @param {'sidebar' | 'rightbar' | null} side - handle side, null for a non-handle target.
 */
export function emitPointer(listeners, type, side) {
  const target = side === null
    ? { closest: () => null }
    : { closest: (selector) => (selector === '[data-side]' ? { getAttribute: () => side } : null) }
  for (const entry of listeners) {
    if (entry.type === type) entry.handler({ target })
  }
}
