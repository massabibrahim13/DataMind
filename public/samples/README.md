# Synthetic Sample Datasets

All datasets in this folder are **100% synthetic data** generated specifically for DataMind (`Sample data (synthetic)`).
No real customer, employee, order, or financial data is included.

License: **CC0 1.0 Universal (Public Domain)**

## Files

- `retail_sales_synthetic.csv`: 40 synthetic retail order lines across 4 regions and 3 product categories.
- `customers_synthetic.csv`: 30 synthetic B2B customer accounts, including leading-zero postal codes (preserved as text identifiers).
- `financials_synthetic.xlsx`: 2-sheet Excel workbook (`Transactions` with 24 rows, `FX_Rates` with 6 rows) used to demonstrate multi-sheet single-source workbook tracking.

## Regenerating

```powershell
node scripts/samples/generate.ts
```

Exact schema and reference values are documented in [`docs/SAMPLES.md`](../../docs/SAMPLES.md).
