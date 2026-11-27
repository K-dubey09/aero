'use client'

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { toast } from 'sonner'
import { authRequest, type SessionUser } from '@/lib/auth-client'
import { Eye, EyeOff, Loader2, ShieldCheck, UserRound } from 'lucide-react'

interface Props {
  open: boolean
  onOpenChange: (o: boolean) => void
  onAuthed: (user: SessionUser) => void
}

/**
 * Sign-in / create-account dialog. Everything is validated client-side for
 * instant feedback; the server re-validates and owns the session cookie.
 */
export default function AuthDialog({ open, onOpenChange, onAuthed }: Props) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // reset the form each time the dialog opens
  const [lastOpen, setLastOpen] = useState(false)
  if (open !== lastOpen) {
    setLastOpen(open)
    if (open) { setError(null); setPassword('') }
  }

  const submit = async () => {
    if (busy) return
    const mail = email.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(mail)) { setError('Please enter a valid email address.'); return }
    if (password.length < 8) { setError('Password must be at least 8 characters.'); return }
    setBusy(true)
    setError(null)
    try {
      const user = await authRequest(mode === 'signin' ? 'login' : 'register', mail, password)
      onAuthed(user)
      onOpenChange(false)
      toast.success(mode === 'signin' ? `Signed in as ${user.email}` : `Welcome aboard, ${user.email}!`)
      setPassword('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong — please retry.')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Enter' && open) void submit() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, email, password, mode, busy])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="glass-strong sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" aria-hidden />
            {mode === 'signin' ? 'Sign in to AeroGuard' : 'Create your AeroGuard account'}
          </DialogTitle>
          <DialogDescription>
            Your family shield, saved places and personalised guidance are private to
            your account — names and health details are encrypted in the database and
            visible only to you.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-1">
          <div className="grid grid-cols-2 gap-1.5 rounded-lg border p-1">
            {(['signin', 'signup'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => { setMode(m); setError(null) }}
                className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${mode === m ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                aria-pressed={mode === m}
              >
                {m === 'signin' ? 'Sign in' : 'Create account'}
              </button>
            ))}
          </div>

          <div>
            <label className="text-sm font-medium" htmlFor="auth-email">Email</label>
            <Input
              id="auth-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="mt-1.5"
            />
          </div>

          <div>
            <label className="text-sm font-medium" htmlFor="auth-password">Password</label>
            <div className="relative mt-1.5">
              <Input
                id="auth-password"
                type={showPw ? 'text' : 'password'}
                autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'signup' ? 'At least 8 characters' : 'Your password'}
                className="pr-10"
              />
              <button
                type="button"
                onClick={() => setShowPw((s) => !s)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label={showPw ? 'Hide password' : 'Show password'}
              >
                {showPw ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
              </button>
            </div>
          </div>

          {error && (
            <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert">
              {error}
            </p>
          )}

          <Button onClick={submit} disabled={busy} className="w-full gap-2">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <UserRound className="h-4 w-4" aria-hidden />}
            {busy ? 'Please wait…' : mode === 'signin' ? 'Sign in' : 'Create account & sign in'}
          </Button>

          <p className="text-[11px] leading-relaxed text-muted-foreground text-center">
            Passwords are salted &amp; hashed (scrypt), never stored in plain text.
            Sessions are signed HttpOnly cookies — no tokens in the browser.
          </p>
        </div>
      </DialogContent>
    </Dialog>
  )
}
