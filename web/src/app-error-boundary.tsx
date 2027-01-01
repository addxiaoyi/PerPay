import { Component, type ReactNode } from "react";

export class AppErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;

    return (
      <main className="flex min-h-svh items-center justify-center p-6">
        <section className="w-full max-w-md space-y-4 rounded-xl border p-6" role="alert">
          <h1 className="text-xl font-semibold">页面加载失败</h1>
          <p className="text-sm text-muted-foreground">重新加载会丢失未保存内容。</p>
          <button
            type="button"
            className="inline-flex min-h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
            onClick={() => window.location.reload()}
          >
            重新加载
          </button>
        </section>
      </main>
    );
  }
}
