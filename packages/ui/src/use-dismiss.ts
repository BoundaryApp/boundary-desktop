import { createContext, useContext, useEffect, useRef, type RefObject } from "react"
import "./lib/copy-marker.js"
import { useOwnerDocument, useOwnerWindow } from "./ownerDocument.js"

/**
 * How deep the UI under it is nested in sheets. `Sheet` provides its own depth to its
 * children, so a sheet opened inside another one ranks above it whichever mounted first.
 */
export const EscapeDepthContext = createContext(0)

/**
 * The depth of a layer over the whole app, such as the bug report. A layer is mounted beside
 * the app, not in it, so it provides this through `EscapeDepthContext` to rank above any sheet.
 */
export const LAYER_DEPTH = 1000

interface EscapeEntry {
  depth: number
  order: number
}

const escapeStacks = new WeakMap<Window, Set<EscapeEntry>>()
let nextOrder = 0

function escapeStack(win: Window): Set<EscapeEntry> {
  let stack = escapeStacks.get(win)
  if (!stack) {
    stack = new Set()
    escapeStacks.set(win, stack)
  }
  return stack
}

/** The deepest entry, and of those the one registered last. */
function topEntry(stack: Set<EscapeEntry>): EscapeEntry | undefined {
  let top: EscapeEntry | undefined
  for (const entry of stack) {
    if (!top || entry.depth > top.depth || (entry.depth === top.depth && entry.order > top.order)) {
      top = entry
    }
  }
  return top
}

/**
 * Whether a layer over the whole app is open, so Escape belongs to it. A listener of its own
 * behind the layer checks this before acting on Escape; `useEscapeToClose` and `useDismiss`
 * already do.
 */
export function layerTakesEscape(win: Window = window): boolean {
  return (topEntry(escapeStack(win))?.depth ?? 0) > LAYER_DEPTH
}

/**
 * Esc closes the open sheet or dialog. Only the innermost one that uses this hook acts on a
 * given Escape: a sheet opened inside another closes alone. `disabled` (closed) takes it off
 * the stack; `paused` (saving) keeps its place but ignores Escape, so the sheet under it
 * stays open too. `accepts`, when given, decides per Escape whether this one is for it; a
 * refused Escape is left alone (not prevented), so the field it came from keeps its own
 * behaviour. Returns the depth to provide to nested content through `EscapeDepthContext`.
 */
export function useEscapeToClose(
  onClose: () => void,
  disabled = false,
  paused = false,
  accepts?: (event: KeyboardEvent) => boolean
): number {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const pausedRef = useRef(paused)
  pausedRef.current = paused
  const acceptsRef = useRef(accepts)
  acceptsRef.current = accepts
  const depth = useContext(EscapeDepthContext) + 1
  const win = useOwnerWindow()
  useEffect(() => {
    if (disabled) return
    const stack = escapeStack(win)
    const entry: EscapeEntry = { depth, order: nextOrder++ }
    stack.add(entry)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      if (topEntry(stack) !== entry || pausedRef.current) return
      if (acceptsRef.current && !acceptsRef.current(event)) return
      event.preventDefault()
      closeRef.current()
    }
    win.addEventListener("keydown", onKeyDown)
    return () => {
      stack.delete(entry)
      win.removeEventListener("keydown", onKeyDown)
    }
  }, [depth, disabled, win])
  return depth
}

interface DismissOptions {
  /** Where focus goes after Escape, when it was inside the popover. */
  returnFocusTo?: RefObject<HTMLElement | null>
}

/**
 * Closes a popover that isn't a menu (an explainer, a confirm) the way `PopoverContent`
 * closes menus: a pointer-down outside `ref` or Escape. Escape is consumed, so a sheet
 * underneath stays open, and focus goes back to `returnFocusTo` unless it had already
 * left the popover. Behind a layer (`LAYER_DEPTH`) it leaves Escape to the layer.
 */
export function useDismiss(
  ref: RefObject<HTMLElement | null>,
  open: boolean,
  onDismiss: () => void,
  { returnFocusTo }: DismissOptions = {}
): void {
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss
  const doc = useOwnerDocument()
  const win = useOwnerWindow()
  const inLayer = useContext(EscapeDepthContext) >= LAYER_DEPTH
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) dismissRef.current()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      if (!inLayer && layerTakesEscape(win)) return
      event.preventDefault()
      const active = doc.activeElement
      const focusWasInside =
        !active || active === doc.body || Boolean(ref.current?.contains(active))
      dismissRef.current()
      if (focusWasInside) returnFocusTo?.current?.focus()
    }
    // Capture, so Escape is consumed before window-level handlers (sheets, run stop) see it.
    doc.addEventListener("pointerdown", onPointerDown, true)
    doc.addEventListener("keydown", onKeyDown, true)
    return () => {
      doc.removeEventListener("pointerdown", onPointerDown, true)
      doc.removeEventListener("keydown", onKeyDown, true)
    }
  }, [open, ref, returnFocusTo, doc, win, inLayer])
}
