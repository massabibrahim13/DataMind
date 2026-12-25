# DataMind M1 Ingestion Test Fixtures (`tests/fixtures/data/`)

Synthetic fixtures in `clean/`, `encodings/`, `dialects/`, `malformed/`, `types/`, `dates/`, `hostile/`, `quality/`, `injection/`, and generated OOXML files under `excel/` are created deterministically by:

```powershell
node scripts/fixtures/generate.ts
```

Large-tier and over-limit stress fixtures (1M text-heavy rows, >5M rows, 10 MB long cell) are generated on demand into the gitignored `tests/fixtures/generated/` folder on drive `D:`:

```powershell
node scripts/fixtures/generate.ts --large
```

Every fixture carries a paired `*.expect.json` file specifying expected container format, tier, required user decisions, warnings, row/column counts, reject/failure counts, error codes, and DuckDB verification checks.

## Permissively Licensed Excel-Authored Corpus (`tests/fixtures/data/excel/`)

Because this development environment has neither Microsoft Excel nor LibreOffice, real Excel-authored BIFF8 `.xls`, VBA macro-enabled `.xlsm`, and encrypted OOXML `.xlsx` files were fetched from the **Apache POI** test suite under the **Apache License 2.0**.

Source repository: <https://github.com/apache/poi/tree/trunk/test-data/spreadsheet>  
License: Apache License 2.0 (<https://www.apache.org/licenses/LICENSE-2.0>)

| File | Original POI Path | Size | SHA-256 | What it verifies |
|---|---|---|---|---|
| `poi_SampleSS.xls` | `test-data/spreadsheet/SampleSS.xls` | 17,408 B | `53C9BD7337AA79FEDF29CEF8D81EC47FFF39F80E25DA9D74BC354CFDF1C43B73` | Real Excel BIFF8 `.xls` container sniff (`Workbook` entry), multi-region table detection (`Sheet Number 2`), and cached formula evaluation (`cb=sum` = `13`). |
| `poi_1904DateWindowing.xls` | `test-data/spreadsheet/1904DateWindowing.xls` | 6,144 B | `B83C02AB96F07C1AE86A1FBF7DF6C24101DB5E11FD27A9EFBC9711A9B77CA079` | Real Excel BIFF8 `.xls` `date1904 = true` workbook flag detection. |
| `poi_TwoSheetsOneHidden.xls` | `test-data/spreadsheet/TwoSheetsOneHidden.xls` | 13,824 B | `1FCCC0922A322AFFF95176FB8781DF10D07B5D537415F15A09B79BDED7A71A0C` | Real Excel BIFF8 `.xls` hidden sheet state (`Sheet1` hidden, `Sheet2` visible). |
| `poi_SimpleMacro.xlsm` | `test-data/spreadsheet/SimpleMacro.xlsm` | 13,796 B | `F76C986F4EBC25C2CC57C088B2511A1269F4BD61D6223A2AB58DB351DA348BA6` | Real Excel `.xlsm` OOXML containing `xl/vbaProject.bin` (`bookVBA: false` preserves macro safety); also supplies the `vbaProject.bin` payload for `excel_macro_vba.xlsm`. |
| `poi_61495-test.xlsm` | `test-data/spreadsheet/61495-test.xlsm` | 20,344 B | `08635E6C25DE224844BBCC0167015A48F461E5F2AB76E6FF50E0E10843F487B7` | Real Excel-authored `.xlsm` containing both `xl/vbaProject.bin` and data rows imported with `MACROS_IGNORED` info notice. |
| `poi_protected_passtika.xlsx` | `test-data/spreadsheet/protected_passtika.xlsx` | 12,800 B | `E58713895915DE62EFEAD6D99018245CC5490CDDD2493C84508B4A67FB001581` | Real Excel password-encrypted OOXML wrapped in OLE2 (`EncryptedPackage`/`EncryptionInfo`); rejected pre-parse with `PASSWORD_PROTECTED`. |

## Honest `.xls` Format Limitations

- **Single-row sheets without explicit `hasHeader: false`:** Files like `poi_1904DateWindowing.xls` and `poi_TwoSheetsOneHidden.xls` contain only one populated row (`[35064, 35064]`, `['Sheet2A1']`), so importing them requires toggling "First row is header" off (which our test expectations verify explicitly).
- **Hidden rows inside SheetJS BIFF8 reader vs writer:** As measured in M0 (`docs/FEASIBILITY.md`), SheetJS CE's `.xls` writer drops row-hidden bits and formula strings; reading Excel-authored `.xls` (`poi_SampleSS.xls`, `poi_TwoSheetsOneHidden.xls`) verifies BIFF8 cached values, sheet visibility, and `date1904`, whereas hidden-row flags and live formula strings are covered by Excel-authored `.xlsx`/`.xlsm` and SheetJS-written `.xlsx`.
