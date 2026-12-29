# DataMind Synthetic Sample Datasets (`docs/SAMPLES.md`)

All built-in sample datasets shipped in [`public/samples/`](../public/samples/README.md) are **100% synthetic data** created deterministically by [`scripts/samples/generate.ts`](../scripts/samples/generate.ts). They contain no real people, real companies, real addresses, or real financial records, and are always imported through DataMind's normal ingestion pipeline with `isSample: true` and the `"Sample data (synthetic)"` badge.

License: **CC0 1.0 Universal (Public Domain)**

To regenerate all sample files and print verified reference totals:

```powershell
node scripts/samples/generate.ts
```

---

## 1. Retail Sales (`public/samples/retail_sales_synthetic.csv`)

- **Format:** UTF-8 CSV (`,` delimiter, 1 header row)
- **Dimensions:** **40 rows** x **10 columns** (`~2.9 KB`)
- **Dataset name:** `retail sales synthetic`

### Schema

| Column | Expected Type | Expected Role | Default Agg | Notes |
|---|---|---|---|---|
| `order_id` | `text` | `identifier` | `none` | Synthetic keys `ORD-1001` .. `ORD-1040` |
| `order_date` | `date` | `time` | `none` | ISO dates `2025-01-03` .. `2025-03-22` (`%Y-%m-%d`) |
| `region` | `text` | `geography` | `count_distinct` | `North`, `South`, `East`, `West` |
| `category` | `text` | `dimension` | `count_distinct` | `Electronics`, `Furniture`, `Office Supplies` |
| `product_sku` | `text` | `identifier` | `none` | Synthetic SKU prefix by category |
| `units_sold` | `integer` | `measure.additive` | `sum` | Integer units per synthetic order |
| `unit_price_usd` | `decimal` | `measure.non_additive` | `avg` | Synthetic catalog unit price |
| `discount_rate` | `decimal` | `measure.ratio` | `avg` | `0.00`, `0.05`, `0.10`, or `0.15` |
| `net_revenue_usd` | `decimal` | `measure.additive` | `sum` | Exact `units_sold * unit_price_usd * (1 - discount_rate)` |
| `express_shipping` | `boolean` | `boolean` | `none` | `true` / `false` |

### Reference Values

- **Total rows:** `40`
- **Rejects / cast failures:** `0` / `0`
- **`SUM(units_sold)`:** `260`
- **`SUM(net_revenue_usd)`:** `57907.00`
- **By region:**
  - `North`: `10` rows, `SUM(net_revenue_usd) = 15440.00`
  - `South`: `10` rows, `SUM(net_revenue_usd) = 17518.00`
  - `East`: `10` rows, `SUM(net_revenue_usd) = 11196.00`
  - `West`: `10` rows, `SUM(net_revenue_usd) = 13753.00`
- **`COUNT(*) WHERE express_shipping = true`:** `14`

---

## 2. Customers (`public/samples/customers_synthetic.csv`)

- **Format:** UTF-8 CSV (`,` delimiter, 1 header row)
- **Dimensions:** **30 rows** x **8 columns** (`~2.0 KB`)
- **Dataset name:** `customers synthetic`

### Schema

| Column | Expected Type | Expected Role | Default Agg | Notes |
|---|---|---|---|---|
| `customer_id` | `text` | `identifier` | `none` | Synthetic keys `CUST-0001` .. `CUST-0030` |
| `account_name` | `text` | `text` / `dimension` | `none` / `count_distinct` | Fictional generated two-word names |
| `segment` | `text` | `dimension` | `count_distinct` | `Enterprise`, `Mid-Market`, `Small Business` |
| `country` | `text` | `geography` | `count_distinct` | `US`, `CA`, `UK`, `DE`, `JP` |
| `postal_code` | `text` | `identifier` | `none` | 24 of 30 codes begin with `'0'` (`02139`, `07030`, etc.) — leading zeros preserved |
| `signup_date` | `date` | `time` | `none` | ISO dates (`%Y-%m-%d`) |
| `lifetime_spend_usd` | `decimal` | `measure.additive` | `sum` | Two-decimal synthetic total spend |
| `active` | `boolean` | `boolean` | `none` | `true` / `false` |

### Reference Values

- **Total rows:** `30`
- **Rejects / cast failures:** `0` / `0`
- **`SUM(lifetime_spend_usd)`:** `144882.50`
- **`COUNT(*) WHERE active = true`:** `24`
- **Leading-zero preservation:** `COUNT(*) WHERE postal_code LIKE '0%' = 24` (`typeof(postal_code) = 'VARCHAR'`, never coerced to integer)
- **Segment breakdown:** `Enterprise = 10`, `Mid-Market = 10`, `Small Business = 10`

---

## 3. Financial Ledger & FX Rates (`public/samples/financials_synthetic.xlsx`)

- **Format:** OOXML XLSX workbook (2 sheets: `Transactions`, `FX_Rates`) sharing one `Source` in browser storage (M1 Condition 5)
- **Dimensions:** `Transactions`: **24 rows** x **7 columns**; `FX_Rates`: **6 rows** x **4 columns**

### Sheet 1: `Transactions` (`financials synthetic - Transactions`)

| Column | Expected Type | Expected Role | Default Agg | Notes |
|---|---|---|---|---|
| `txn_id` | `text` | `identifier` | `none` | `TXN-2001` .. `TXN-2024` |
| `posting_date` | `date` | `time` | `none` | Excel 1900 serial dates formatted `yyyy-mm-dd` |
| `cost_center` | `text` | `dimension` | `count_distinct` | `Engineering`, `Operations`, `Sales`, `Support` |
| `account_code` | `text` | `identifier` | `none` | `AC-4010`, `AC-5100`, `AC-6200`, `AC-7300` |
| `currency` | `text` | `dimension` | `count_distinct` | `USD`, `EUR`, `GBP` |
| `amount_local` | `decimal` | `measure.additive` | `sum` | Two-decimal transaction amount in native currency |
| `approved` | `boolean` | `boolean` | `none` | `true` / `false` |

### Sheet 2: `FX_Rates` (`financials synthetic - FX_Rates`)

| Column | Expected Type | Expected Role | Default Agg | Notes |
|---|---|---|---|---|
| `effective_date` | `date` | `time` | `none` | Excel serial dates (`2025-01-01`, `2025-02-01`) |
| `currency` | `text` | `dimension` | `count_distinct` | `USD`, `EUR`, `GBP` |
| `usd_per_unit` | `decimal` | `measure.ratio` | `avg` | Synthetic exchange rate (`1.0000` .. `1.2710`) |
| `source_note` | `text` | `text` | `none` | Description of synthetic rate |

### Reference Values

- **`Transactions` total rows:** `24` (`0` rejects / `0` cast failures)
- **`Transactions` `COUNT(*) WHERE approved = true`:** `20`
- **`Transactions` `SUM(amount_local)` by `currency`:**
  - `USD`: `19003.00` (8 rows)
  - `EUR`: `21803.00` (8 rows)
  - `GBP`: `24603.00` (8 rows)
- **`FX_Rates` total rows:** `6` (`0` rejects / `0` cast failures)
