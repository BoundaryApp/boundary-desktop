import * as React from "react"

import { FormError } from "./alert.js"
import { Button } from "./button.js"
import { useEscapeToClose } from "./use-dismiss.js"

/**
 * A confirm that opens in place under the row or card it acts on, for removing something without
 * a sheet. Cancel and Escape close it; neither works while `busy`. Pass `escapeDisabled` while a
 * sheet is open over it, so Escape closes the sheet instead. Without `onConfirm` only the cancel
 * button shows, for something that can't be done and only needs acknowledging.
 */
function InlineConfirm({
  label,
  confirmLabel,
  cancelLabel = "Cancel",
  busy = false,
  error,
  escapeDisabled = false,
  onCancel,
  onConfirm,
  children,
}: {
  /** The dialog's accessible name, such as "Remove the GitHub login". */
  label: string
  /** The danger button's text. */
  confirmLabel?: React.ReactNode
  /** The cancel button's text, when "Cancel" would mislead (such as "Keep it"). */
  cancelLabel?: React.ReactNode
  busy?: boolean
  error?: React.ReactNode
  escapeDisabled?: boolean
  onCancel: () => void
  onConfirm?: () => void
  /** What happens if they confirm. */
  children: React.ReactNode
}) {
  useEscapeToClose(onCancel, escapeDisabled, busy)
  return (
    <div className="wb-inline-confirm" role="alertdialog" aria-label={label}>
      <p>{children}</p>
      <FormError>{error}</FormError>
      <div className="wb-inline-confirm-actions">
        <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>
          {cancelLabel}
        </Button>
        {onConfirm ? (
          <Button type="button" variant="danger" disabled={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

export { InlineConfirm }
