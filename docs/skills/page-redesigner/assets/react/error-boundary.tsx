/**
 * components/ui/error-boundary.tsx — a render crash must never white-screen the app.
 * Mount one per route (or per critical panel): <ErrorBoundary fallbackTitle="Dashboard">
 *   <DashboardPage/> </ErrorBoundary>
 * Class components are still the only React primitive that catches render errors.
 */
import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { ErrorState } from './states';

export class ErrorBoundary extends Component<
  { children: ReactNode; fallbackTitle?: string },
  { error: Error | null }
> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Route to your observability sink here (Sentry, console.error in dev only).
    if (import.meta.env.DEV) console.error('[ErrorBoundary]', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <ErrorState
          title={`${this.props.fallbackTitle ?? 'This section'} hit an error`}
          detail={import.meta.env.DEV ? this.state.error.message : 'Please retry — the rest of the app is unaffected.'}
          onRetry={() => this.setState({ error: null })}
        />
      );
    }
    return this.props.children;
  }
}
