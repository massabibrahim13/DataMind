import { createRootRoute, Link } from '@tanstack/react-router';
import { PageHeader } from '@/app/page';
import { AppShell } from '@/app/shell';
import { WorkspaceProvider } from '@/features/storage/workspace';

function NotFound() {
  return (
    <>
      <PageHeader title="Page not found" context="This address does not match any section of DataMind." />
      <Link to="/" className="text-primary underline underline-offset-4">
        Go to Overview
      </Link>
    </>
  );
}

export const Route = createRootRoute({
  component: () => (
    <WorkspaceProvider>
      <AppShell />
    </WorkspaceProvider>
  ),
  notFoundComponent: NotFound,
});
