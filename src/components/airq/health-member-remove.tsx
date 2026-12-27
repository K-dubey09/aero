'use client'

/**
 * Two-step remove control for a family member (conversion-and-trust: a
 * destructive action on health data never fires on the first tap). The first
 * tap arms the control (trash → confirm/cancel pair); only the explicit
 * confirm deletes. Self-contained so health-view keeps its size budget.
 */
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Check, Trash2, X } from 'lucide-react'

export function MemberRemoveButton({ name, onConfirm }: { name: string; onConfirm: () => void }) {
  const [arming, setArming] = useState(false)

  if (arming) {
    return (
      <span className="flex items-center gap-0.5">
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-destructive hover:bg-destructive/10"
          onClick={() => { setArming(false); onConfirm() }}
          aria-label={`Confirm removing ${name}`}
        >
          <Check className="h-3.5 w-3.5" aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          onClick={() => setArming(false)}
          aria-label={`Cancel removing ${name}`}
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </Button>
      </span>
    )
  }

  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-7 w-7 text-muted-foreground hover:text-destructive"
      onClick={() => setArming(true)}
      aria-label={`Remove ${name} — a second tap confirms`}
      title="Removing affects health guidance for this person — tap again to confirm"
    >
      <Trash2 className="h-3.5 w-3.5" aria-hidden />
    </Button>
  )
}
