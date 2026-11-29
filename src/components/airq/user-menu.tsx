'use client'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { LogOut, ShieldCheck, UserRound } from 'lucide-react'
import type { SessionUser } from '@/lib/auth-client'

interface Props {
  user: SessionUser | null
  onOpenSignIn: () => void
  onSignOut: () => void
}

/** Header account control: compact "Sign in" button for guests, avatar menu for users. */
export default function UserMenu({ user, onOpenSignIn, onSignOut }: Props) {
  if (!user) {
    return (
      <Button variant="outline" size="sm" onClick={onOpenSignIn} className="gap-1.5" aria-label="Sign in to AeroGuard">
        <UserRound className="h-4 w-4 text-primary" aria-hidden />
        <span className="hidden sm:inline">Sign in</span>
      </Button>
    )
  }

  const initial = user.email.slice(0, 1).toUpperCase() || '?'
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className="flex h-8 w-8 items-center justify-center rounded-full border border-primary/40 bg-primary text-sm font-bold text-primary-foreground transition-colors hover:bg-primary/90"
          aria-label={`Account: ${user.email}`}
        >
          {initial}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-primary" aria-hidden />
          <span className="truncate max-w-[180px]" title={user.email}>{user.email}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onSignOut} className="gap-2 text-muted-foreground focus:text-destructive">
          <LogOut className="h-4 w-4" aria-hidden /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
