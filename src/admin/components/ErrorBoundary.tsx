import { Component, type ErrorInfo, type ReactNode } from 'react';

/** Catches render errors in a page so the shell (and navigation) keeps working. */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Page error', error, info.componentStack);
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    const chunk = /dynamically imported module|Failed to fetch|Importing a module script failed/i.test(this.state.error.message);
    return (
      <div role="alert" className="mx-auto max-w-lg rounded-xl border border-kumo-line bg-kumo-base p-6">
        <h2 className="text-lg font-semibold text-kumo-default">{chunk ? 'PodKit has been updated' : 'This page hit a problem'}</h2>
        <p className="mt-2 text-sm text-kumo-subtle">
          {chunk ? 'Reload to get the latest version of the console.' : this.state.error.message}
        </p>
        <button
          type="button"
          className="mt-4 rounded-lg border border-kumo-line px-3 py-1.5 text-sm text-kumo-default hover:bg-kumo-tint"
          onClick={() => (chunk ? location.reload() : this.setState({ error: null }))}
        >
          {chunk ? 'Reload' : 'Try again'}
        </button>
      </div>
    );
  }
}
