import { createFileRoute } from '@tanstack/react-router';
import { DatasetDetailView } from '@/features/library/DatasetDetailView';

export const Route = createFileRoute('/library/$datasetId')({
  component: function LibraryDatasetRoute() {
    const { datasetId } = Route.useParams();
    return <DatasetDetailView datasetId={datasetId} />;
  },
});
