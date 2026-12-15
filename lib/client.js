/**
 * dsh-papercuts — client half, feature 1: layout memory.
 *
 * Remembers the left sidebar width and the right panel width across reloads and
 * restarts. Restored widths go through the frame's own clamps instead of a
 * plugin-side scaling rule. The storage key stays `dsh.layout-memory.v1` so the
 * widths captured by the standalone dsh-layout-memory plugin carry over.
 *
 * The frame keeps both widths in transient store state (see
 * @deepseek-ai/dsh-client-ui-layout): a reload restores the sidebar default and
 * lets the right panel fall back to 45% of the viewport. This plugin reads the
 * widths the frame already renders, stores them in localStorage, and writes the
 * restored preferences back through the same store actions the drag handles
 * use, so the frame, its handles and its panels stay consistent.
 *
 * The store actions are not part of ctx.layout's public face. They are reached
 * through the private field the controller keeps for its own calls; the plugin
 * feature-detects it and degrades to record-only when a future layout build
 * stops exposing it.
 *
 * Width policy (mirrors the Conversation's content-width preference):
 * - store absolute pixel widths, validated on read;
 * - restore through the frame's own actions, which keep the native clamps
 *   (sidebar 264-420px; right panel 300px-70% of the current frame);
 * - the right panel is not scaled across frames: a width captured on a wider
 *   frame is clamped by the native column solve on a narrower one, exactly as a
 *   drag would be.
 */
window.__ModuleLoader__.load({
  id: 'dsh-papercuts',
  factory: (require) => {
    'use strict'

    const React = require('react')
    const module = { exports: {} }

    const STORAGE_KEY = 'dsh.layout-memory.v1'
    const SCHEMA_VERSION = 1
    // Layout contract constants from @deepseek-ai/dsh-client-ui-layout
    // (src/client/columns.ts, DSH 0.2.1-rc.3). Kept local because the constants
    // are package internals, not an exported contract.
    const SIDEBAR_MIN = 264
    const SIDEBAR_MAX = 420
    // Frames to wait for the frame element after the probe mounts.
    const FRAME_WAIT_FRAMES = 120

    /** Diagnostic prefix for every console line this plugin writes. */
    const LABEL = '[papercuts]'

    function log(...args) {
      console.info(LABEL, ...args)
    }

    function warn(...args) {
      console.warn(LABEL, ...args)
    }

    /** @param {unknown} value */
    function isRecord(value) {
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    }

    /** @param {number} value */
    function isPositiveNumber(value) {
      return Number.isFinite(value) && value > 0
    }

    /**
     * Clamp a pixel width into a closed range.
     * @param {number} px - requested width.
     * @param {number} min - lower bound.
     * @param {number} max - upper bound.
     * @returns {number} the clamped integer width.
     */
    function clampWidth(px, min, max) {
      return Math.min(Math.max(min, Math.round(px)), max)
    }

    /**
     * Read the frame's store actions from the layout service. The public face
     * (ILayout) exposes panel transitions only; the width actions ride the
     * controller's private action set, which is what the drag handles call.
     * @param {unknown} layout - the ctx.layout service instance.
     * @returns {{ setSidebar: Function, setRightbar: Function } | null} the actions, or null when unavailable.
     */
    function resolveActions(layout) {
      if (!isRecord(layout)) return null
      const panels = layout.panels ?? layout.actions
      if (!isRecord(panels)) return null
      if (typeof panels.setSidebar !== 'function' || typeof panels.setRightbar !== 'function') return null
      return { setSidebar: panels.setSidebar, setRightbar: panels.setRightbar }
    }

    /**
     * Read and validate the stored preferences.
     * @param {Storage | null} storage - localStorage, or null when unavailable.
     * @returns {{ left: number | null, right: number | null }} validated preferences.
     */
    function readPreferences(storage) {
      const empty = { left: null, right: null }
      if (storage === null || storage === undefined) return empty
      let raw
      try {
        raw = storage.getItem(STORAGE_KEY)
      } catch (_storageUnavailable) {
        return empty
      }
      if (raw === null || raw === undefined || raw === '') return empty
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch (_invalidJson) {
        return empty
      }
      if (!isRecord(parsed) || parsed.v !== SCHEMA_VERSION) return empty
      const left = isPositiveNumber(parsed.left)
        ? clampWidth(parsed.left, SIDEBAR_MIN, SIDEBAR_MAX)
        : null
      // v1 accepted { px, viewport } before the right width became a plain
      // pixel preference; keep reading that shape so an upgrade keeps its width.
      let right = null
      if (isPositiveNumber(parsed.right)) right = Math.round(parsed.right)
      else if (isRecord(parsed.right) && isPositiveNumber(parsed.right.px)) right = Math.round(parsed.right.px)
      return { left, right }
    }

    /**
     * Persist the current preferences. Storage failures only disable memory.
     * @param {Storage | null} storage - localStorage, or null when unavailable.
     * @param {{ left: number | null, right: number | null }} prefs - preferences to write.
     */
    function writePreferences(storage, prefs) {
      if (storage === null || storage === undefined) return
      const saved = { v: SCHEMA_VERSION, left: prefs.left, right: prefs.right }
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify(saved))
      } catch (error) {
        warn('could not persist widths', error)
      }
    }

    /**
     * Parse the frame's inline grid template into column widths.
     * Expected form: '<sidebar>px minmax(<center-min>px, 1fr) minmax(0px, <right>px)'.
     * @param {string} template - the frame's inline gridTemplateColumns.
     * @returns {{ sidebar: number, rightbar: number } | null} parsed widths, or null when the form changed.
     */
    function parseColumns(template) {
      if (typeof template !== 'string' || template === '') return null
      const match = /^\s*([\d.]+)px\s+minmax\(\s*[\d.]+px\s*,\s*1fr\s*\)\s+minmax\(\s*[\d.]+px\s*,\s*([\d.]+)px\s*\)\s*$/u.exec(template)
      if (match === null) return null
      const sidebar = Number(match[1])
      const rightbar = Number(match[2])
      if (!Number.isFinite(sidebar) || !Number.isFinite(rightbar)) return null
      return { sidebar, rightbar }
    }

    /**
     * Read the columns the frame actually renders, from computed style. The
     * inline template carries the frame's *preference* (a `minmax` ceiling);
     * when the centre protects its minimum on a narrow frame, the rendered
     * right column is smaller than that ceiling, and recording the ceiling
     * would store a width the user never saw. Computed columns are resolved to
     * pixels by the engine. Returns null when the value is unavailable or the
     * engine still reports the template form, so the caller can fall back.
     * @param {HTMLElement} frame - the AppFrame element.
     * @param {Window} win - the page window (carries getComputedStyle).
     * @returns {{ sidebar: number, rightbar: number } | null} rendered widths, or null.
     */
    function renderedColumns(frame, win) {
      try {
        if (typeof win.getComputedStyle !== 'function') return null
        const computed = win.getComputedStyle(frame)
        const value = computed === null || computed === undefined ? '' : computed.gridTemplateColumns
        if (typeof value !== 'string' || value === '') return null
        // A resolved grid reports plain pixel tracks; anything else is the
        // template and belongs to parseColumns.
        if (value.includes('minmax(')) return null
        const parts = value.trim().split(/\s+/u)
        if (parts.length < 3) return null
        const sidebar = Number.parseFloat(parts[0])
        const rightbar = Number.parseFloat(parts[2])
        if (!Number.isFinite(sidebar) || !Number.isFinite(rightbar)) return null
        return { sidebar, rightbar }
      } catch (_computedUnavailable) {
        return null
      }
    }

    /**
     * Access localStorage without letting private-mode or quota errors escape.
     * @returns {Storage | null} the storage, or null when unusable.
     */
    function safeStorage() {
      try {
        const storage = window.localStorage
        storage.getItem(STORAGE_KEY)
        return storage
      } catch (_storageUnavailable) {
        return null
      }
    }

    /**
     * Build the DOM-side controller that restores, records and re-applies widths.
     * @param {{ doc: Document, win: Window, storage: Storage | null, actions: { setSidebar: Function, setRightbar: Function } | null }} deps - environment.
     * @returns {{ start: () => void, stop: () => void }} lifecycle handle.
     */
    function createController(deps) {
      const { doc, win, storage, actions } = deps
      const state = {
        stopped: true,
        frame: null,
        prefs: { left: null, right: null },
        dragging: null,
        collapsed: false,
        raf: null,
        resizeRaf: null,
        frameWidth: 0,
        observer: null,
        resizeObserver: null,
        listeners: [],
        warnedActions: false,
      }

      function schedule(fn) {
        return win.requestAnimationFrame(fn)
      }

      function cancelScheduled(id) {
        if (id !== null && id !== undefined) win.cancelAnimationFrame(id)
      }

      /** @returns {HTMLElement | null} the AppFrame element, or null while it is not rendered. */
      function findFrame() {
        const column = doc.querySelector('[data-rightbar-col]')
        return column === null || column === undefined ? null : column.parentElement
      }

      function applyRestoredWidths() {
        if (state.frame === null) return
        if (actions === null) {
          if (!state.warnedActions) {
            state.warnedActions = true
            warn('layout width actions unavailable; recording widths without restoring them')
          }
          return
        }
        try {
          if (state.prefs.left !== null && !state.frame.hasAttribute('data-sidebar-collapsed')) {
            actions.setSidebar(state.prefs.left)
          }
          // The right action clamps to 300px-70% of the current frame on its own.
          restoreRightWidth()
        } catch (error) {
          warn('restoring widths failed', error)
        }
      }

      function restoreLeftWidth() {
        if (state.frame === null || actions === null || state.prefs.left === null) return
        if (state.frame.hasAttribute('data-sidebar-collapsed')) return
        try {
          actions.setSidebar(state.prefs.left)
        } catch (error) {
          warn('restoring the sidebar width failed', error)
        }
      }

      /**
       * Re-apply the remembered right width through the layout action.
       * The action clamps to the CURRENT frame's range, so replaying it after a
       * resize is what lets a width captured on a wide frame come back once the
       * frame widens again: writing the clamped result on load alone would leave
       * the store holding the narrowed value for the rest of the page's life,
       * and every later open (including an agent's sidebar_open) would use it.
       */
      function restoreRightWidth() {
        if (state.frame === null || actions === null || state.prefs.right === null) return
        try {
          actions.setRightbar(state.prefs.right)
        } catch (error) {
          warn('restoring the right panel width failed', error)
        }
      }

      /**
       * Read the settled frame columns and persist the dragged side.
       * @param {'sidebar' | 'rightbar'} side - the side whose handle was released.
       */
      function captureWidth(side) {
        if (state.frame === null) return
        // Prefer the resolved columns: the inline template is the frame's
        // preference, not what it renders when the centre squeezes the track.
        const columns = renderedColumns(state.frame, win)
          ?? parseColumns(state.frame.style.gridTemplateColumns)
        if (columns === null) return
        try {
          if (side === 'sidebar') {
            if (state.frame.hasAttribute('data-sidebar-collapsed')) return
            state.prefs.left = clampWidth(columns.sidebar, SIDEBAR_MIN, SIDEBAR_MAX)
          } else {
            // The right panel's own track state, not the sidebar's collapse: a
            // collapsed sidebar must not stop the right width from being saved.
            if (state.frame.hasAttribute('data-rightbar-collapsed')) return
            if (state.frame.hasAttribute('data-rightbar-fullscreen')) return
            if (columns.rightbar <= 0) return
            state.prefs.right = Math.round(columns.rightbar)
          }
          writePreferences(storage, state.prefs)
        } catch (error) {
          warn('recording the width failed', error)
        }
      }

      /** Wait for the drag gesture's React commit to reach the DOM before reading it. */
      function scheduleCapture(side) {
        cancelScheduled(state.raf)
        state.raf = schedule(() => {
          state.raf = schedule(() => {
            state.raf = null
            captureWidth(side)
          })
        })
      }

      function onPointerDown(event) {
        const target = event.target
        const handle = target !== null && target !== undefined && typeof target.closest === 'function'
          ? target.closest('[data-side]')
          : null
        if (handle === null || handle === undefined) return
        const side = handle.getAttribute('data-side')
        if (side === 'sidebar' || side === 'rightbar') state.dragging = side
      }

      function onPointerUp() {
        const side = state.dragging
        state.dragging = null
        if (side !== null) scheduleCapture(side)
      }

      function onFrameMutation() {
        if (state.frame === null) return
        const collapsed = state.frame.hasAttribute('data-sidebar-collapsed')
        const wasCollapsed = state.collapsed
        state.collapsed = collapsed
        // Reopening the sidebar forgets its dragged width by design; put it back.
        if (wasCollapsed && !collapsed) schedule(restoreLeftWidth)
      }

      /**
       * Keep the store's right width aligned with the remembered one as the
       * frame's box changes. Without this, the load-time clamp wins: a frame
       * narrower than the capture frame records a narrower value and never
       * revisits it, so a later widening or an agent-triggered open shows the
       * squeezed width instead of the remembered one.
       */
      function onFrameResize() {
        if (state.stopped || state.frame === null) return
        const width = typeof state.frame.getBoundingClientRect === 'function'
          ? state.frame.getBoundingClientRect().width
          : 0
        if (!isPositiveNumber(width) || width === state.frameWidth) return
        state.frameWidth = width
        // A gesture owns the width for its whole duration; replaying mid-drag
        // would fight the pointer and the capture that follows it.
        if (state.dragging !== null) return
        cancelScheduled(state.resizeRaf)
        // Two frames: one for the frame's own measured viewport to land, one
        // for the store write that clamps against it.
        state.resizeRaf = schedule(() => {
          state.resizeRaf = schedule(() => {
            state.resizeRaf = null
            restoreRightWidth()
          })
        })
      }

      function attach(frame) {
        state.frame = frame
        state.frameWidth = frame.getBoundingClientRect().width
        state.collapsed = frame.hasAttribute('data-sidebar-collapsed')
        applyRestoredWidths()
        state.listeners = [
          ['pointerdown', onPointerDown, true],
          ['pointerup', onPointerUp, true],
          ['pointercancel', onPointerUp, true],
        ]
        for (const [type, handler, capture] of state.listeners) doc.addEventListener(type, handler, capture)
        state.observer = new win.MutationObserver(onFrameMutation)
        state.observer.observe(frame, { attributes: true, attributeFilter: ['data-sidebar-collapsed'] })
        if (typeof win.ResizeObserver === 'function') {
          state.resizeObserver = new win.ResizeObserver(onFrameResize)
          state.resizeObserver.observe(frame)
        }
      }

      function waitForFrame(framesLeft) {
        if (state.stopped) return
        const frame = findFrame()
        if (frame !== null) {
          attach(frame)
          return
        }
        if (framesLeft <= 0) {
          warn('frame not found; width memory stays idle')
          return
        }
        state.raf = schedule(() => waitForFrame(framesLeft - 1))
      }

      function start() {
        try {
          if (!state.stopped) return
          state.stopped = false
          state.prefs = readPreferences(storage)
          waitForFrame(FRAME_WAIT_FRAMES)
        } catch (error) {
          warn('starting width memory failed', error)
        }
      }

      function stop() {
        try {
          state.stopped = true
          cancelScheduled(state.raf)
          state.raf = null
          cancelScheduled(state.resizeRaf)
          state.resizeRaf = null
          for (const [type, handler, capture] of state.listeners) doc.removeEventListener(type, handler, capture)
          state.listeners = []
          if (state.observer !== null) {
            state.observer.disconnect()
            state.observer = null
          }
          if (state.resizeObserver !== null) {
            state.resizeObserver.disconnect()
            state.resizeObserver = null
          }
          state.frame = null
          state.dragging = null
        } catch (error) {
          warn('stopping width memory failed', error)
        }
      }

      return { start, stop }
    }

    /**
     * Invisible probe mounted in the frame's overlay layer. Its only job is to
     * run start() after the frame is on screen and to stop on unmount.
     * @param {{ attach: () => void }} props - injected lifecycle callback.
     * @returns {null} nothing is rendered.
     */
    function LayoutMemoryProbe(props) {
      React.useEffect(() => props.attach(), [props.attach])
      return null
    }

    // ---- composer enter-key behaviors ----

    /** Behaviors a key gesture may be mapped to. */
    const KEY_BEHAVIORS = ['send', 'newline', 'steer', 'queue']

    /** Defaults used when the switch is turned on without explicit choices. */
    const KEYMAP_DEFAULTS = Object.freeze({
      enabled: false,
      enter: 'send',
      ctrlEnter: 'newline',
      shiftEnter: 'steer',
    })

    /**
     * Read the keymap section from the shared config form snapshot. The switch
     * is off whenever the form is missing, loading, or says false, so the
     * interceptor never runs before the user opts in.
     * @param {unknown} snapshot - configForms snapshot for this entry.
     * @returns {{ enabled: boolean, enter: string, ctrlEnter: string, shiftEnter: string }} live settings.
     */
    function readKeymap(snapshot) {
      const value = snapshot === undefined || snapshot === null ? undefined : snapshot.value
      const section = isRecord(value) ? value.keymap : undefined
      if (!isRecord(section)) return { ...KEYMAP_DEFAULTS }
      const behavior = (key) => (KEY_BEHAVIORS.includes(section[key]) ? section[key] : KEYMAP_DEFAULTS[key])
      return {
        enabled: section.enabled === true,
        enter: behavior('enter'),
        ctrlEnter: behavior('ctrlEnter'),
        shiftEnter: behavior('shiftEnter'),
      }
    }

    /**
     * Classify one keyboard event as one of the three Enter gestures, or null
     * when the gesture belongs to someone else (Alt, Ctrl+Shift, Ctrl+Meta).
     * @param {KeyboardEvent} event - keydown event.
     * @returns {'enter' | 'ctrlEnter' | 'shiftEnter' | null} the gesture.
     */
    function classifyEnterGesture(event) {
      if (event === null || event === undefined || event.key !== 'Enter') return null
      if (event.altKey === true) return null
      if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) return null
      if (event.ctrlKey === true && event.metaKey === true) return null
      const accelerated = event.ctrlKey === true || event.metaKey === true
      if (event.shiftKey === true && accelerated) return null
      if (event.shiftKey === true) return 'shiftEnter'
      if (accelerated) return 'ctrlEnter'
      return 'enter'
    }

    /** Read the busy-plain-Enter preference from the conversation settings form. */
    function readBusyEnter(forms) {
      if (forms === null || forms === undefined || typeof forms.get !== 'function') return 'queue'
      try {
        const form = forms.get('ui-conversation')
        if (form === null || form === undefined || typeof form.getSnapshot !== 'function') return 'queue'
        const snapshot = form.getSnapshot()
        const value = snapshot === undefined || snapshot === null ? undefined : snapshot.value
        return isRecord(value) && value.busyEnter === 'steer' ? 'steer' : 'queue'
      } catch (_settingsUnavailable) {
        return 'queue'
      }
    }

    /**
     * Build the DOM-side controller that rewrites composer Enter gestures.
     * It intercepts the real keydown in the capture phase and either inserts a
     * line break or dispatches a synthetic Enter whose accelerator flag makes
     * DSH's own keymap resolve the requested delivery mode. Synthetic events
     * are ignored, so the two never loop.
     * @param {{
     *   doc: Document,
     *   win: Window,
     *   getConfig: () => { enabled: boolean, enter: string, ctrlEnter: string, shiftEnter: string },
     *   getBusyEnter?: () => 'queue' | 'steer',
     *   log?: (...args: unknown[]) => void,
     * }} deps - environment and live config readers.
     * @returns {{ start: () => void, stop: () => void, handleKeyDown: (event: KeyboardEvent) => void }} lifecycle handle.
     */
    function createKeymapController(deps) {
      const { doc, win, getConfig } = deps
      const getBusyEnter = typeof deps.getBusyEnter === 'function' ? deps.getBusyEnter : () => 'queue'
      const log = typeof deps.log === 'function' ? deps.log : () => {}
      const state = { stopped: true, synthesizing: false, handler: null }

      /** The composer editable that owns the event, or null for any other target. */
      function composerInput(target) {
        if (target === null || target === undefined || typeof target.closest !== 'function') return null
        const root = target.closest('[data-composer-input]')
        if (root === null || root === undefined) return null
        const editable = root.isContentEditable === true
          || (typeof root.getAttribute === 'function' && root.getAttribute('contenteditable') === 'true')
        return editable ? root : null
      }

      /** Whether a trigger menu is open; those keep their own Enter arbitration. */
      function menuOpen() {
        try {
          return doc.querySelector('[data-menu-material]') !== null
        } catch (_queryUnavailable) {
          return false
        }
      }

      /** Whether the draft has no text (an accelerated empty Enter steers the queue). */
      function draftEmpty(root) {
        const text = typeof root.textContent === 'string' ? root.textContent : ''
        return text.trim() === ''
      }

      /**
       * Whether the synthetic Enter must set the accelerator flag so DSH
       * resolves the requested mode under its own busy-Enter preference.
       */
      function wantsAccelerated(action, root) {
        if (action === 'send') return false
        const empty = draftEmpty(root)
        const preferred = getBusyEnter() === 'steer' ? 'steer' : 'queue'
        if (action === 'steer') return empty ? true : preferred === 'queue'
        // 'queue': avoid the empty-draft accelerated gesture (steer queue).
        return empty ? false : preferred === 'steer'
      }

      /**
       * Re-enter DSH's keymap with a synthetic Enter. A plain or accelerated
       * Enter rides DSH's own submit path; a Shift+Enter rides its native
       * line-break path (DSH leaves Shift+Enter to Lexical's editor).
       */
      function dispatchComposerEnter(root, { accelerated = false, newline = false }) {
        const KeyboardEventCtor = win.KeyboardEvent
        if (typeof KeyboardEventCtor !== 'function' || typeof root.dispatchEvent !== 'function') return
        const synthetic = new KeyboardEventCtor('keydown', {
          key: 'Enter',
          code: 'Enter',
          bubbles: true,
          cancelable: true,
          composed: true,
          ctrlKey: newline ? false : accelerated,
          metaKey: false,
          shiftKey: newline,
          altKey: false,
        })
        state.synthesizing = true
        try {
          root.dispatchEvent(synthetic)
        } finally {
          state.synthesizing = false
        }
      }

      function handleKeyDown(event) {
        if (state.synthesizing) return
        try {
          if (event === null || event === undefined || event.key !== 'Enter') return
          const root = composerInput(event.target)
          if (root === null) return
          if (event.isComposing === true || event.keyCode === 229) return
          if (typeof root.hasAttribute === 'function' && root.hasAttribute('data-composer-composing')) return
          const gesture = classifyEnterGesture(event)
          if (gesture === null) return
          const config = getConfig()
          if (config === null || config === undefined || config.enabled !== true) return
          if (menuOpen()) return
          const action = config[gesture]
          if (!KEY_BEHAVIORS.includes(action)) return
          event.preventDefault()
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          if (action === 'newline') {
            dispatchComposerEnter(root, { newline: true })
            return
          }
          if (event.repeat === true) return
          dispatchComposerEnter(root, { accelerated: wantsAccelerated(action, root) })
        } catch (error) {
          log('enter-key interception failed', error)
        }
      }

      function start() {
        if (!state.stopped) return
        state.stopped = false
        state.handler = handleKeyDown
        doc.addEventListener('keydown', state.handler, true)
      }

      function stop() {
        if (state.stopped) return
        state.stopped = true
        if (state.handler !== null) doc.removeEventListener('keydown', state.handler, true)
        state.handler = null
      }

      return { start, stop, handleKeyDown }
    }

    // ---- switches on the plugin detail page ----

    /** Entry id: the loader row id equals the package name. */
    const PACKAGE = 'dsh-papercuts'
    const LOCALE_NS = 'dsh-papercuts'

    const zh = {
      layerUi: '界面',
      layerUiHint: '浏览器里的显示与布局。',
      layerAgent: '工具与对话',
      layerAgentHint: 'agent 执行工具、与你对话时的行为。',
      layerSystem: '宿主与系统',
      layerSystemHint: '宿主进程与 Windows 权限，改动会落在系统上。',
      ptcAsk: '提问',
      ptcAskHint: 'PTC 程序里：提问仍按自己的规则等待，只是不会被提前取消。',
      ptcApproval: '提权审批',
      ptcApprovalHint: 'PTC 程序里：审批仍按自己的规则等待，只是不会被提前取消。',
      ptcJobs: '后台任务等待',
      ptcJobsHint: 'PTC 程序里：等待仍按作业自己的时长，只是不会被提前取消。',
      ptcAgent: 'Agent 等待',
      ptcAgentHint: 'PTC 程序里：等待仍按自己的规则，只是不会被提前取消。',
      ptcTerminal: '终端等待',
      ptcTerminalHint: 'PTC 程序里：等待仍按终端自己的规则，只是不会被提前取消。',
      layoutMemory: '记住布局宽度',
      layoutMemoryHint: '刷新或重启后恢复左侧边栏与右侧面板的宽度。',
      aclRepair: 'Windows ACL 修复',
      aclRepairHint: '工作区缺少 WRITE_OWNER 时自动补权限并重试一次。',
      tempRepair: 'Temp 目录修复',
      tempRepairHint: '默认关闭。%TEMP% 缺 WRITE_OWNER（WO）导致沙箱建不起来时，给 Temp 根补权限（会影响整棵 Temp 树）。',
      keymapEnabled: '自定义回车键位',
      keymapEnabledHint: '打开后启用下面三个回车组合的自定义行为。',
      groupPtc: 'PTC 等待时限',
      groupPtpHint: 'PTC 程序里，这几类等待不被程序预算提前取消。',
      groupKeymap: '输入框按键',
      groupKeymapHint: '默认关闭，关闭时保持 DSH 原样。发送在代理忙碌时沿用 DSH 的「忙碌时回车行为」设置；插话与排队会固定对应的投递方式。',
      groupAcl: 'Windows 沙箱权限修复',
      groupAclHint: '工作区或 %TEMP% 缺少 WRITE_OWNER 时自动补权限并重试一次。',
      keymapEnter: '回车',
      keymapEnterHint: '单独按 Enter 时的行为。',
      keymapCtrlEnter: 'Ctrl + 回车',
      keymapCtrlEnterHint: '按 Ctrl+Enter（macOS 为 Cmd+Enter）时的行为。',
      keymapShiftEnter: 'Shift + 回车',
      keymapShiftEnterHint: '按 Shift+Enter 时的行为。',
      behaviorSend: '发送',
      behaviorNewline: '换行',
      behaviorSteer: '插话',
      behaviorQueue: '排队',
      writeFailed: '写入失败，请重试。',
    }

    const en = {
      layerUi: 'Interface',
      layerUiHint: 'What the browser shows and how it is laid out.',
      layerAgent: 'Tools and conversation',
      layerAgentHint: 'How the agent behaves while it runs tools and talks with you.',
      layerSystem: 'Host and system',
      layerSystemHint: 'The host process and Windows permissions; changes land on the system.',
      ptcAsk: 'Questions',
      ptcAskHint: 'Under PTC, a question still follows its own rules; the program budget no longer cancels it early.',
      ptcApproval: 'Approvals',
      ptcApprovalHint: 'Under PTC, an approval still follows its own rules; the program budget no longer cancels it early.',
      ptcJobs: 'Background jobs',
      ptcJobsHint: 'Under PTC, a job wait still follows its own timing; the program budget no longer cancels it early.',
      ptcAgent: 'Agent waits',
      ptcAgentHint: 'Under PTC, an agent wait still follows its own rules; the program budget no longer cancels it early.',
      ptcTerminal: 'Terminal waits',
      ptcTerminalHint: 'Under PTC, a terminal wait still follows its own rules; the program budget no longer cancels it early.',
      layoutMemory: 'Remember layout widths',
      layoutMemoryHint: 'Restore the sidebar and right panel widths after a reload or restart.',
      aclRepair: 'Windows ACL repair',
      aclRepairHint: 'Grant WriteOwner on the workspace root and retry once when it is missing.',
      tempRepair: 'Temp directory repair',
      tempRepairHint: 'Off by default. When %TEMP% lacks WRITE_OWNER (WO) and the sandbox cannot start, grant it on the temp root (affects the whole temp tree).',
      keymapEnabled: 'Custom Enter keys',
      keymapEnabledHint: 'When on, the three Enter combinations below follow your choices.',
      groupPtc: 'PTC waiting limits',
      groupPtpHint: 'Under PTC, these waits are no longer cut short by the program budget.',
      groupKeymap: 'Composer keys',
      groupKeymapHint: 'Off keeps DSH native behavior. While the agent is busy, Send keeps the DSH busy-Enter preference; Steer and Queue force that delivery mode.',
      groupAcl: 'Windows sandbox permission repair',
      groupAclHint: 'Grants WRITE_OWNER and retries once when the workspace or %TEMP% lacks it.',
      keymapEnter: 'Enter',
      keymapEnterHint: 'Behavior for plain Enter.',
      keymapCtrlEnter: 'Ctrl + Enter',
      keymapCtrlEnterHint: 'Behavior for Ctrl+Enter (Cmd+Enter on macOS).',
      keymapShiftEnter: 'Shift + Enter',
      keymapShiftEnterHint: 'Behavior for Shift+Enter.',
      behaviorSend: 'Send',
      behaviorNewline: 'New line',
      behaviorSteer: 'Steer',
      behaviorQueue: 'Queue',
      writeFailed: 'Could not save the change. Try again.',
    }

    /** One tabbed module per layer, in tab order. */
    const MODULES = [
      {
        id: 'ui',
        titleKey: 'layerUi',
        hintKey: 'layerUiHint',
        rows: [
          { kind: 'switch', path: ['layoutMemory'], labelKey: 'layoutMemory', hintKey: 'layoutMemoryHint' },
        ],
      },
      {
        id: 'agent',
        titleKey: 'layerAgent',
        hintKey: 'layerAgentHint',
        groups: [
          {
            id: 'ptc',
            titleKey: 'groupPtc',
            hintKey: 'groupPtpHint',
            rows: [
              { kind: 'switch', path: ['ptc', 'ask'], labelKey: 'ptcAsk', hintKey: 'ptcAskHint' },
              { kind: 'switch', path: ['ptc', 'approval'], labelKey: 'ptcApproval', hintKey: 'ptcApprovalHint' },
              { kind: 'switch', path: ['ptc', 'jobs'], labelKey: 'ptcJobs', hintKey: 'ptcJobsHint' },
              { kind: 'switch', path: ['ptc', 'agent'], labelKey: 'ptcAgent', hintKey: 'ptcAgentHint' },
              { kind: 'switch', path: ['ptc', 'terminal'], labelKey: 'ptcTerminal', hintKey: 'ptcTerminalHint' },
            ],
          },
          {
            id: 'keymap',
            titleKey: 'groupKeymap',
            hintKey: 'groupKeymapHint',
            rows: [
              { kind: 'switch', path: ['keymap', 'enabled'], labelKey: 'keymapEnabled', hintKey: 'keymapEnabledHint' },
              { kind: 'select', path: ['keymap', 'enter'], labelKey: 'keymapEnter', hintKey: 'keymapEnterHint', fallback: KEYMAP_DEFAULTS.enter, requires: ['keymap', 'enabled'] },
              { kind: 'select', path: ['keymap', 'ctrlEnter'], labelKey: 'keymapCtrlEnter', hintKey: 'keymapCtrlEnterHint', fallback: KEYMAP_DEFAULTS.ctrlEnter, requires: ['keymap', 'enabled'] },
              { kind: 'select', path: ['keymap', 'shiftEnter'], labelKey: 'keymapShiftEnter', hintKey: 'keymapShiftEnterHint', fallback: KEYMAP_DEFAULTS.shiftEnter, requires: ['keymap', 'enabled'] },
            ],
          },
        ],
      },
      {
        id: 'system',
        titleKey: 'layerSystem',
        hintKey: 'layerSystemHint',
        groups: [
          {
            id: 'acl',
            titleKey: 'groupAcl',
            hintKey: 'groupAclHint',
            rows: [
              { kind: 'switch', path: ['aclRepair'], labelKey: 'aclRepair', hintKey: 'aclRepairHint' },
              { kind: 'switch', path: ['tempRepair'], labelKey: 'tempRepair', hintKey: 'tempRepairHint' },
            ],
          },
        ],
      },
    ]

    /** Behavior option labels, in select order. */
    const BEHAVIOR_LABELS = {
      send: 'behaviorSend',
      newline: 'behaviorNewline',
      steer: 'behaviorSteer',
      queue: 'behaviorQueue',
    }

    /** Collapsed card ids persist per browser. */
    const CARDS_STORAGE = 'dsh-papercuts.cards.v1'
    function readCollapsed() {
      try {
        const raw = window.localStorage.getItem(CARDS_STORAGE)
        const parsed = raw === null ? null : JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' ? parsed : {}
      } catch {
        return {}
      }
    }
    function writeCollapsed(value) {
      try { window.localStorage.setItem(CARDS_STORAGE, JSON.stringify(value)) } catch { /* storage is optional */ }
    }

    /** Active module tab persists per browser. */
    const MODULE_STORAGE = 'dsh-papercuts.module.v1'
    function readActiveModule() {
      try {
        const raw = window.localStorage.getItem(MODULE_STORAGE)
        return MODULES.some((module) => module.id === raw) ? raw : MODULES[0].id
      } catch {
        return MODULES[0].id
      }
    }
    function writeActiveModule(id) {
      try { window.localStorage.setItem(MODULE_STORAGE, id) } catch { /* storage is optional */ }
    }

    // Card chrome mirrors the settings cards the Plugins page itself draws.
    const STYLE_ID = 'dsh-papercuts'
    const STYLES = [
      '.dsh-papercuts-tabs{display:flex;flex-wrap:wrap;gap:4px;box-sizing:border-box;padding:4px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:12px;background:var(--dsw-alias-settings-card-fill);align-self:flex-start;max-width:100%}',
      '.dsh-papercuts-tab{appearance:none;border:.5px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:13px;line-height:20px;padding:6px 12px;cursor:pointer}',
      '.dsh-papercuts-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.dsh-papercuts-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l2)}',
      '.dsh-papercuts-tab:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.dsh-papercuts-card{box-sizing:border-box;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill);overflow:hidden;display:flex;flex-direction:column;min-width:0}',
      '.dsh-papercuts-moduleHead{display:flex;flex-direction:column;gap:2px;padding:14px 16px 4px}',
      '.dsh-papercuts-moduleBody{display:flex;flex-direction:column;gap:10px;padding:8px 16px 14px}',
      '.dsh-papercuts-group{display:flex;flex-direction:column;box-sizing:border-box;min-width:0;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-settings-card-fill);background:color-mix(in srgb, var(--dsw-alias-label-primary) 3%, var(--dsw-alias-settings-card-fill));overflow:hidden}',
      '.dsh-papercuts-groupHead{width:100%;box-sizing:border-box;display:flex;align-items:center;gap:10px;padding:10px 12px;background:transparent;border:0;color:inherit;font:inherit;text-align:left;cursor:pointer}',
      '.dsh-papercuts-groupHead:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-papercuts-groupHead:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.dsh-papercuts-groupBody{display:flex;flex-direction:column;padding:0 12px;border-top:.5px solid var(--dsw-alias-border-l2)}',
      '.dsh-papercuts-headText{display:flex;flex-direction:column;gap:2px;flex:1 1 auto;min-width:0}',
      '.dsh-papercuts-title{margin:0;font-size:14px;font-weight:500;line-height:22px;color:var(--dsw-alias-label-primary)}',
      '.dsh-papercuts-groupTitle{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:500;line-height:22px}',
      '.dsh-papercuts-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
      '.dsh-papercuts-chevron{flex:none;color:var(--dsw-alias-label-tertiary);transition:transform .16s ease}',
      '.dsh-papercuts-groupHead[aria-expanded="true"] .dsh-papercuts-chevron{transform:rotate(180deg)}',
      '.dsh-papercuts-row{display:flex;align-items:center;justify-content:space-between;gap:8px 16px;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}',
      '.dsh-papercuts-groupBody .dsh-papercuts-row{padding:10px 0 10px 10px;border-bottom-color:var(--dsw-alias-border-l2)}',
      '.dsh-papercuts-moduleBody .dsh-papercuts-row:last-child,.dsh-papercuts-groupBody .dsh-papercuts-row:last-child{border-bottom:none}',
      '.dsh-papercuts-copy{display:flex;flex-direction:column;gap:2px;flex:1 1 auto;min-width:0}',
      '.dsh-papercuts-rowTitle{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:22px}',
      '.dsh-papercuts-rowHint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;overflow-wrap:anywhere}',
      '.dsh-papercuts-control{display:flex;align-items:center;flex:none}',
      '.dsh-papercuts-select{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:space-between;gap:6px;min-width:104px;padding:4px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-settings-card-fill);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;cursor:pointer}',
      '.dsh-papercuts-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-papercuts-select:disabled{opacity:.45;cursor:default}',
      '.dsh-papercuts-selectChevron{flex:none;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-papercuts-error{margin:8px 0 0;font-size:12px;color:var(--dsw-alias-state-error-primary)}',
    ].join('\n')

    /** Re-inject the card stylesheet, dropping the tag a previous load left behind. */
    function injectStyles(doc) {
      if (doc === undefined || doc === null || doc.head === undefined || typeof doc.createElement !== 'function') return () => {}
      doc.head.querySelectorAll('style[data-plugin-css="' + STYLE_ID + '"]').forEach((node) => node.remove())
      const style = doc.createElement('style')
      style.dataset.pluginCss = STYLE_ID
      style.textContent = STYLES
      doc.head.appendChild(style)
      return () => { style.remove() }
    }

    // Baseline module, no install: the switch and chevron the Plugins page itself uses.
    let primitives
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives') } catch { primitives = undefined }
    const SwitchControl = primitives === undefined || primitives === null ? undefined : primitives.Switch
    const ChevronIcon = primitives === undefined || primitives === null ? undefined : primitives.IconChevronDownOutlineRegular
    const MenuControl = primitives === undefined || primitives === null ? undefined : primitives.Menu

    /**
     * Observable view over this entry shared config form: undefined until the
     * settings client provides it, then the form snapshot.
     */
    function createSwitchStore() {
      let form
      let snapshot
      let unsubscribe
      const listeners = new Set()
      const emit = () => { for (const listener of [...listeners]) listener() }
      return {
        attach(next) {
          form = next
          snapshot = next.getSnapshot()
          unsubscribe = next.subscribe(() => { snapshot = next.getSnapshot(); emit() })
          emit()
        },
        detach() {
          if (unsubscribe !== undefined) unsubscribe()
          unsubscribe = undefined
          form = undefined
          snapshot = undefined
          emit()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        getSnapshot() { return snapshot },
        set(path, value) {
          if (form === undefined) return Promise.resolve(false)
          return form.mutate([{ op: 'set', path: [...path], value }])
        },
      }
    }

    const switches = createSwitchStore()

    /**
     * One keymap behavior control: the primitives Menu (theme-aware portal
     * dropdown) when the primitives table exposes it, with a native select as
     * the degraded fallback for tests or an older primitives build.
     * @param {{ label: string, value: string, options: Array<{ id: string, label: string }>, disabled: boolean, onChange: (value: string) => void }} props - control props.
     * @returns the rendered control.
     */
    function BehaviorSelect(props) {
      const { label, value, options, disabled, onChange } = props
      const [open, setOpen] = React.useState(false)
      const selected = options.find((option) => option.id === value) ?? options[0]
      const close = () => { setOpen(false) }
      const select = (id) => {
        setOpen(false)
        onChange(id)
      }
      if (MenuControl !== undefined) {
        return React.createElement(MenuControl, {
          open: open && !disabled,
          onClose: close,
          items: options,
          selectedId: value,
          onSelect: select,
          align: 'end',
          portal: true,
          anchor: React.createElement('button', {
            type: 'button',
            className: 'dsh-papercuts-select',
            disabled,
            'aria-haspopup': 'menu',
            'aria-expanded': open,
            'aria-label': label,
            onClick: () => { if (!disabled) setOpen((current) => !current) },
          },
            React.createElement('span', null, selected === undefined ? '' : selected.label),
            ChevronIcon === undefined
              ? React.createElement('span', { className: 'dsh-papercuts-selectChevron', 'aria-hidden': 'true' }, '▾')
              : React.createElement(ChevronIcon, { className: 'dsh-papercuts-selectChevron', size: 12, 'aria-hidden': 'true' }),
          ),
        })
      }
      return React.createElement('select', {
        className: 'dsh-papercuts-select',
        value,
        disabled,
        'aria-label': label,
        onChange: (event) => onChange(event.target.value),
      }, ...options.map((option) => React.createElement('option', { key: option.id, value: option.id }, option.label)))
    }

    /**
     * The three layer modules, rendered on the bundle detail page itself as a
     * tab strip over one visible module. Same-series options sit in collapsible
     * groups inside the module. Each write goes to the row config, which the
     * Host applies without a remount.
     */
    function FeatureSwitches(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const snapshot = React.useSyncExternalStore(switches.subscribe, switches.getSnapshot)
      const [error, setError] = React.useState(null)
      const [collapsed, setCollapsed] = React.useState(readCollapsed)
      const [activeModule, setActiveModule] = React.useState(readActiveModule)
      if (props.view === 'summary') return null
      const value = snapshot === undefined || snapshot.value === undefined ? {} : snapshot.value
      const ready = snapshot !== undefined && snapshot.status === 'ready' && snapshot.writable === true
      const read = (path) => path.reduce((node, key) => (node === null || node === undefined ? undefined : node[key]), value)
      const change = (path) => (next) => {
        setError(null)
        switches.set(path, next).then(
          (accepted) => { if (!accepted) setError(t('writeFailed')) },
          (failure) => { setError(String(failure === null || failure === undefined ? t('writeFailed') : failure.message ?? failure)) },
        )
      }
      const toggle = (id) => {
        setCollapsed((current) => {
          const next = { ...current, [id]: current[id] !== true }
          writeCollapsed(next)
          return next
        })
      }
      const selectModule = (id) => {
        setActiveModule(id)
        writeActiveModule(id)
      }
      const chevron = ChevronIcon === undefined
        ? React.createElement('span', { className: 'dsh-papercuts-chevron', 'aria-hidden': 'true' }, '▾')
        : React.createElement(ChevronIcon, { className: 'dsh-papercuts-chevron', size: 14, 'aria-hidden': 'true' })
      const renderRow = (row) => {
        const label = t(row.labelKey)
        const path = row.path
        let control
        if (row.kind === 'select') {
          const current = typeof read(path) === 'string' && KEY_BEHAVIORS.includes(read(path))
            ? read(path)
            : row.fallback
          const disabled = !ready || (row.requires !== undefined && read(row.requires) !== true)
          control = React.createElement(BehaviorSelect, {
            label,
            value: current,
            options: KEY_BEHAVIORS.map((id) => ({ id, label: t(BEHAVIOR_LABELS[id]) })),
            disabled,
            onChange: change(row.path),
          })
        } else {
          const checked = read(path) !== false
          control = SwitchControl === undefined
            ? React.createElement('input', {
                type: 'checkbox', checked, disabled: !ready, 'aria-label': label,
                onChange: (event) => change(path)(event.target.checked),
              })
            : React.createElement(SwitchControl, { checked, disabled: !ready, label, onChange: change(path) })
        }
        return React.createElement('div', { key: path.join('.'), className: 'dsh-papercuts-row' },
          React.createElement('div', { className: 'dsh-papercuts-copy' },
            React.createElement('strong', { className: 'dsh-papercuts-rowTitle' }, label),
            React.createElement('small', { className: 'dsh-papercuts-rowHint' }, t(row.hintKey)),
          ),
          React.createElement('span', { className: 'dsh-papercuts-control' }, control),
        )
      }
      const tabs = React.createElement('div', { className: 'dsh-papercuts-tabs', role: 'tablist' },
        ...MODULES.map((module) => React.createElement('button', {
          key: module.id,
          type: 'button',
          role: 'tab',
          className: 'dsh-papercuts-tab',
          'aria-selected': module.id === activeModule,
          onClick: () => selectModule(module.id),
        }, t(module.titleKey))),
      )
      const active = MODULES.find((module) => module.id === activeModule) ?? MODULES[0]
      const content = active.groups !== undefined
        ? active.groups.map((group) => {
            const expanded = collapsed[group.id] !== true
            return React.createElement('div', { key: group.id, className: 'dsh-papercuts-group' },
              React.createElement('button', {
                type: 'button', className: 'dsh-papercuts-groupHead', 'aria-expanded': expanded,
                'aria-controls': 'dsh-papercuts-group-' + group.id,
                onClick: () => toggle(group.id),
              },
                React.createElement('span', { className: 'dsh-papercuts-headText' },
                  React.createElement('strong', { className: 'dsh-papercuts-groupTitle' }, t(group.titleKey)),
                  React.createElement('small', { className: 'dsh-papercuts-hint' }, t(group.hintKey)),
                ),
                chevron,
              ),
              expanded
                ? React.createElement('div', { id: 'dsh-papercuts-group-' + group.id, className: 'dsh-papercuts-groupBody' }, ...group.rows.map(renderRow))
                : null,
            )
          })
        : active.rows.map(renderRow)
      const panel = React.createElement('section', { key: active.id, className: 'dsh-papercuts-card', role: 'tabpanel' },
        React.createElement('div', { className: 'dsh-papercuts-moduleHead' },
          React.createElement('h3', { className: 'dsh-papercuts-title' }, t(active.titleKey)),
          React.createElement('small', { className: 'dsh-papercuts-hint' }, t(active.hintKey)),
        ),
        React.createElement('div', { className: 'dsh-papercuts-moduleBody' }, ...content),
      )
      return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        tabs,
        panel,
        error === null ? null : React.createElement('p', { role: 'alert', className: 'dsh-papercuts-error' }, error),
      )
    }

    function apply(ctx) {
      const actions = resolveActions(ctx.layout)
      const controller = createController({
        doc: document,
        win: window,
        storage: safeStorage(),
        actions,
      })
      if (actions === null) warn('ctx.layout width actions not found; widths will be recorded but not restored')

      /** Shared configForms service, when the settings plugin is composed. */
      let formsService
      const keymap = createKeymapController({
        doc: document,
        win: window,
        getConfig: () => readKeymap(switches.getSnapshot()),
        getBusyEnter: () => readBusyEnter(formsService),
        log: (...args) => warn('keymap:', ...args),
      })

      /** The layout feature follows the switch; an unknown value means on. */
      const layoutOn = () => {
        const snapshot = switches.getSnapshot()
        const value = snapshot === undefined ? undefined : snapshot.value
        return value === undefined || value.layoutMemory !== false
      }

      const sync = () => {
        if (layoutOn()) controller.start()
        else controller.stop()
        if (readKeymap(switches.getSnapshot()).enabled) keymap.start()
        else keymap.stop()
      }

      const attach = () => { if (layoutOn()) controller.start() }
      ctx.effect(() => controller.stop, 'papercuts: teardown')
      ctx.effect(() => keymap.stop, 'papercuts: keymap teardown')
      ctx.effect(() => switches.subscribe(sync), 'papercuts: switches')
      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'papercuts-layout-memory',
        order: 200,
        inject: () => ({ attach }),
      }, LayoutMemoryProbe)), 'papercuts: probe')

      ctx.effect(() => injectStyles(document), 'papercuts: styles')
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'papercuts: dictionaries')
      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PACKAGE,
        locale: LOCALE_NS,
      }, FeatureSwitches)), 'papercuts: switches panel')

      ctx.inject(['configForms'], (scope) => {
        formsService = scope.get('configForms')
        const form = formsService.get(PACKAGE)
        switches.attach(form)
        scope.effect(() => () => {
          switches.detach()
          formsService = undefined
        }, 'papercuts: config form')
      })
    }

    module.exports.apply = apply
    module.exports.inject = ['slots', 'layout', 'locale']
    // Test-only surface: pure helpers and the controller factory. Never consumed
    // by the host; the package's client API is apply + inject alone.
    module.exports.__internals = {
      STORAGE_KEY,
      SCHEMA_VERSION,
      SIDEBAR_MIN,
      SIDEBAR_MAX,
      clampWidth,
      resolveActions,
      readPreferences,
      writePreferences,
      parseColumns,
      renderedColumns,
      createController,
      KEY_BEHAVIORS,
      KEYMAP_DEFAULTS,
      readKeymap,
      classifyEnterGesture,
      readBusyEnter,
      createKeymapController,
      BehaviorSelect,
      MODULES,
      readActiveModule,
      writeActiveModule,
      LayoutMemoryProbe,
      FeatureSwitches,
      createSwitchStore,
      injectStyles,
    }
    return module.exports
  },
})
