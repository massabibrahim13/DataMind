import { createFileRoute } from '@tanstack/react-router';
import { ImportWizard } from '@/features/import/ImportWizard';

export interface LibraryImportSearch {
  readonly sourceId?: string;
}

export const Route = createFileRoute('/library/import')({
  validateSearch: (search: Record<string, unknown>): LibraryImportSearch =>
    typeof search.sourceId === 'string' && search.sourceId.length > 0 ? { sourceId: search.sourceId } : {},
  component: function LibraryImportRoute() {
    const { sourceId } = Route.useSearch();
    return <ImportWizard {...(sourceId ? { initialSourceId: sourceId } : {})} />;
  },
});
