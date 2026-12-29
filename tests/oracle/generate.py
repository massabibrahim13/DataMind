"""Reference oracle generator for DataMind M2 Dataset Quality Profiling.

Reads committed CSV fixtures and generates tests/oracle/expected/m2_profiles.json
using pandas/numpy/scipy with documented method alignment (TESTING_STRATEGY §3):
- Exact counts: totalRows, nonNullCount, nullCount, distinctCount, emptyRowCount,
  exactDuplicateRowCount (excluding internal provenance columns).
- Numeric aggregates:
  - mean: float arithmetic mean over non-null values
  - stdDev: sample standard deviation (ddof=1), null if nonNullCount < 2
  - quantiles (p05, p25, median, p75, p95): linear interpolation (matches DuckDB QUANTILE_CONT)
  - iqr: p75 - p25
  - mad: median(|x - median|) using linear interpolation (matches DuckDB QUANTILE_CONT(0.5))
  - Tukey IQR outlier count: x < p25 - 1.5*iqr or x > p75 + 1.5*iqr (when iqr > 0)
  - Robust MAD z-score outlier count: |0.6745 * (x - median) / mad| > 3.5 (when mad > 0)
- Text aggregates: minLength, maxLength, avgLength (Unicode codepoints), leadingTrailingWhitespaceCount.
- Temporal aggregates: minDate, maxDate, spanDays, futureDateCount (> asOfDate),
  implausiblePastDateCount (< 1900-01-01).

Run from repo root:
  $env:UV_CACHE_DIR = 'd:/Projects/DataMind/.cache/uv'
  uv run --project tests/oracle python tests/oracle/generate.py
"""

from __future__ import annotations

import csv
import json
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = ROOT / "tests" / "fixtures" / "data"
SAMPLES_DIR = ROOT / "public" / "samples"
OUT_PATH = ROOT / "tests" / "oracle" / "expected" / "m2_profiles.json"

DEFAULT_NULL_TOKENS = {"", "NA", "N/A", "null", "NULL", "None", "-"}
FIXED_AS_OF_DATE = "2026-12-29"
IMPLAUSIBLE_MIN_DATE = date(1900, 1, 1)
MAD_CONSISTENCY = 0.6745
MAD_Z_THRESHOLD = 3.5


def parse_null(raw: str | None, apply_null_tokens: bool = True) -> str | None:
    if raw is None:
        return None
    if apply_null_tokens and raw.strip() in DEFAULT_NULL_TOKENS:
        return None
    return raw


def try_parse_decimal(raw: str) -> Decimal | None:
    s = raw.strip().replace(",", "")
    if not s:
        return None
    try:
        return Decimal(s)
    except InvalidOperation:
        return None


def try_parse_int(raw: str) -> int | None:
    s = raw.strip().replace(",", "")
    if not s:
        return None
    try:
        return int(s)
    except ValueError:
        return None


def try_parse_iso_date(raw: str) -> date | None:
    s = raw.strip()
    if len(s) != 10:
        return None
    try:
        return date.fromisoformat(s)
    except ValueError:
        return None


def try_parse_bool(raw: str) -> bool | None:
    s = raw.strip().lower()
    if s in {"true", "yes", "y", "1", "t"}:
        return True
    if s in {"false", "no", "n", "0", "f"}:
        return False
    return None


def profile_fixture(
    fixture_id: str,
    csv_path: Path,
    schema: list[dict[str, str]],
    as_of_date: str = FIXED_AS_OF_DATE,
) -> dict[str, Any]:
    with csv_path.open("r", encoding="utf-8", newline="") as f:
        reader = csv.reader(f)
        headers = next(reader)
        raw_rows = list(reader)

    assert len(headers) == len(schema), f"Header mismatch for {fixture_id}: {headers}"
    as_of = date.fromisoformat(as_of_date)

    total_rows = len(raw_rows)
    typed_rows: list[tuple[Any, ...]] = []
    col_typed_values: dict[str, list[Any]] = {c["name"]: [] for c in schema}
    cast_failures: dict[str, int] = {c["name"]: 0 for c in schema}

    for row in raw_rows:
        parsed_tuple: list[Any] = []
        for idx, col_spec in enumerate(schema):
            raw_cell = row[idx] if idx < len(row) else None
            val = parse_null(raw_cell, apply_null_tokens=True)
            ctype = col_spec["type"]
            cname = col_spec["name"]

            if val is None:
                parsed: Any = None
            elif ctype == "integer":
                parsed = try_parse_int(val)
                if parsed is None:
                    cast_failures[cname] += 1
            elif ctype == "decimal":
                parsed = try_parse_decimal(val)
                if parsed is None:
                    cast_failures[cname] += 1
            elif ctype == "date":
                parsed = try_parse_iso_date(val)
                if parsed is None:
                    cast_failures[cname] += 1
            elif ctype == "boolean":
                parsed = try_parse_bool(val)
                if parsed is None:
                    cast_failures[cname] += 1
            else:
                parsed = val

            col_typed_values[cname].append(parsed)
            parsed_tuple.append(parsed)
        typed_rows.append(tuple(parsed_tuple))

    # Empty rows (all user columns are NULL)
    empty_row_count = sum(1 for r in typed_rows if all(v is None for v in r))

    # Exact duplicate rows across all user columns (NULLs considered equal, matching SQL GROUP BY)
    row_counts: dict[tuple[Any, ...], int] = {}
    for r in typed_rows:
        row_counts[r] = row_counts.get(r, 0) + 1
    dup_groups = [cnt for cnt in row_counts.values() if cnt > 1]
    exact_dup_group_count = len(dup_groups)
    exact_dup_involved_rows = sum(dup_groups)
    exact_dup_extra_rows = sum(cnt - 1 for cnt in dup_groups)

    columns_out: dict[str, Any] = {}
    total_null_cells = 0

    for col_spec in schema:
        cname = col_spec["name"]
        ctype = col_spec["type"]
        role = col_spec["role"]
        vals = col_typed_values[cname]
        non_null = [v for v in vals if v is not None]
        null_count = total_rows - len(non_null)
        total_null_cells += null_count
        distinct_count = len(set(non_null))

        col_entry: dict[str, Any] = {
            "type": ctype,
            "role": role,
            "totalRows": total_rows,
            "nonNullCount": len(non_null),
            "nullCount": null_count,
            "nullPct": (null_count / total_rows * 100.0) if total_rows > 0 else 0.0,
            "distinctCount": distinct_count,
            "castFailureCount": cast_failures[cname],
            "numeric": None,
            "text": None,
            "temporal": None,
        }

        if ctype in {"integer", "decimal"}:
            if non_null:
                floats = np.array([float(v) for v in non_null], dtype=np.float64)
                series = pd.Series(floats)
                q05, q25, q50, q75, q95 = np.quantile(
                    floats, [0.05, 0.25, 0.50, 0.75, 0.95], method="linear"
                )
                iqr = float(q75 - q25)
                abs_dev = np.abs(floats - q50)
                mad = float(np.quantile(abs_dev, 0.50, method="linear"))
                std_val = float(series.std(ddof=1)) if len(floats) >= 2 else None
                mean_val = float(series.mean())

                iqr_lower = float(q25 - 1.5 * iqr) if iqr > 0 else None
                iqr_upper = float(q75 + 1.5 * iqr) if iqr > 0 else None
                iqr_outliers = (
                    int(np.sum((floats < iqr_lower) | (floats > iqr_upper)))
                    if iqr_lower is not None and iqr_upper is not None
                    else 0
                )
                mad_outliers = (
                    int(np.sum(np.abs(MAD_CONSISTENCY * (floats - q50) / mad) > MAD_Z_THRESHOLD))
                    if mad > 0
                    else 0
                )

                exact_min = min(non_null)
                exact_max = max(non_null)
                exact_sum = sum(non_null)
                col_entry["numeric"] = {
                    "min": str(exact_min),
                    "max": str(exact_max),
                    "sum": str(exact_sum),
                    "mean": mean_val,
                    "stdDev": std_val,
                    "p05": float(q05),
                    "p25": float(q25),
                    "median": float(q50),
                    "p75": float(q75),
                    "p95": float(q95),
                    "iqr": iqr,
                    "mad": mad,
                    "iqrOutlierCount": iqr_outliers,
                    "madOutlierCount": mad_outliers,
                }
            else:
                col_entry["numeric"] = {
                    "min": None,
                    "max": None,
                    "sum": None,
                    "mean": None,
                    "stdDev": None,
                    "p05": None,
                    "p25": None,
                    "median": None,
                    "p75": None,
                    "p95": None,
                    "iqr": None,
                    "mad": None,
                    "iqrOutlierCount": 0,
                    "madOutlierCount": 0,
                }
        elif ctype == "text":
            if non_null:
                lengths = [len(s) for s in non_null]
                ws_count = sum(1 for s in non_null if s != s.strip())
                col_entry["text"] = {
                    "minLength": min(lengths),
                    "maxLength": max(lengths),
                    "avgLength": sum(lengths) / len(lengths),
                    "leadingTrailingWhitespaceCount": ws_count,
                }
            else:
                col_entry["text"] = {
                    "minLength": None,
                    "maxLength": None,
                    "avgLength": None,
                    "leadingTrailingWhitespaceCount": 0,
                }
        elif ctype == "date":
            if non_null:
                min_d = min(non_null)
                max_d = max(non_null)
                col_entry["temporal"] = {
                    "minDate": min_d.isoformat(),
                    "maxDate": max_d.isoformat(),
                    "spanDays": (max_d - min_d).days,
                    "futureDateCount": sum(1 for d in non_null if d > as_of),
                    "implausiblePastDateCount": sum(1 for d in non_null if d < IMPLAUSIBLE_MIN_DATE),
                }
            else:
                col_entry["temporal"] = {
                    "minDate": None,
                    "maxDate": None,
                    "spanDays": None,
                    "futureDateCount": 0,
                    "implausiblePastDateCount": 0,
                }

        columns_out[cname] = col_entry

    total_cells = total_rows * len(schema)
    completeness_pct = ((total_cells - total_null_cells) / total_cells * 100.0) if total_cells > 0 else 100.0

    return {
        "fixture": fixture_id,
        "asOfDate": as_of_date,
        "summary": {
            "totalRows": total_rows,
            "totalColumns": len(schema),
            "totalCells": total_cells,
            "totalNullCells": total_null_cells,
            "completenessPct": completeness_pct,
            "emptyRowCount": empty_row_count,
            "exactDuplicateRowCount": exact_dup_extra_rows,
            "exactDuplicateGroupCount": exact_dup_group_count,
            "exactDuplicateInvolvedRows": exact_dup_involved_rows,
        },
        "columns": columns_out,
    }


def main() -> None:
    targets = [
        (
            "quality/quality_clean_baseline.csv",
            DATA_DIR / "quality" / "quality_clean_baseline.csv",
            [
                {"name": "record_id", "type": "text", "role": "identifier"},
                {"name": "event_date", "type": "date", "role": "time"},
                {"name": "region", "type": "text", "role": "geography"},
                {"name": "product_line", "type": "text", "role": "dimension"},
                {"name": "quantity", "type": "integer", "role": "measure.additive"},
                {"name": "unit_price", "type": "decimal", "role": "measure.non_additive"},
                {"name": "is_verified", "type": "boolean", "role": "boolean"},
            ],
        ),
        (
            "quality/quality_issues.csv",
            DATA_DIR / "quality" / "quality_issues.csv",
            [
                {"name": "id", "type": "integer", "role": "identifier"},
                {"name": "category", "type": "text", "role": "dimension"},
                {"name": "score", "type": "decimal", "role": "measure.non_additive"},
                {"name": "const_col", "type": "text", "role": "dimension"},
                {"name": "empty_col", "type": "text", "role": "dimension"},
            ],
        ),
        (
            "quality/quality_comprehensive.csv",
            DATA_DIR / "quality" / "quality_comprehensive.csv",
            [
                {"name": "order_id", "type": "text", "role": "identifier"},
                {"name": "tracking_token", "type": "text", "role": "text"},
                {"name": "region", "type": "text", "role": "geography"},
                {"name": "amount", "type": "decimal", "role": "measure.additive"},
                {"name": "numeric_text_mix", "type": "text", "role": "dimension"},
                {"name": "order_date", "type": "date", "role": "time"},
                {"name": "mixed_date_text", "type": "text", "role": "text"},
                {"name": "const_status", "type": "text", "role": "dimension"},
                {"name": "empty_notes", "type": "text", "role": "dimension"},
            ],
        ),
        (
            "clean/retail_sales_clean.csv",
            DATA_DIR / "clean" / "retail_sales_clean.csv",
            [
                {"name": "order_id", "type": "text", "role": "identifier"},
                {"name": "order_date", "type": "date", "role": "time"},
                {"name": "region", "type": "text", "role": "geography"},
                {"name": "product", "type": "text", "role": "dimension"},
                {"name": "qty", "type": "integer", "role": "measure.additive"},
                {"name": "unit_price", "type": "decimal", "role": "measure.non_additive"},
                {"name": "revenue", "type": "decimal", "role": "measure.additive"},
                {"name": "returned", "type": "boolean", "role": "boolean"},
            ],
        ),
        (
            "samples/retail_sales_synthetic.csv",
            SAMPLES_DIR / "retail_sales_synthetic.csv",
            [
                {"name": "order_id", "type": "text", "role": "identifier"},
                {"name": "order_date", "type": "date", "role": "time"},
                {"name": "region", "type": "text", "role": "geography"},
                {"name": "category", "type": "text", "role": "dimension"},
                {"name": "product_sku", "type": "text", "role": "identifier"},
                {"name": "units_sold", "type": "integer", "role": "measure.additive"},
                {"name": "unit_price_usd", "type": "decimal", "role": "measure.non_additive"},
                {"name": "discount_rate", "type": "decimal", "role": "measure.ratio"},
                {"name": "net_revenue_usd", "type": "decimal", "role": "measure.additive"},
                {"name": "express_shipping", "type": "boolean", "role": "boolean"},
            ],
        ),
    ]

    payload = {
        "oracleVersion": 1,
        "asOfDate": FIXED_AS_OF_DATE,
        "methodAlignment": {
            "quantiles": "linear (numpy.quantile method='linear' == DuckDB QUANTILE_CONT)",
            "stdDev": "sample standard deviation (ddof=1 == DuckDB STDDEV_SAMP)",
            "iqr": "p75 - p25, Tukey fences [p25 - 1.5*IQR, p75 + 1.5*IQR] when IQR > 0",
            "mad": "median(|x - median|) with linear quantile; robust z = 0.6745 * (x - median) / mad, flag |z| > 3.5 when mad > 0",
            "exactDuplicates": "all user columns excluding _dm_row_id and _dm_src_ref; NULL == NULL",
        },
        "fixtures": {
            fid: profile_fixture(fid, path, schema, FIXED_AS_OF_DATE)
            for fid, path, schema in targets
        },
    }

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"Wrote oracle reference profiles for {len(targets)} fixtures to {OUT_PATH}")


if __name__ == "__main__":
    main()
