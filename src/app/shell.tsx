import { Link, Outlet, useRouterState } from '@tanstack/react-router';
import { EngineStatus } from './engine-status';
import { SECTIONS, type Section } from './sections';
import { ThemeMenu } from './theme-menu';

function NavItem({ section }: { section: Section }) {
  const Icon = section.icon;
  return (
    <Link
      to={section.path}
      activeOptions={{ exact: section.path === '/' }}
      className="flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sidebar-foreground hover:bg-sidebar-accent/60 focus-visible:outline-2 focus-visible:outline-ring data-[status=active]:bg-sidebar-accent data-[status=active]:font-medium data-[status=active]:text-sidebar-accent-foreground"
    >
      <Icon aria-hidden className="size-4 shrink-0" />
      {section.label}
    </Link>
  );
}

function currentTitle(pathname: string): string {
  const match = SECTIONS.find((s) => (s.path === '/' ? pathname === '/' : pathname.startsWith(s.path)));
  return match?.label ?? 'Page not found';
}

/** App shell (UI_UX_SPEC §2): persistent sidebar, context bar with the engine status, and the page outlet. */
export function AppShell() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const main = SECTIONS.filter((s) => s.path !== '/settings');
  const settings = SECTIONS.filter((s) => s.path === '/settings');
  return (
    <div className="grid h-dvh grid-cols-[232px_minmax(0,1fr)] grid-rows-[48px_minmax(0,1fr)]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-background focus:px-3 focus:py-2 focus:outline-2 focus:outline-ring"
      >
        Skip to content
      </a>
      <div className="flex items-center gap-2 border-r border-b bg-sidebar px-4 font-semibold">
        <img src="/favicon.svg" alt="" className="size-5" />
        DataMind
      </div>
      <header className="flex items-center justify-between gap-4 border-b px-6">
        <span className="truncate text-muted-foreground">{currentTitle(pathname)}</span>
        <div className="flex min-w-0 items-center gap-2">
          <EngineStatus />
          <ThemeMenu />
        </div>
      </header>
      <nav aria-label="Sections" className="flex flex-col justify-between border-r bg-sidebar p-2">
        <ul className="flex flex-col gap-0.5">
          {main.map((section) => (
            <li key={section.path}>
              <NavItem section={section} />
            </li>
          ))}
        </ul>
        <ul className="flex flex-col gap-0.5 border-t pt-2">
          {settings.map((section) => (
            <li key={section.path}>
              <NavItem section={section} />
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" tabIndex={-1} className="overflow-auto p-6 focus:outline-none">
        <Outlet />
      </main>
    </div>
  );
}
