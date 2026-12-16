import type { ReactNode } from 'react';
import type { Section } from './sections';

export function PageHeader({ title, context }: { title: string; context: string }) {
  return (
    <header className="mb-6 border-b pb-4">
      <h1 className="font-semibold text-2xl">{title}</h1>
      <p className="mt-1 text-muted-foreground">{context}</p>
    </header>
  );
}

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="max-w-2xl rounded-xl border">
      <h2 className="border-b px-4 py-2.5 font-medium">{title}</h2>
      <div className="p-4">{children}</div>
    </section>
  );
}

/** Honest state for a section that is not built yet: what it is for, and no controls (no fake product). */
export function NotYetAvailable({ section }: { section: Section }) {
  return (
    <>
      <PageHeader title={section.label} context={section.purpose} />
      <div className="max-w-2xl rounded-xl border border-dashed p-4" data-testid="not-yet-available">
        <p className="font-medium">Available in a later version.</p>
        <p className="mt-1 text-muted-foreground">
          DataMind is in early development. This section has no working features yet, so it shows nothing else.
        </p>
      </div>
    </>
  );
}
