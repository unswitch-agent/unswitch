import { Component, Fragment, lazy, type ComponentType, type ErrorInfo, type ReactNode } from "react";
import { t, wordsReady } from "@/lib/i18n";
import {
  canGoHome,
  clearRecoveryRecord,
  goHome,
  handleBoundaryError,
  hasActiveRecoveryRecord,
  isChunkLoadError,
  recoverView,
  resolveLazyModule,
  type RecoveryDeps,
} from "@/lib/recovery";

export type ErrorBoundaryVariant = "page" | "view" | "compact";

interface Props {
  children: ReactNode;
  resetKey?: string | number | null;
  compact?: boolean;
  variant?: ErrorBoundaryVariant;
  recoveryDeps?: RecoveryDeps;
  onRecover?: () => void;
  onGoHome?: () => void;
}

interface State {
  hasError: boolean;
  error: Error | null;
  retryAttempt: number;
}

/** Lazy-loads a named component export and the texts it needs, with automatic recovery for Vite preload failures. */
export function lazyImport<M, P>(
  loader: () => Promise<M>,
  pick: (mod: M) => ComponentType<P>,
  deps?: RecoveryDeps,
) {
  return lazy(() => resolveLazyModule(async () => (await Promise.all([loader(), wordsReady()]))[0], pick, deps));
}

/** Catches rendering exceptions and offers reliable recovery for stale chunks, transient widgets, and failed routes. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { hasError: false, error: null, retryAttempt: 0 };
  private clearTimer: ReturnType<typeof setTimeout> | null = null;

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error };
  }

  private clearPendingTimer() {
    if (this.clearTimer !== null) {
      clearTimeout(this.clearTimer);
      this.clearTimer = null;
    }
  }

  private scheduleHealthyClear() {
    if (this.state.hasError || this.resolvedVariant() === "compact" || this.clearTimer !== null) return;
    if (!hasActiveRecoveryRecord(this.props.recoveryDeps?.storage)) return;
    this.clearTimer = setTimeout(() => {
      this.clearTimer = null;
      if (!this.state.hasError) {
        clearRecoveryRecord(this.props.recoveryDeps?.storage);
      }
    }, 5000);
  }

  override componentDidMount() {
    this.scheduleHealthyClear();
  }

  override componentDidUpdate(prevProps: Props) {
    if (prevProps.resetKey !== this.props.resetKey && (this.state.hasError || this.state.retryAttempt > 0)) {
      this.setState({ hasError: false, error: null, retryAttempt: 0 });
      return;
    }
    if (!this.state.hasError) {
      this.scheduleHealthyClear();
    }
  }

  override componentWillUnmount() {
    this.clearPendingTimer();
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    this.clearPendingTimer();
    console.error("[ui] render error:", error.message, info.componentStack);
    handleBoundaryError(error, this.props.recoveryDeps);
  }

  private resolvedVariant(): ErrorBoundaryVariant {
    return this.props.variant ?? (this.props.compact ? "compact" : "page");
  }

  private handleRetry = () => {
    if (this.props.onRecover) {
      this.props.onRecover();
      return;
    }
    if (this.resolvedVariant() === "compact" && !isChunkLoadError(this.state.error) && this.state.retryAttempt === 0) {
      this.setState((s) => ({ hasError: false, error: null, retryAttempt: s.retryAttempt + 1 }));
      return;
    }
    recoverView(this.props.recoveryDeps);
  };

  private handleGoHome = () => {
    if (this.props.onGoHome) {
      this.props.onGoHome();
      return;
    }
    goHome(this.props.recoveryDeps);
  };

  override render() {
    if (!this.state.hasError) {
      return <Fragment key={this.state.retryAttempt}>{this.props.children}</Fragment>;
    }

    const variant = this.resolvedVariant();
    if (variant === "compact") {
      return (
        <div role="alert" className="flex flex-col items-center justify-center gap-2.5 p-6 text-center">
          <p className="text-sm font-medium text-ink">{t("errorBoundary.title")}</p>
          <p className="max-w-xs text-xs text-ink-3">{t("errorBoundary.body")}</p>
          <button
            type="button"
            onClick={this.handleRetry}
            className="inline-flex min-h-9 items-center rounded-xl border border-line-strong bg-surface px-3.5 text-xs font-medium text-ink hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            {t("errorBoundary.retry")}
          </button>
        </div>
      );
    }

    const showHome = Boolean(this.props.onGoHome) || canGoHome(this.props.recoveryDeps?.location);
    const wrapperClass =
      variant === "view"
        ? "grid h-full min-h-[16rem] place-items-center overflow-y-auto px-6 py-8"
        : "canvas grid min-h-dvh place-items-center overflow-y-auto px-6 py-8";

    return (
      <div role="alert" className={wrapperClass}>
        <div className="flex max-w-sm flex-col items-center text-center">
          <h1 className="font-display text-xl text-ink sm:text-2xl">{t("errorBoundary.title")}</h1>
          <p className="mt-2 text-sm text-ink-2">{t("errorBoundary.body")}</p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={this.handleRetry}
              className="inline-flex min-h-10 items-center rounded-xl bg-accent px-4 py-2 text-sm font-semibold text-accent-ink hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              {t("errorBoundary.retry")}
            </button>
            {showHome && (
              <button
                type="button"
                onClick={this.handleGoHome}
                className="inline-flex min-h-10 items-center rounded-xl border border-line-strong bg-surface px-4 py-2 text-sm font-medium text-ink hover:bg-sunken focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                {t("errorBoundary.goHome")}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}

interface OverlayProps {
  children: ReactNode;
  resetKey?: string | number | null;
  recoveryDeps?: RecoveryDeps;
  onError?: () => void;
}

interface OverlayState {
  hasError: boolean;
}

/** Isolates global modals and overlays so a dialog error or stale chunk cannot tear down the main shell. */
export class OverlayErrorBoundary extends Component<OverlayProps, OverlayState> {
  override state: OverlayState = { hasError: false };

  static getDerivedStateFromError(): OverlayState {
    return { hasError: true };
  }

  override componentDidUpdate(prevProps: OverlayProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ui] overlay error:", error.message, info.componentStack);
    handleBoundaryError(error, this.props.recoveryDeps);
    this.props.onError?.();
  }

  override render() {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}
