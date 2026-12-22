import { lazy, Suspense, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { Layout } from "@/components/layout";
import { HomePage } from "@/pages/home";
const RankPage = lazy(() => import("@/pages/rank").then(module => ({ default: module.RankPage })));
const CommunityPage = lazy(() => import("@/pages/community").then(module => ({ default: module.CommunityPage })));
const InstallPage = lazy(() => import("@/pages/install").then(module => ({ default: module.InstallPage })));
const Lazy = ({ children }: { children: ReactNode }) => <Suspense fallback={<div className="page-width py-24 text-muted-foreground" role="status">正在加载页面…</div>}>{children}</Suspense>;
const MirrorsPage = lazy(() => import("@/pages/mirrors"));

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<HomePage />} />
          <Route path="/rank" element={<Lazy><RankPage /></Lazy>} />
          <Route path="/community" element={<Lazy><CommunityPage /></Lazy>} />
          <Route path="/install" element={<Lazy><InstallPage /></Lazy>} />
          <Route path="/mirrors" element={<Lazy><MirrorsPage /></Lazy>} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
