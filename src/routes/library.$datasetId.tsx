import { createFileRoute } from '@tanstack/react-router';
import { type DatasetDetailTab, DatasetDetailView } from '@/features/library/DatasetDetailView';

const VALID_TABS = new Set<DatasetDetailTab>(['data', 'columns', 'quality', 'settings', 'versions', 'activity']);

export const Route = createFileRoute('/library/$datasetId')({
  validateSearch: (search: Record<string, unknown>): { tab?: DatasetDetailTab } => {
    const raw = typeof search.tab === 'string' ? search.tab : undefined;
    return raw && VALID_TABS.has(raw as DatasetDetailTab) ? { tab: raw as DatasetDetailTab } : {};
  },
  component: function LibraryDatasetRoute() {
    const { datasetId } = Route.useParams();
    const { tab } = Route.useSearch();
    return <DatasetDetailView datasetId={datasetId} {...(tab ? { initialTab: tab } : {})} />;
  },
});
