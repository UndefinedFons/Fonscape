import { Component, lazy } from "react";
import type { ComponentType, ErrorInfo, ReactNode } from "react";
import { clearFailedContentRequests } from "../content/index.ts";

interface ErrorBoundaryProps {
  children?: ReactNode;
}

interface ErrorBoundaryState {
  failed: boolean;
}

export function AppErrorFallback() {
  return <main className="app-error-boundary" role="alert">
    <section className="app-error-boundary-panel material-panel">
      <span className="eyebrow">FONSCAPE RECOVERY</span>
      <h1>页面暂时无法显示</h1>
      <p>资源加载可能被中断，或页面遇到了未预期的错误。重新加载通常可以恢复。</p>
      <button type="button" onClick={() => window.location.reload()}>重新加载</button>
    </section>
  </main>;
}

function RouteErrorFallback({ onRetry }: { onRetry: () => void }) {
  return <section className="route-load-error material-panel" role="alert">
    <h2>内容暂时无法加载</h2>
    <p>网络请求可能暂时中断，请重试。</p>
    <button type="button" onClick={onRetry}>重试</button>
  </section>;
}

export class AppErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("Fonscape application render failed.", error, errorInfo.componentStack);
  }

  render() {
    return this.state.failed ? <AppErrorFallback /> : this.props.children;
  }
}

class RouteModuleError extends Error {
  readonly reset: () => void;

  constructor(cause: unknown, reset: () => void) {
    super("Route module failed to load", { cause });
    this.reset = reset;
  }
}

// React.lazy caches rejections. Replace only the failed component once the
// boundary catches the error, so retry and later navigation load it afresh.
export function retryableLazy<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  function createComponent(): ComponentType<Props> {
    return lazy(async () => {
      try {
        return { default: await load() };
      } catch (cause) {
        throw new RouteModuleError(cause, () => { Page = createComponent(); });
      }
    });
  }
  let Page = createComponent();
  return function RetryablePage(props: Props) {
    return <Page {...props} />;
  };
}

export class RouteErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    if (error instanceof RouteModuleError) error.reset();
    else if (error && typeof error === "object" && "reset" in error && typeof error.reset === "function") {
      (error.reset as () => void)();
    }
    console.error("Fonscape route content failed to render.", error, errorInfo.componentStack);
  }

  retry = () => {
    clearFailedContentRequests();
    this.setState({ failed: false });
  };

  render() {
    return this.state.failed
      ? <RouteErrorFallback onRetry={this.retry} />
      : this.props.children;
  }
}
