import { lazy, Suspense } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { Layout } from "@/components/layout";
import { HomePage } from "@/pages/home";
import { RankPage } from "@/pages/rank";
const CommunityPage = lazy(() => import("@/pages/community").then(module => ({ default: module.CommunityPage })));
export function App() { return <BrowserRouter><Routes><Route element={<Layout />}><Route path="/" element={<HomePage />} /><Route path="/rank" element={<RankPage />} /><Route path="/community" element={<Suspense fallback={<div className="page-width py-24 text-muted-foreground" role="status">正在加载社区数据…</div>}><CommunityPage /></Suspense>} /><Route path="*" element={<Navigate to="/" replace />} /></Route></Routes></BrowserRouter>; }
