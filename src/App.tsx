import { memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useCommunity } from "./community/CommunityProvider.tsx";
import { ArticleOutlinePopover, Header } from "./components/Header.tsx";
import { Footer } from "./components/Footer.tsx";
import { RouteErrorBoundary } from "./components/AppErrorBoundary.tsx";
import { DialogFrame, DialogSkeleton } from "./components/DialogFrame.tsx";
import { AccountDialog, preloadAccount, preloadDialogs, RouteContent, SearchDialog, SettingsDialog } from "./appRoutes.tsx";
import { cancelArticleHeadingScroll, scrollToArticleHeading } from "./articleOutlineScroll.ts";
import { parseRoutePath, parseRouteQuery } from "./routeState.ts";
import { isSiteRouteEnabled } from "./sectionAvailability.ts";
import { siteConfig } from "./siteConfig.ts";
import { useAppRouting, isRetiredAdminRoute } from "./useAppRouting.ts";
import { useContentStats } from "./useContentStats.ts";
import { useRoutePreloading } from "./useRoutePreloading.ts";
import { useThemePreferences } from "./useThemePreferences.ts";
import type { ArticleOutlineItem } from "./types.ts";

const MemoRouteContent = memo(RouteContent);

export function App() {
  const { viewer, openAccount, closeAccount, accountOpen, accountNotice, dismissAccountNotice } = useCommunity();
  const [route, setRoute] = useState(parseRoutePath);
  const [routeQuery, setRouteQuery] = useState(parseRouteQuery);
  const [menuOpen, setMenuOpen] = useState(false);
  const { routeRef } = useAppRouting({ route, routeQuery, setRoute, setRouteQuery, setMenuOpen });
  const appShellRef = useRef<HTMLDivElement | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [articleOutlineOpen, setArticleOutlineOpen] = useState(false);
  const [activeOutlineId, setActiveOutlineId] = useState("");
  const [activePostOutline, setActivePostOutline] = useState<ArticleOutlineItem[]>([]);
  const { contentStats, requestContentStats, updateCommentStats, recordContentView } = useContentStats();
  const { theme, glassEnabled, handleGlassChange, toggleTheme } = useThemePreferences(appShellRef);
  const glassBackground = useRoutePreloading(route, routeRef);

  useEffect(() => () => { cancelArticleHeadingScroll(); }, []);

  const isSetupRoute = siteConfig.showCommunity && route === "/admin/setup";
  const isRetiredAdmin = isRetiredAdminRoute(route);
  const routeEnabled = isSiteRouteEnabled(route, siteConfig);
  const isDetailRoute = route.startsWith("/post/") || route.startsWith("/poem/") || route.startsWith("/music/");
  const hasArticleOutline = activePostOutline.filter((item) => !item.prologue).length > 1;

  useEffect(() => {
    setArticleOutlineOpen(false);
    setActiveOutlineId("");
    cancelArticleHeadingScroll();
  }, [route]);

  useEffect(() => {
    setActiveOutlineId((current) => current && activePostOutline.some((item) => item.id === current) ? current : activePostOutline[0]?.id || "");
  }, [activePostOutline]);

  useEffect(() => {
    if (!hasArticleOutline) return undefined;
    let frame = 0;
    const update = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const readingLine = window.scrollY + Math.min(180, window.innerHeight * .28);
        let current = activePostOutline[0]?.id || "";
        for (const item of activePostOutline) {
          const node = document.getElementById(item.id);
          if (node && node.getBoundingClientRect().top + window.scrollY <= readingLine) current = item.id;
        }
        setActiveOutlineId(current);
      });
    };
    update();
    const delayedUpdate = window.setTimeout(update, 500);
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.clearTimeout(delayedUpdate);
      window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [route, hasArticleOutline, activePostOutline]);

  const requestAccount = useCallback((mode = "login") => {
    openAccount(mode);
  }, [openAccount]);

  return (
    <div
      ref={appShellRef}
      className="app-shell"
      style={
        {
          "--glass-background-image": `url("${glassBackground.image}")${glassBackground.lqip ? `,url("${glassBackground.lqip}")` : ""}`,
          "--glass-background-filter": glassBackground.needsSoftening ? "blur(14px) saturate(.86)" : "none",
          "--glass-background-transform": glassBackground.needsSoftening ? "scale(1.04)" : "none",
        } as CSSProperties
      }
    >
      <span className="global-glass-backdrop" aria-hidden="true" />
      <span className="global-glass-veil" aria-hidden="true" />
      {!isSetupRoute && (
        <Header
          route={route}
          theme={theme}
          menuOpen={menuOpen}
          onMenu={() => {
            setArticleOutlineOpen(false);
            setMenuOpen((value) => !value);
          }}
          onTheme={toggleTheme}
          onSearch={() => {
            preloadDialogs();
            setSearchOpen(true);
          }}
          onSearchIntent={preloadDialogs}
          onSettings={() => {
            preloadDialogs();
            setSettingsOpen(true);
          }}
          onSettingsIntent={preloadDialogs}
          viewer={viewer}
          onAccount={() => requestAccount(viewer ? "profile" : "login")}
          onAccountIntent={preloadAccount}
          hasArticleOutline={hasArticleOutline}
          articleOutlineOpen={articleOutlineOpen}
          onArticleOutline={() => {
            setMenuOpen(false);
            setArticleOutlineOpen((value) => !value);
          }}
          onCloseArticleOutline={() => setArticleOutlineOpen(false)}
        />
      )}
      {!isSetupRoute && hasArticleOutline && (
        <ArticleOutlinePopover
          items={activePostOutline}
          open={articleOutlineOpen}
          activeId={activeOutlineId || activePostOutline[0]?.id}
          onClose={() => setArticleOutlineOpen(false)}
          onSelect={(item) => {
            scrollToArticleHeading(item.id);
            setActiveOutlineId(item.id);
            setArticleOutlineOpen(false);
          }}
        />
      )}
      <div className={isDetailRoute ? "route-view route-view--detail" : "route-view"} key={route}>
        <RouteErrorBoundary>
          <MemoRouteContent
            route={route}
            routeQuery={routeQuery}
            stats={contentStats}
            onView={recordContentView}
            onOutline={setActivePostOutline}
            onRequestStats={requestContentStats}
            onCommentStats={updateCommentStats}
            isRetiredAdminRoute={isRetiredAdmin}
            routeEnabled={routeEnabled}
          />
        </RouteErrorBoundary>
      </div>
      {!isSetupRoute && (
        <>
          <Footer />
          <DialogFrame kind="search" open={searchOpen} onClose={() => setSearchOpen(false)} label="搜索博客内容">
            {(requestClose, markLoadingShown) => (
              <Suspense fallback={<DialogSkeleton kind="search" onShown={markLoadingShown} />}>
                <RouteErrorBoundary>
                  <SearchDialog onClose={requestClose} />
                </RouteErrorBoundary>
              </Suspense>
            )}
          </DialogFrame>
          <DialogFrame kind="settings" open={settingsOpen} onClose={() => setSettingsOpen(false)} label="显示设置">
            {(requestClose, markLoadingShown) => (
              <Suspense fallback={<DialogSkeleton kind="settings" onShown={markLoadingShown} />}>
                <SettingsDialog glassEnabled={glassEnabled} onGlassChange={handleGlassChange} onClose={requestClose} />
              </Suspense>
            )}
          </DialogFrame>
          {siteConfig.showCommunity && (
            <DialogFrame
              kind="account"
              open={accountOpen}
              onClose={closeAccount}
              label={viewer ? "个人中心" : "账户登录"}
            >
              {(requestClose, markLoadingShown) => (
                <Suspense fallback={<DialogSkeleton kind="account" onShown={markLoadingShown} />}>
                  <AccountDialog onClose={requestClose} />
                </Suspense>
              )}
            </DialogFrame>
          )}
          {siteConfig.showCommunity && accountNotice && (
            <aside className="community-account-notice" role="alert">
              <div>
                <strong>账户通知</strong>
                <p>{accountNotice}</p>
              </div>
              <button type="button" onClick={() => dismissAccountNotice()}>
                知道了
              </button>
            </aside>
          )}
        </>
      )}
    </div>
  );
}

export { preloadRoute } from "./appRoutes.tsx";
