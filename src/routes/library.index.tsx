import { createFileRoute } from '@tanstack/react-router';
import { LibraryListView } from '@/features/library/LibraryListView';

export const Route = createFileRoute('/library/')({
  component: LibraryListView,
});
