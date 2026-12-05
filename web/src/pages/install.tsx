import { useMemo, useState } from "react";
import { AlertTriangle, ArrowLeft, Check, ChevronDown, Download, ExternalLink, FolderOpen, Globe2, Github, MonitorCog } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { GITHUB_PLUGIN, RELEASE_URL } from "@/lib/api";

const EDGE_STORE_URL = "https://microsoftedge.microsoft.com/addons/detail/%E5%B0%8F%E7%94%B5%E8%A7%86%E7%A9%BA%E9%99%8D%E5%8A%A9%E6%89%8B/cijfppphclkccmodoeibogbfdmheojae";
const steps = [
  { number: "01", title: "获取插件包", icon: Download, body: <>从 <a href={RELEASE_URL} target="_blank" rel="noreferrer">GitHub Release 页面</a> 获取未打包的插件。</> },
  { number: "02", title: "选择浏览器版本", icon: FolderOpen, body: <>Chrome、Edge、360 和其他 Chromium 浏览器下载 <code>ChromeExtension.zip</code> 或 <code>EdgeExtension.zip</code>；Firefox 下载 <code>FirefoxExtension.zip</code>；macOS Safari 下载 <code>Safari-macOS-universal.zip</code>。</> },
  { number: "03", title: "解压缩文件", icon: FolderOpen, body: <>将下载的 ZIP 文件解压到一个固定目录。安装完成后不要删除这个目录，浏览器会从这里加载扩展。</> },
  { number: "04", title: "加载已解压的扩展", icon: MonitorCog, body: <>打开浏览器的插件管理页面，启用“开发者模式”，点击“加载已解压的扩展程序”，选择刚刚解压的插件文件夹。</> },
];
const downloads = [
  { id: "chrome", name: "ChromeExtension.zip", description: "Chrome、Edge、360 及 Chromium", file: "ChromeExtension.zip" },
  { id: "edge", name: "EdgeExtension.zip", description: "Edge 和 Chromium 浏览器", file: "EdgeExtension.zip" },
  { id: "firefox", name: "FirefoxExtension.zip", description: "Firefox 浏览器", file: "FirefoxExtension.zip" },
  { id: "safari", name: "Safari-macOS-universal.zip", description: "macOS Safari 应用", file: "Safari-macOS-universal.zip" },
];
function detectBrowser(): string {
  if (typeof navigator === "undefined") return "chrome";
  const ua = navigator.userAgent;
  if (/Safari/i.test(ua) && /Macintosh/i.test(ua) && !/Chrome|CriOS|Edg|Firefox/i.test(ua)) return "safari";
  if (/Firefox/i.test(ua)) return "firefox";
  if (/Edg/i.test(ua)) return "edge";
  return "chrome";
}
function detectBrowserRequirement(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  if (!/Chrome\//i.test(ua) && !/Chromium\//i.test(ua) && !/Edg\//i.test(ua)) return false;
  const match = ua.match(/(?:Chrome|Chromium|Edg)\/(\d+)/i);
  return match ? Number(match[1]) < 102 : false;
}
export function InstallPage() {
  const recommendedId = useMemo(detectBrowser, []);
  const needsBrowserWarning = useMemo(detectBrowserRequirement, []);
  const [showAll, setShowAll] = useState(false);
  const recommended = downloads.find(item => item.id === recommendedId) ?? downloads[0];
  const additional = downloads.filter(item => item.id !== recommended.id);
  const downloadLink = (file: string) => `${RELEASE_URL}/download/${file}`;
  return <section className="page-width page-content install-page">
    <div className="page-topline"><div><span className="section-kicker">GET STARTED</span><h1 className="page-title">安装指南</h1><p className="page-subtitle">几步完成侧载，把视频体验交还给自己。</p></div><Button asChild variant="ghost"><Link to="/"><ArrowLeft />返回首页</Link></Button></div>
    {needsBrowserWarning && <Card className="install-warning"><CardContent className="install-warning-content"><AlertTriangle /><div><strong>浏览器版本要求</strong><p>Chrome、Edge 及其他 Chromium 浏览器需要 102 或更新的内核版本。</p></div></CardContent></Card>}
    <Card className="store-install-card"><CardContent className="store-install-content"><div className="store-install-icon"><Globe2 /></div><div><span className="section-kicker">推荐方式</span><h2>从 Edge 应用商店安装</h2><p>如果你使用 Edge，推荐直接从应用商店安装，更新更方便。其他浏览器请继续按照下面的侧载流程操作。</p></div><Button asChild variant="outline"><a href={EDGE_STORE_URL} target="_blank" rel="noreferrer">打开 Edge 商店 <ExternalLink /></a></Button></CardContent></Card>
    <div className="install-layout"><Card><CardHeader><CardTitle>侧载安装流程</CardTitle><p className="text-sm text-muted-foreground">Edge 用户可以优先使用上方应用商店安装；Chrome、Firefox、360 等浏览器请按照下面流程侧载安装。</p></CardHeader><CardContent><div className="install-steps">{steps.map(({ number, title, icon: Icon, body }) => <div className="install-step" key={number}><span className="step-number">{number}</span><div className="step-icon"><Icon /></div><div><h2>{title}</h2><p>{body}</p></div></div>)}</div></CardContent></Card><Card className="install-side"><CardHeader><CardTitle>选择下载包</CardTitle><p className="text-sm text-muted-foreground">已根据当前浏览器推荐适合的版本。</p></CardHeader><CardContent><DownloadRow item={recommended} recommended downloadLink={downloadLink} />{additional.length > 0 && <div className="download-more"><button type="button" className="download-more-trigger" aria-expanded={showAll} onClick={() => setShowAll(value => !value)}>查看其他版本 <ChevronDown className={showAll ? "rotate-180" : ""} /></button>{showAll && <div className="download-more-list">{additional.map(item => <DownloadRow key={item.id} item={item} downloadLink={downloadLink} />)}</div>}</div>}<div className="install-check"><Check /><span>安装完成后，扩展会在浏览器的插件管理页面中显示。</span></div><Button asChild className="mt-5 w-full"><a href={RELEASE_URL} target="_blank" rel="noreferrer"><Github />打开 GitHub Releases</a></Button></CardContent></Card></div>
    <Card className="install-help"><CardContent className="install-help-content"><div><h2>遇到问题？</h2><p>请确认你选择的是解压后的文件夹，并且其中包含 <code>manifest.json</code>。如果仍然无法加载，欢迎在 GitHub 提交 Issue。</p></div><Button asChild variant="outline"><a href={`${GITHUB_PLUGIN}/issues`} target="_blank" rel="noreferrer">反馈问题</a></Button></CardContent></Card>
  </section>;
}
function DownloadRow({ item, recommended, downloadLink }: { item: typeof downloads[number]; recommended?: boolean; downloadLink: (file: string) => string }) {
  return <a className="download-row" href={downloadLink(item.file)} target="_blank" rel="noreferrer"><span><strong>{item.name}{recommended && <em className="recommended-label">推荐</em>}</strong><small>{item.description}</small></span><Download /></a>;
}
