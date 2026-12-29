import { Link, Outlet, useRouterState } from '@tanstack/react-router';
import { cn } from 'cn';
import { Menu, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { StorageFooter } from '@/features/storage/StorageFooter';
import { WorkspaceBanners } from '@/features/storage/WorkspaceBanners';
import { Button } from '@/ui/button';
import { EngineStatus } from './engine-status';
import { SECTIONS, type Section } from './sections';
import { ThemeMenu } from './theme-menu';

const SIDEBAR_STORAGE_KEY = 'dm-sidebar-collapsed';

function readStoredCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeStoredCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // Storage unavailable; keep the in-memory choice for this view.
  }
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => globalThis.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const media = globalThis.matchMedia?.(query);
    if (!media) return;
    setMatches(media.matches);
    const onChange = () => setMatches(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

function NavItem({
  section,
  collapsed,
  onNavigate,
}: {
  section: Section;
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const Icon = section.icon;
  return (
    <Link
      to={section.path}
      activeOptions={{ exact: section.path === '/' }}
      title={collapsed ? section.label : undefined}
      onClick={onNavigate}
      className={cn(
        'flex h-9 items-center rounded-lg text-sidebar-foreground hover:bg-sidebar-accent/60 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2 data-[status=active]:bg-sidebar-accent data-[status=active]:font-medium data-[status=active]:text-sidebar-accent-foreground',
        collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5',
      )}
    >
      <Icon aria-hidden className="size-4 shrink-0" />
      <span className={collapsed ? 'sr-only' : 'truncate'}>{section.label}</span>
    </Link>
  );
}

function contextLabel(pathname: string): string {
  if (pathname === '/') return 'Local workspace';
  const match = SECTIONS.find((s) => s.path !== '/' && pathname.startsWith(s.path));
  if (!match) return 'Local workspace';
  return pathname === match.path ? 'Local workspace' : `Local workspace · ${match.label}`;
}

function SidebarNav({
  collapsed,
  onToggleCollapse,
  onNavigate,
}: {
  collapsed: boolean;
  onToggleCollapse?: () => void;
  onNavigate?: () => void;
}) {
  const main = SECTIONS.filter((s) => s.path !== '/settings');
  const settings = SECTIONS.filter((s) => s.path === '/settings');
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;
  return (
    <nav aria-label="Sections" className="flex h-full flex-col justify-between p-2">
      <ul className="flex flex-col gap-0.5">
        {main.map((section) => (
          <li key={section.path}>
            <NavItem section={section} collapsed={collapsed} {...(onNavigate ? { onNavigate } : {})} />
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-1 border-t pt-2">
        <StorageFooter collapsed={collapsed} {...(onNavigate ? { onNavigate } : {})} />
        <ul className="flex flex-col gap-0.5">
          {settings.map((section) => (
            <li key={section.path}>
              <NavItem section={section} collapsed={collapsed} {...(onNavigate ? { onNavigate } : {})} />
            </li>
          ))}
        </ul>
        {onToggleCollapse && (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar ([)' : 'Collapse sidebar ([)'}
            data-testid="sidebar-toggle"
            className={cn(
              'flex h-9 items-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2',
              collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5',
            )}
          >
            <ToggleIcon aria-hidden className="size-4 shrink-0" />
            <span className={collapsed ? 'sr-only' : 'truncate'}>Collapse</span>
          </button>
        )}
      </div>
    </nav>
  );
}

/** App shell (UI_UX_SPEC §2, §9): responsive persistent sidebar, context bar with engine status, and page outlet. */
export function AppShell() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isMedium = useMediaQuery('(min-width: 768px)');
  const isWide = useMediaQuery('(min-width: 1024px)');

  const [wideCollapsed, setWideCollapsed] = useState(readStoredCollapsed);
  // Per UI_UX_SPEC §9, 768-1023 px starts collapsed by default.
  const [tabletExpanded, setTabletExpanded] = useState(false);
  const [drawerPath, setDrawerPath] = useState<string | null>(null);
  const mobileNavOpen = !isMedium && drawerPath === pathname;

  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (isWide) setTabletExpanded(false);
  }, [isWide]);

  const collapsed = isWide ? wideCollapsed : !tabletExpanded;

  const toggleSidebar = useCallback(() => {
    if (!isMedium) {
      setDrawerPath((prev) => (prev === pathname ? null : pathname));
      return;
    }
    if (isWide) {
      setWideCollapsed((prev) => {
        const next = !prev;
        writeStoredCollapsed(next);
        return next;
      });
    } else {
      setTabletExpanded((prev) => !prev);
    }
  }, [isMedium, isWide, pathname]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && mobileNavOpen) {
        setDrawerPath(null);
        menuButtonRef.current?.focus();
        return;
      }
      if (event.key !== '[' || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      toggleSidebar();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen, toggleSidebar]);

  useEffect(() => {
    if (mobileNavOpen) closeButtonRef.current?.focus();
  }, [mobileNavOpen]);

  return (
    <div
      data-sidebar-collapsed={isMedium ? String(collapsed) : 'drawer'}
      className={cn(
        'grid h-dvh grid-cols-1 grid-rows-[48px_minmax(0,1fr)]',
        collapsed ? 'md:grid-cols-[56px_minmax(0,1fr)]' : 'md:grid-cols-[232px_minmax(0,1fr)]',
      )}
    >
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-background focus:px-3 focus:py-2 focus:outline-2 focus:outline-ring"
      >
        Skip to content
      </a>

      <header className="flex min-w-0 items-center justify-between gap-2 border-b px-3 sm:gap-4 sm:px-6 md:col-start-2 md:row-start-1">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            ref={menuButtonRef}
            variant="ghost"
            size="icon"
            className="md:hidden"
            aria-label="Open navigation menu"
            aria-expanded={mobileNavOpen}
            aria-controls="mobile-nav-drawer"
            data-testid="mobile-nav-button"
            onClick={() => setDrawerPath(pathname)}
          >
            <Menu aria-hidden />
          </Button>
          <div className="flex items-center gap-1.5 font-semibold md:hidden">
            <img src="/favicon.svg" alt="" className="size-5 shrink-0" />
            <span className="hidden sm:inline">DataMind</span>
          </div>
          <span className="hidden truncate text-muted-foreground md:inline">{contextLabel(pathname)}</span>
        </div>

        <div className="flex min-w-0 items-center justify-end gap-1.5 sm:gap-2">
          <EngineStatus />
          <ThemeMenu />
        </div>
      </header>

      {isMedium && (
        <aside className="hidden border-r bg-sidebar md:col-start-1 md:row-start-1 md:row-span-2 md:flex md:flex-col">
          <div
            className={cn(
              'flex h-12 shrink-0 items-center border-b font-semibold',
              collapsed ? 'justify-center px-0' : 'gap-2 px-4',
            )}
          >
            <img src="/favicon.svg" alt="" className="size-5 shrink-0" />
            <span className={collapsed ? 'sr-only' : 'truncate'}>DataMind</span>
          </div>
          <div className="min-h-0 flex-1">
            <SidebarNav collapsed={collapsed} onToggleCollapse={toggleSidebar} />
          </div>
        </aside>
      )}

      {!isMedium && mobileNavOpen && (
        <div id="mobile-nav-drawer" className="fixed inset-0 z-50 flex md:hidden">
          <div
            aria-hidden
            className="fixed inset-0 bg-foreground/25"
            onClick={() => {
              setDrawerPath(null);
              menuButtonRef.current?.focus();
            }}
          />
          <aside className="relative z-10 flex h-full w-64 max-w-[82vw] flex-col border-r bg-sidebar">
            <div className="flex h-12 items-center justify-between border-b px-4 font-semibold">
              <div className="flex items-center gap-2">
                <img src="/favicon.svg" alt="" className="size-5 shrink-0" />
                <span>DataMind</span>
              </div>
              <Button
                ref={closeButtonRef}
                variant="ghost"
                size="icon-sm"
                aria-label="Close navigation menu"
                onClick={() => {
                  setDrawerPath(null);
                  menuButtonRef.current?.focus();
                }}
              >
                <X aria-hidden />
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              <SidebarNav collapsed={false} onNavigate={() => setDrawerPath(null)} />
            </div>
          </aside>
        </div>
      )}

      <main
        id="main"
        tabIndex={-1}
        className="overflow-auto p-4 focus:outline-none sm:p-6 md:col-start-2 md:row-start-2"
      >
        <WorkspaceBanners />
        <Outlet />
      </main>
    </div>
  );
}
