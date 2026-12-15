import {
  ChartColumnBig,
  Database,
  Eraser,
  FileText,
  LayoutDashboard,
  type LucideIcon,
  MessageSquareText,
  Search,
  Settings,
} from 'lucide-react';

export interface Section {
  readonly path: '/' | '/library' | '/cleaning' | '/explorer' | '/dashboards' | '/advisor' | '/reports' | '/settings';
  readonly label: string;
  readonly icon: LucideIcon;
  /** What the section is for. Shown on its page while it is not built yet. */
  readonly purpose: string;
}

/** The eight sections, in the order of UI_UX_SPEC §2. Settings is pinned to the bottom of the sidebar. */
export const SECTIONS: readonly Section[] = [
  {
    path: '/',
    label: 'Overview',
    icon: LayoutDashboard,
    purpose: 'Your projects, recent datasets and findings.',
  },
  {
    path: '/library',
    label: 'Data Library',
    icon: Database,
    purpose: 'Import CSV and Excel files, review each import before it is saved, and keep every dataset version.',
  },
  {
    path: '/cleaning',
    label: 'Cleaning Studio',
    icon: Eraser,
    purpose: 'Fix data quality issues with reversible, audited steps that never change the original file.',
  },
  {
    path: '/explorer',
    label: 'Data Explorer',
    icon: Search,
    purpose: 'Filter, group and chart a dataset, with every number traceable to the query that produced it.',
  },
  {
    path: '/dashboards',
    label: 'Dashboards',
    icon: ChartColumnBig,
    purpose: 'Arrange charts and key figures from your datasets into dashboards.',
  },
  {
    path: '/advisor',
    label: 'AI Advisor',
    icon: MessageSquareText,
    purpose:
      'Ask questions through a guided form and get answers that cite the computations behind them. ' +
      'An on-device model is optional and labelled Experimental.',
  },
  {
    path: '/reports',
    label: 'Reports',
    icon: FileText,
    purpose: 'Assemble findings, charts and their evidence into reports you can export.',
  },
  {
    path: '/settings',
    label: 'Settings',
    icon: Settings,
    purpose: 'Storage, display options, the on-device AI runtime, and the list of external hosts the app contacts.',
  },
];

export function sectionByPath(path: Section['path']): Section {
  const section = SECTIONS.find((s) => s.path === path);
  if (!section) throw new Error(`unknown section ${path}`);
  return section;
}
