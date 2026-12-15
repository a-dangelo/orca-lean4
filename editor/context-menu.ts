import type { EditorView } from '@codemirror/view'
import { glyphAtCoords } from './navigation'

export type ContextMenuActionId =
  | 'definition' | 'typeDefinition' | 'declaration' | 'peekDefinition'
  | 'references' | 'toggleInfoView' | 'documentSymbols' | 'restartFile'

export function createEditorContextMenu(options: {
  view: EditorView
  mountRoot?: HTMLElement
  isMac?: boolean
  onAction: (action: ContextMenuActionId, offset: number) => void
}) {
  const { view, onAction } = options
  const doc = view.dom.ownerDocument
  const win = doc.defaultView!
  const isMac = options.isMac ?? /Mac/i.test(win.navigator.platform)
  const mount = options.mountRoot ?? doc.body
  const menu = doc.createElement('div')
  menu.className = 'lean4-context-menu'
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', 'Lean editor actions')

  const modShift = isMac ? '⌘⇧' : 'Ctrl+Shift+'
  const items: readonly [ContextMenuActionId, string, string?][] = [
    ['definition', 'Go to Definition', 'F12'],
    ['typeDefinition', 'Go to Type Definition'],
    ['declaration', 'Go to Declaration'],
    ['peekDefinition', 'Peek Definition', isMac ? '⌥F12' : 'Alt+F12'],
    ['references', 'Find All References', isMac ? '⇧F12' : 'Shift+F12'],
    ['toggleInfoView', 'Toggle InfoView', modShift + 'I'],
    ['documentSymbols', 'Go to Symbol in File', modShift + 'O'],
    ['restartFile', 'Restart File', modShift + 'R']
  ]
  const buttons: HTMLButtonElement[] = []
  const controller = new win.AbortController()
  const { signal } = controller
  let offset = 0

  function close() { menu.remove() }

  for (const [action, label, shortcut] of items) {
    if (action === 'toggleInfoView') {
      const divider = doc.createElement('div')
      divider.className = 'lean4-context-divider'
      divider.setAttribute('role', 'separator')
      menu.append(divider)
    }
    const button = doc.createElement('button')
    button.type = 'button'
    button.tabIndex = -1
    button.setAttribute('role', 'menuitem')
    button.setAttribute('aria-label', label)
    button.textContent = label
    if (shortcut) {
      const hint = doc.createElement('kbd')
      hint.textContent = shortcut
      button.append(hint)
    }
    button.addEventListener('click', () => {
      close()
      view.focus()
      onAction(action, offset)
    }, { signal })
    menu.append(button)
    buttons.push(button)
  }

  menu.addEventListener('keydown', event => {
    const index = buttons.indexOf(doc.activeElement as HTMLButtonElement)
    switch (event.key) {
      case 'ArrowDown': buttons[(index + 1) % buttons.length].focus(); break
      case 'ArrowUp': buttons[(index - 1 + buttons.length) % buttons.length].focus(); break
      case 'Home': buttons[0].focus(); break
      case 'End': buttons[buttons.length - 1].focus(); break
      case 'Enter':
      case ' ': buttons[index]?.click(); break
      case 'Escape':
        close()
        view.focus()
        break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
  }, { signal })

  view.dom.addEventListener('contextmenu', event => {
    if (event.shiftKey) return
    event.preventDefault()
    const sel = view.state.selection.main
    const point = { x: event.clientX, y: event.clientY }
    const pos = view.posAtCoords(point)
    const target = event.target as Node | null
    const inGutter = target !== null &&
      ((target as Element).closest?.('.cm-gutters') ?? target.parentElement?.closest?.('.cm-gutters')) !== null
    const inTextArea = pos !== null && target !== null && !inGutter &&
      (view.contentDOM.contains(target) || view.scrollDOM.contains(target))
    const glyph = inTextArea ? glyphAtCoords(view, point, pos) : null
    offset = inTextArea ? (glyph ?? pos) : sel.head
    if (sel.empty || offset < sel.from || offset > sel.to) {
      view.dispatch({ selection: { anchor: offset } })
    }

    mount.append(menu)
    const { width, height } = menu.getBoundingClientRect()
    menu.style.left = Math.max(8, Math.min(event.clientX, win.innerWidth - width - 8)) + 'px'
    menu.style.top = Math.max(8, Math.min(event.clientY, win.innerHeight - height - 8)) + 'px'
    buttons[0].focus({ preventScroll: true })
  }, { signal })

  function closeOutside(event: Event) {
    if (menu.isConnected && !event.composedPath().includes(menu)) close()
  }
  win.addEventListener('mousedown', closeOutside, { capture: true, signal })
  win.addEventListener('pointerdown', closeOutside, { capture: true, signal })
  menu.addEventListener('focusout', event => {
    if (event.relatedTarget && !menu.contains(event.relatedTarget as Node)) close()
  }, { signal })
  view.scrollDOM.addEventListener('scroll', close, { signal })
  win.addEventListener('scroll', close, { signal })
  win.addEventListener('resize', close, { signal })
  win.addEventListener('blur', close, { signal })

  return {
    isOpen: () => menu.isConnected,
    close,
    dispose() {
      controller.abort()
      close()
    }
  }
}
