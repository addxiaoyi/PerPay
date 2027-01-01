import { CSPProvider } from "@base-ui/react/csp-provider";
import { TooltipProvider } from "./components/ui/tooltip";
import { StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { createBrowserRouter, RouterProvider } from "react-router";

import { AppErrorBoundary } from "./app-error-boundary";
import { queryClient } from "./api/client";
import { adminBasePath } from "./admin-base";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("找不到管理界面挂载点。");
const reactRoot = createRoot(root);

function BootLoading() {
  return <main className="mx-auto flex min-h-svh max-w-md flex-col justify-center gap-3 p-6" role="status">
    <h1 className="text-xl font-semibold">正在打开工作台</h1>
    <p className="text-sm text-muted-foreground">正在准备页面资源…</p>
  </main>;
}

function BootFailure() {
  return <main className="mx-auto flex min-h-svh max-w-md flex-col justify-center gap-4 p-6" role="alert">
    <h1 className="text-xl font-semibold">页面资源暂时无法加载</h1>
    <p className="text-sm text-muted-foreground">请检查网络连接后重新加载页面。</p>
    <button className="min-h-10 w-fit rounded-md border px-4 text-sm font-medium hover:bg-muted" type="button" onClick={() => window.location.reload()}>重新加载</button>
  </main>;
}

const portal = document.querySelector('meta[name="perpay-portal"]');
const basename = portal ? document.querySelector<HTMLMetaElement>('meta[name="perpay-router-base"]')?.content ?? adminBasePath() : adminBasePath();
// The backend also serves /admin; canonicalize it before the router matches /admin/.
if (window.location.pathname === basename.slice(0, -1)) {
  window.history.replaceState(
    window.history.state,
    "",
    basename + window.location.search + window.location.hash,
  );
}
function renderApplication(content: React.ReactNode) {
  reactRoot.render(
    <StrictMode>
      <CSPProvider disableStyleElements>
        <TooltipProvider>
          <AppErrorBoundary>
            <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>
          </AppErrorBoundary>
        </TooltipProvider>
      </CSPProvider>
    </StrictMode>,
  );
}

renderApplication(<BootLoading />);
try {
  const routes = portal
    ? (await import("./portal/routes")).portalRoutes()
    : (await import("./App")).appRoutes;
  const router = createBrowserRouter(routes, { basename });
  renderApplication(<Suspense fallback={<BootLoading />}><RouterProvider router={router} /></Suspense>);
} catch {
  renderApplication(<BootFailure />);
}
