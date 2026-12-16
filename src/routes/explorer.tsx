import { createFileRoute } from '@tanstack/react-router';
import { NotYetAvailable } from '@/app/page';
import { sectionByPath } from '@/app/sections';

export const Route = createFileRoute('/explorer')({
  component: () => <NotYetAvailable section={sectionByPath('/explorer')} />,
});
