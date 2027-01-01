import { createRoutesFromElements, Navigate, Route, useSearchParams } from "react-router";

function LegacyWorkspace() {
  const [query] = useSearchParams();
  const id = query.get("merchantId");
  return <Navigate replace to={id ? `/merchants/${encodeURIComponent(id)}/overview` : "/"} />;
}
export function portalRoutes() {
  const portal = document.querySelector<HTMLMetaElement>('meta[name="perpay-portal"]');
  const admin = portal?.content !== "merchant";
  return createRoutesFromElements(<Route lazy={async () => ({ Component: (await import("./shell")).PortalShell })} hydrateFallbackElement={<main className="mx-auto flex min-h-svh max-w-md items-center justify-center p-6" role="status">正在加载商户工作台…</main>} errorElement={<PortalFailure />}>
    <Route index lazy={async () => ({ Component: (await import("./overview")).PortalOverviewPage })} />
    <Route path="orders" lazy={async () => { const { PortalRecordsPage } = await import("./records"); return { Component: () => <PortalRecordsPage kind="orders" /> }; }} />
    <Route path="notifications" lazy={async () => { const { PortalRecordsPage } = await import("./records"); return { Component: () => <PortalRecordsPage kind="notifications" /> }; }} />
    <Route path="ledger" lazy={async () => { const { PortalRecordsPage } = await import("./records"); return { Component: () => <PortalRecordsPage kind="ledger" /> }; }} />
    <Route path="tasks" lazy={async () => { const { PortalOverviewPage } = await import("./overview"); return { Component: () => <PortalOverviewPage tasksOnly /> }; }} />
    <Route path="balance-pay" lazy={async () => ({ Component: (await import("@/pages/merchant-balance-checkout")).MerchantBalanceCheckout })} />
    <Route path="docs" lazy={async () => ({ Component: (await import("./wiki-page")).PortalWiki })} />
    {admin ? <>
      <Route path="merchants" lazy={async () => ({ Component: (await import("./pages")).PortalMerchantsPage })} />
      <Route path="invoices" lazy={async () => { const { PortalOperationPage } = await import("./pages"); return { Component: () => <PortalOperationPage section="invoices" /> }; }} />
      <Route path="system" lazy={async () => ({ Component: (await import("./pages")).PortalSystemPage })} />
      <Route path="refunds" lazy={async () => { const { PortalRecordsPage } = await import("./records"); return { Component: () => <PortalRecordsPage kind="refunds" /> }; }} />
      <Route path="settlements" lazy={async () => { const { PortalRecordsPage } = await import("./records"); return { Component: () => <PortalRecordsPage kind="settlements" /> }; }} />
      { ["management", "enrollment"].map(section => <Route key={section} path={section} lazy={async () => { const { PortalOperationPage } = await import("./pages"); return { Component: () => <PortalOperationPage section={section} /> }; }} />) }
      <Route path="merchant-workspace" element={<LegacyWorkspace />} />
      <Route path="merchants/:merchantId/overview" lazy={async () => { const { PortalOverviewPage } = await import("./overview"); return { Component: () => <PortalOverviewPage scoped /> }; }} />
      <Route path="merchants/:merchantId/tasks" lazy={async () => { const { PortalOverviewPage } = await import("./overview"); return { Component: () => <PortalOverviewPage scoped tasksOnly /> }; }} />
      { ["orders", "notifications", "ledger"].map(kind => <Route key={kind} path={`merchants/:merchantId/${kind}`} lazy={async () => { const { PortalRecordsPage } = await import("./records"); return { Component: () => <PortalRecordsPage kind={kind as "orders" | "notifications" | "ledger"} scoped /> }; }} />) }
      { ["adjustments", "fee", "refunds", "settlements", "payouts", "topups", "invoices", "keys", "profile", "members"].map(section => <Route key={section} path={`merchants/:merchantId/${section}`} lazy={async () => { const { PortalOperationPage } = await import("./pages"); return { Component: () => <PortalOperationPage section={section} /> }; }} />) }
    </> : ["collect", "topups", "refunds", "settlements", "invoices", "fee", "payouts", "keys", "profile"].map(section => <Route key={section} path={section} lazy={async () => { const { PortalOperationPage } = await import("./pages"); return { Component: () => <PortalOperationPage section={section} /> }; }} />)}
    <Route path="*" element={<div role="alert" className="rounded-xl border p-8">页面不存在，请使用侧栏进入所需功能。</div>} />
  </Route>);
}

function PortalFailure() {
  return <main className="mx-auto my-16 max-w-lg space-y-4 rounded-xl border p-8"><h1 className="text-xl font-semibold">页面暂时未能加载</h1><p>请刷新页面后重试；已保存的订单和账本记录仍然保留。</p><a className="underline" href={window.location.pathname + window.location.search}>重新加载</a><a className="ml-4 underline" href="/profile">返回个人中心</a></main>;
}
