export type SampleDatasetId = 'retail-sales' | 'customers' | 'financials-xlsx';

export interface SampleDatasetEntry {
  readonly id: SampleDatasetId;
  readonly title: string;
  readonly description: string;
  readonly url: string;
  readonly fileName: string;
  readonly formatLabel: string;
  readonly summaryStats: string;
  readonly sampleLabel: string;
  readonly sheetsToImport?: readonly string[];
}

export const SAMPLE_DATASET_LABEL = 'Sample data (synthetic)' as const;

export const SAMPLE_DATASETS: readonly SampleDatasetEntry[] = [
  {
    id: 'retail-sales',
    title: 'Retail sales (synthetic)',
    description: '40 fictional retail order lines across 4 regions, 3 categories, prices, discounts, and revenue.',
    url: '/samples/retail_sales_synthetic.csv',
    fileName: 'retail_sales_synthetic.csv',
    formatLabel: 'CSV',
    summaryStats: '40 rows × 10 columns',
    sampleLabel: SAMPLE_DATASET_LABEL,
  },
  {
    id: 'customers',
    title: 'Customer directory (synthetic)',
    description: '30 fictional B2B accounts demonstrating leading-zero postal code preservation, segments, and spend.',
    url: '/samples/customers_synthetic.csv',
    fileName: 'customers_synthetic.csv',
    formatLabel: 'CSV',
    summaryStats: '30 rows × 8 columns',
    sampleLabel: SAMPLE_DATASET_LABEL,
  },
  {
    id: 'financials-xlsx',
    title: 'Financial ledger & FX rates (synthetic)',
    description:
      '2-sheet synthetic Excel workbook (Transactions and FX_Rates) imported into two datasets sharing one stored workbook.',
    url: '/samples/financials_synthetic.xlsx',
    fileName: 'financials_synthetic.xlsx',
    formatLabel: 'XLSX (2 sheets)',
    summaryStats: '24 + 6 rows · 2 sheets',
    sampleLabel: SAMPLE_DATASET_LABEL,
    sheetsToImport: ['Transactions', 'FX_Rates'],
  },
];
