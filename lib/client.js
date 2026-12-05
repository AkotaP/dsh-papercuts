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
      writeFailed: 'Could not save the change. Try again.',
    }

    /** One card per layer, in page order. */
    const CARDS = [
      {
        id: 'ui',
        titleKey: 'layerUi',
        hintKey: 'layerUiHint',
        rows: [
          [['layoutMemory'], 'layoutMemory', 'layoutMemoryHint'],
        ],
      },
      {
        id: 'agent',
        titleKey: 'layerAgent',
        hintKey: 'layerAgentHint',
        rows: [
          [['ptc', 'ask'], 'ptcAsk', 'ptcAskHint'],
          [['ptc', 'approval'], 'ptcApproval', 'ptcApprovalHint'],
          [['ptc', 'jobs'], 'ptcJobs', 'ptcJobsHint'],
          [['ptc', 'agent'], 'ptcAgent', 'ptcAgentHint'],
          [['ptc', 'terminal'], 'ptcTerminal', 'ptcTerminalHint'],
        ],
      },
      {
        id: 'system',
        titleKey: 'layerSystem',
        hintKey: 'layerSystemHint',
        rows: [
          [['aclRepair'], 'aclRepair', 'aclRepairHint'],
          [['tempRepair'], 'tempRepair', 'tempRepairHint'],
        ],
      },
    ]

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

    // Card chrome mirrors the settings cards the Plugins page itself draws.
    const STYLE_ID = 'dsh-papercuts'
    const STYLES = [
      '.dsh-papercuts-card{box-sizing:border-box;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill);overflow:hidden;display:flex;flex-direction:column;min-width:0}',
      '.dsh-papercuts-head{width:100%;box-sizing:border-box;display:flex;align-items:center;gap:10px;padding:14px 16px;background:transparent;border:0;color:inherit;font:inherit;text-align:left;cursor:pointer}',
      '.dsh-papercuts-head:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-papercuts-head:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.dsh-papercuts-headText{display:flex;flex-direction:column;gap:2px;flex:1 1 auto;min-width:0}',
      '.dsh-papercuts-title{margin:0;font-size:14px;font-weight:500;line-height:22px;color:var(--dsw-alias-label-primary)}',
      '.dsh-papercuts-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
      '.dsh-papercuts-chevron{flex:none;color:var(--dsw-alias-label-tertiary);transition:transform .16s ease}',
      '.dsh-papercuts-head[aria-expanded="true"] .dsh-papercuts-chevron{transform:rotate(180deg)}',
      '.dsh-papercuts-body{display:flex;flex-direction:column;padding:0 16px 6px}',
      '.dsh-papercuts-row{display:flex;align-items:center;justify-content:space-between;gap:8px 16px;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}',
      '.dsh-papercuts-body .dsh-papercuts-row:last-child{border-bottom:none}',
      '.dsh-papercuts-copy{display:flex;flex-direction:column;gap:2px;flex:1 1 auto;min-width:0}',
      '.dsh-papercuts-rowTitle{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:22px}',
      '.dsh-papercuts-rowHint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;overflow-wrap:anywhere}',
      '.dsh-papercuts-control{display:flex;align-items:center;flex:none}',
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
     * The three layer cards, rendered on the bundle detail page itself. Each
     * write goes to the row config, which the Host applies without a remount.
     */
    function FeatureSwitches(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const snapshot = React.useSyncExternalStore(switches.subscribe, switches.getSnapshot)
      const [error, setError] = React.useState(null)
      const [collapsed, setCollapsed] = React.useState(readCollapsed)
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
      const chevron = ChevronIcon === undefined
        ? React.createElement('span', { className: 'dsh-papercuts-chevron', 'aria-hidden': 'true' }, '▾')
        : React.createElement(ChevronIcon, { className: 'dsh-papercuts-chevron', size: 14, 'aria-hidden': 'true' })
      const cards = CARDS.map((card) => {
        const expanded = collapsed[card.id] !== true
        const rows = card.rows.map(([path, labelKey, hintKey]) => {
          const label = t(labelKey)
          const checked = read(path) !== false
          const control = SwitchControl === undefined
            ? React.createElement('input', {
                type: 'checkbox', checked, disabled: !ready, 'aria-label': label,
                onChange: (event) => change(path)(event.target.checked),
              })
            : React.createElement(SwitchControl, { checked, disabled: !ready, label, onChange: change(path) })
          return React.createElement('div', { key: path.join('.'), className: 'dsh-papercuts-row' },
            React.createElement('div', { className: 'dsh-papercuts-copy' },
              React.createElement('strong', { className: 'dsh-papercuts-rowTitle' }, label),
              React.createElement('small', { className: 'dsh-papercuts-rowHint' }, t(hintKey)),
            ),
            React.createElement('span', { className: 'dsh-papercuts-control' }, control),
          )
        })
        return React.createElement('section', { key: card.id, className: 'dsh-papercuts-card' },
          React.createElement('button', {
            type: 'button', className: 'dsh-papercuts-head', 'aria-expanded': expanded,
            'aria-controls': 'dsh-papercuts-body-' + card.id,
            onClick: () => toggle(card.id),
          },
            React.createElement('span', { className: 'dsh-papercuts-headText' },
              React.createElement('h3', { className: 'dsh-papercuts-title' }, t(card.titleKey)),
              React.createElement('small', { className: 'dsh-papercuts-hint' }, t(card.hintKey)),
            ),
            chevron,
          ),
          expanded
            ? React.createElement('div', { id: 'dsh-papercuts-body-' + card.id, className: 'dsh-papercuts-body' }, ...rows)
            : null,
        )
      })
      return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        ...cards,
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

      /** The layout feature follows the switch; an unknown value means on. */
      const layoutOn = () => {
        const snapshot = switches.getSnapshot()
        const value = snapshot === undefined ? undefined : snapshot.value
        return value === undefined || value.layoutMemory !== false
      }

      const sync = () => {
        if (layoutOn()) controller.start()
        else controller.stop()
      }

      const attach = () => { if (layoutOn()) controller.start() }
      ctx.effect(() => controller.stop, 'papercuts: teardown')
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
        const form = scope.get('configForms').get(PACKAGE)
        switches.attach(form)
        scope.effect(() => () => switches.detach(), 'papercuts: config form')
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
      LayoutMemoryProbe,
      FeatureSwitches,
      createSwitchStore,
      injectStyles,
    }
    return module.exports
  },
})
