import { createFileRoute } from '@tanstack/react-router';
import { OverviewView } from '@/features/overview/OverviewView';

export const Route = createFileRoute('/')({ component: OverviewView });
