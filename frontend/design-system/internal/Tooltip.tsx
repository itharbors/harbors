import { bindPopup } from '@itharbors/ui-primitives/behaviors/popup'
import { popupExitDuration } from './layer-motion.js'
import { cloneElement, isValidElement, useId, useLayoutEffect, useRef, type ReactNode } from 'react'

export interface TooltipProps {
  readonly content: ReactNode
  readonly side?: 'top' | 'right' | 'bottom' | 'left'
  readonly align?: 'start' | 'center' | 'end'
  readonly dismissOnClick?: boolean
  readonly disabled?: boolean
  readonly children: ReactNode
}

export function anchor(node: ReactNode, attributes: Record<string, string | undefined>) {
  return isValidElement<{ slot?: string }>(node) && typeof node.type === 'string'
    ? cloneElement(node, { ...attributes, slot: 'anchor' })
    : <span {...attributes} slot="anchor">{node}</span>
}

export function Tooltip({ content, side = 'top', align = 'center', dismissOnClick, disabled, children }: TooltipProps) {
  const id = useId()
  const popup = useRef<HTMLElementTagNameMap['v-popup']>(null)
  const active = !disabled && !!content
  useLayoutEffect(() => {
    const node = popup.current
    if (!active || !node) return
    const binding = bindPopup(node, 'tooltip', { exitDuration: popupExitDuration(node) })
    const trigger = node.querySelector<HTMLElement>(':scope > [slot="anchor"]')
    const events = new AbortController()
    if (dismissOnClick && trigger) {
      // The primitive retains a focused tooltip on pointerleave. Rail buttons
      // keep focus after activation, so explicitly end the hover interaction.
      const { signal } = events
      const close = () => binding.close()
      trigger.addEventListener('click', close, { capture: true, signal })
      trigger.addEventListener('pointerleave', close, { signal })
      trigger.addEventListener('pointercancel', close, { signal })
      node.addEventListener('pointerleave', close, { signal })
      node.ownerDocument.defaultView?.addEventListener('blur', close, { signal })
    }
    const nested = node.querySelector<HTMLElement>(':scope > v-popup[slot="anchor"] > [slot="anchor"]')
    if (nested) {
      node.anchorElement = nested
      nested.addEventListener('focus', binding.open)
    }
    return () => {
      nested?.removeEventListener('focus', binding.open)
      events.abort()
      binding.dispose()
    }
  }, [active, dismissOnClick])
  return (
    <v-popup ref={popup} className="hb-float" distance={6}
      placement={align === 'center' ? side : side + '-' + align}>
      {anchor(children, active ? { 'aria-describedby': id } : {})}
      <span id={id} role="tooltip" className="hb-tooltip__content">{content}</span>
    </v-popup>
  )
}
