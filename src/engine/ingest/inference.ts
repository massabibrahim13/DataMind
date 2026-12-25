// Column type, locale, semantic role and ambiguity inference (FR-ING-008..010, DATA_INTEGRITY §4).
// Framework-free: pure TypeScript.
import { normalizeColumnNames } from './names';
import type {
  Aggregation,
  ColumnParse,
  ColumnType,
  ImportColumnSpec,
  ImportWarning,
  NeedsDecision,
  SemanticRole,
} from './specs';

export const DEFAULT_NULL_TOKENS = ['', 'NA', 'N/A', 'null', 'NULL', 'None', '-'] as const;

const BOOLEAN_TOKENS = new Set(['true', 'false', 'yes', 'no', 'y', 'n', '0', '1', 't', 'f']);

export interface InferenceResult {
  readonly columns: ImportColumnSpec[];
  readonly needsDecision: NeedsDecision[];
  readonly warnings: ImportWarning[];
}

function isDefaultNullToken(val: string | null): boolean {
  if (val === null) return true;
  const trimmed = val.trim();
  return DEFAULT_NULL_TOKENS.includes(trimmed as (typeof DEFAULT_NULL_TOKENS)[number]);
}

function hasLeadingZeroIdPattern(values: readonly string[]): boolean {
  if (values.length === 0) return false;
  return values.some((v) => /^0\d+$/.test(v.trim()));
}

interface NumberCandidateStats {
  readonly matched: number;
  readonly hasDecimalDot: boolean;
  readonly hasDecimalComma: boolean;
  readonly hasAmbiguous3DigitDot: boolean;
  readonly hasAmbiguous3DigitComma: boolean;
  readonly hasNegParens: boolean;
  readonly hasPercent: boolean;
  readonly currencySymbol: string | undefined;
  readonly maxScale: number;
  readonly anyNonInt: boolean;
}

function analyzeNumbers(values: readonly string[]): NumberCandidateStats {
  let matched = 0;
  let hasDecimalDot = false;
  let hasDecimalComma = false;
  let hasAmbiguous3DigitDot = false;
  let hasAmbiguous3DigitComma = false;
  let hasNegParens = false;
  let hasPercent = false;
  let currencySymbol: string | undefined;
  let maxScale = 0;
  let anyNonInt = false;

  for (const raw of values) {
    let s = raw.trim();
    if (!s) continue;

    if (s.startsWith('(') && s.endsWith(')')) {
      hasNegParens = true;
      s = s.slice(1, -1).trim();
    }

    const currMatch = /^([€$£¥])|([€$£¥])$/.exec(s);
    if (currMatch) {
      currencySymbol ??= currMatch[1] ?? currMatch[2];
      s = s.replace(/[€$£¥]/g, '').trim();
    }

    if (s.endsWith('%')) {
      hasPercent = true;
      s = s.slice(0, -1).trim();
    }

    s = s.replace(/\s+/g, '');
    if (!s) continue;

    // Plain integer / scientific
    if (/^[+-]?\d+$/.test(s)) {
      matched += 1;
      continue;
    }
    if (/^[+-]?\d+(\.\d+)?[eE][+-]?\d+$/.test(s)) {
      matched += 1;
      anyNonInt = true;
      continue;
    }

    // US/UK style with explicit thousands commas + optional decimal dot: 1,234.56 or 1,234,567
    if (/^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) {
      matched += 1;
      if (s.includes('.')) {
        hasDecimalDot = true;
        anyNonInt = true;
        maxScale = Math.max(maxScale, s.length - s.indexOf('.') - 1);
      } else {
        // e.g. 1,234 could still be European 1.234 if no other commas
        if (!/,\d{3},/.test(s)) hasAmbiguous3DigitComma = true;
      }
      continue;
    }

    // EU style with explicit thousands dots + decimal comma: 1.234,56 or 1.234.567
    if (/^[+-]?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
      matched += 1;
      if (s.includes(',')) {
        hasDecimalComma = true;
        anyNonInt = true;
        maxScale = Math.max(maxScale, s.length - s.indexOf(',') - 1);
      } else {
        if (!/\.\d{3}\./.test(s)) hasAmbiguous3DigitDot = true;
      }
      continue;
    }

    // Simple dot decimal: 12.34 or 1.234
    if (/^[+-]?\d+\.\d+$/.test(s)) {
      matched += 1;
      anyNonInt = true;
      const decimals = s.length - s.indexOf('.') - 1;
      if (decimals === 3 && /^[+-]?[1-9]\d{0,2}\.\d{3}$/.test(s)) {
        hasAmbiguous3DigitDot = true;
      } else {
        hasDecimalDot = true;
      }
      maxScale = Math.max(maxScale, decimals);
      continue;
    }

    // Simple comma decimal: 12,34 or 1,234
    if (/^[+-]?\d+,\d+$/.test(s)) {
      matched += 1;
      anyNonInt = true;
      const decimals = s.length - s.indexOf(',') - 1;
      if (decimals === 3 && /^[+-]?[1-9]\d{0,2},\d{3}$/.test(s)) {
        hasAmbiguous3DigitComma = true;
      } else {
        hasDecimalComma = true;
      }
      maxScale = Math.max(maxScale, decimals);
    }
  }

  return {
    matched,
    hasDecimalDot,
    hasDecimalComma,
    hasAmbiguous3DigitDot,
    hasAmbiguous3DigitComma,
    hasNegParens,
    hasPercent,
    currencySymbol,
    maxScale,
    anyNonInt,
  };
}

interface DateStats {
  readonly matched: number;
  readonly isoDateCount: number;
  readonly isoTimestampCount: number;
  readonly slash4Count: number;
  readonly slash2Count: number;
  readonly slashSepSlashCount: number;
  readonly slashSepDashCount: number;
  readonly slashFirstMax: number;
  readonly slashSecondMax: number;
  readonly mixedFormats: boolean;
}

function analyzeDates(values: readonly string[]): DateStats {
  let matched = 0;
  let isoDateCount = 0;
  let isoTimestampCount = 0;
  let slash4Count = 0;
  let slash2Count = 0;
  let slashSepSlashCount = 0;
  let slashSepDashCount = 0;
  let slashFirstMax = 0;
  let slashSecondMax = 0;

  for (const raw of values) {
    const s = raw.trim();
    if (!s) continue;

    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      matched += 1;
      isoDateCount += 1;
      continue;
    }
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
      matched += 1;
      isoTimestampCount += 1;
      continue;
    }
    const m4 = /^(\d{1,2})([/-])(\d{1,2})[/-](\d{4})$/.exec(s);
    if (m4) {
      const a = Number(m4[1]);
      const sepChar = m4[2];
      const b = Number(m4[3]);
      if (a >= 1 && a <= 31 && b >= 1 && b <= 31 && (a <= 12 || b <= 12)) {
        matched += 1;
        slash4Count += 1;
        if (sepChar === '/') slashSepSlashCount += 1;
        else slashSepDashCount += 1;
        slashFirstMax = Math.max(slashFirstMax, a);
        slashSecondMax = Math.max(slashSecondMax, b);
      }
      continue;
    }
    const m2 = /^(\d{1,2})([/-])(\d{1,2})[/-](\d{2})$/.exec(s);
    if (m2) {
      const a = Number(m2[1]);
      const sepChar = m2[2];
      const b = Number(m2[3]);
      if (a >= 1 && a <= 31 && b >= 1 && b <= 31 && (a <= 12 || b <= 12)) {
        matched += 1;
        slash2Count += 1;
        if (sepChar === '/') slashSepSlashCount += 1;
        else slashSepDashCount += 1;
        slashFirstMax = Math.max(slashFirstMax, a);
        slashSecondMax = Math.max(slashSecondMax, b);
      }
    }
  }

  const formatGroups =
    (isoDateCount + isoTimestampCount > 0 ? 1 : 0) + (slash4Count > 0 ? 1 : 0) + (slash2Count > 0 ? 1 : 0);
  return {
    matched,
    isoDateCount,
    isoTimestampCount,
    slash4Count,
    slash2Count,
    slashSepSlashCount,
    slashSepDashCount,
    slashFirstMax,
    slashSecondMax,
    mixedFormats: formatGroups > 1,
  };
}

function inferSemanticRole(
  name: string,
  type: ColumnType,
  values: readonly string[],
  isPercent: boolean,
): {
  role: SemanticRole;
  defaultAggregation: Aggregation;
} {
  const lower = name.toLowerCase();
  const distinctRatio = values.length > 0 ? new Set(values).size / values.length : 0;

  if (type === 'boolean') return { role: 'boolean', defaultAggregation: 'none' };
  if (type === 'date' || type === 'datetime') return { role: 'time', defaultAggregation: 'none' };

  if (
    /(^|_|\s)(id|code|sku|key|zip|postal|phone|email|uuid|hash|ref)($|_|\s)/i.test(lower) ||
    hasLeadingZeroIdPattern(values)
  ) {
    return { role: 'identifier', defaultAggregation: 'none' };
  }

  if (/(country|region|state|city|province|territory|continent|geo|location|market)/i.test(lower) && type === 'text') {
    return { role: 'geography', defaultAggregation: 'count_distinct' };
  }

  if (type === 'integer' || type === 'decimal') {
    if (isPercent || /(rate|ratio|pct|percent|margin|share|yield|conversion|ctr|roi)/i.test(lower)) {
      return { role: 'measure.ratio', defaultAggregation: 'avg' };
    }
    if (/(price|cost_per|unit_price|avg|mean|score|rating|index|lat|lon|latitude|longitude)/i.test(lower)) {
      return { role: 'measure.non_additive', defaultAggregation: 'avg' };
    }
    if (distinctRatio === 1 && values.length >= 10 && type === 'integer' && /(num|no|number|seq)/i.test(lower)) {
      return { role: 'identifier', defaultAggregation: 'none' };
    }
    return { role: 'measure.additive', defaultAggregation: 'sum' };
  }

  const avgLen = values.length > 0 ? values.reduce((s, v) => s + v.length, 0) / values.length : 0;
  if (avgLen > 45 || (distinctRatio > 0.85 && values.length >= 15)) {
    return { role: 'text', defaultAggregation: 'none' };
  }
  return { role: 'dimension', defaultAggregation: 'count_distinct' };
}

export interface ColumnInferenceHint {
  readonly currencySymbol?: string;
  readonly isPercent?: boolean;
  readonly nativeExcelNumeric?: boolean;
}

export function inferImportColumns(
  rawHeaders: readonly string[],
  sampleRows: readonly (readonly (string | null)[])[],
  decisions: Readonly<Record<string, string>> = {},
  columnHints: readonly ColumnInferenceHint[] = [],
): InferenceResult {
  const normalizedNames = normalizeColumnNames(rawHeaders);
  const columns: ImportColumnSpec[] = [];
  const needsDecision: NeedsDecision[] = [];
  const warnings: ImportWarning[] = [];

  for (let colIdx = 0; colIdx < normalizedNames.length; colIdx++) {
    const { originalHeader, name } = normalizedNames[colIdx] ?? {
      originalHeader: '',
      name: `column_${colIdx + 1}`,
    };
    const hint = columnHints[colIdx];
    const nonNullValues = sampleRows
      .map((r) => r[colIdx] ?? null)
      .filter((v): v is string => v !== null && !isDefaultNullToken(v))
      .map((v) => v.trim());

    let type: ColumnType = 'text';
    let decimalScale: number | undefined;
    const parse: ColumnParse = {
      locale: 'en-US',
      decimalSeparator: '.',
      thousandsSeparator: ',',
      negativeParentheses: false,
      isPercent: false,
      nullTokens: [...DEFAULT_NULL_TOKENS],
    };

    if (nonNullValues.length > 0) {
      const boolHits = nonNullValues.filter((v) => BOOLEAN_TOKENS.has(v.toLowerCase())).length;
      const numericOnly = nonNullValues.every((v) => /^[01]$/.test(v));
      if (boolHits / nonNullValues.length >= 0.9 && !numericOnly) {
        type = 'boolean';
      } else if (!hasLeadingZeroIdPattern(nonNullValues)) {
        const dateStats = analyzeDates(nonNullValues);
        const numStats = analyzeNumbers(nonNullValues);

        if (dateStats.matched / nonNullValues.length >= 0.85) {
          type = dateStats.isoTimestampCount > 0 ? 'datetime' : 'date';
          if (dateStats.isoTimestampCount > 0) {
            parse.dateFormat = '%Y-%m-%d %H:%M:%S';
          } else if (dateStats.isoDateCount > 0 && dateStats.slash4Count === 0 && dateStats.slash2Count === 0) {
            parse.dateFormat = '%Y-%m-%d';
          } else if (dateStats.slash4Count > 0 || dateStats.slash2Count > 0) {
            const yearToken = dateStats.slash2Count > 0 && dateStats.slash4Count === 0 ? '%y' : '%Y';
            const sep = dateStats.slashSepSlashCount >= dateStats.slashSepDashCount ? '/' : '-';
            const decisionId = `date_order:${name}`;
            const chosen = decisions[decisionId];

            if (dateStats.slashFirstMax > 12) {
              parse.dateFormat = `%d${sep}%m${sep}${yearToken}`;
            } else if (dateStats.slashSecondMax > 12) {
              parse.dateFormat = `%m${sep}%d${sep}${yearToken}`;
            } else if (chosen) {
              parse.dateFormat = chosen;
            } else {
              parse.dateFormat = `%d${sep}%m${sep}${yearToken}`;
              needsDecision.push({
                id: decisionId,
                kind: 'date_order',
                column: name,
                prompt: `Dates in "${name}" have no day above 12, so day/month order is ambiguous. Choose a format:`,
                options: [
                  {
                    value: `%d${sep}%m${sep}${yearToken}`,
                    label: `Day first (DD${sep}MM${sep}${yearToken === '%y' ? 'YY' : 'YYYY'})`,
                  },
                  {
                    value: `%m${sep}%d${sep}${yearToken}`,
                    label: `Month first (MM${sep}DD${sep}${yearToken === '%y' ? 'YY' : 'YYYY'})`,
                  },
                ],
                blocking: true,
              });
            }

            if (dateStats.slash2Count > 0) {
              warnings.push({
                code: 'TWO_DIGIT_YEAR',
                severity: 'warning',
                column: name,
                message: `Column "${name}" uses two-digit years. Check century interpretation in the preview.`,
              });
            }
          }
          if (dateStats.mixedFormats) {
            warnings.push({
              code: 'MIXED_DATE_FORMATS',
              severity: 'warning',
              column: name,
              message: `Column "${name}" contains mixed date formats; non-matching rows will be captured as cast failures.`,
            });
          }
        } else if (numStats.matched / nonNullValues.length >= 0.85) {
          parse.negativeParentheses = numStats.hasNegParens;
          parse.isPercent = numStats.hasPercent;
          if (numStats.currencySymbol) parse.currencySymbol = numStats.currencySymbol;

          const localeDecisionId = `number_locale:${name}`;
          const chosenLocale = decisions[localeDecisionId];

          if (numStats.hasDecimalComma && !numStats.hasDecimalDot) {
            parse.locale = 'de-DE';
            parse.decimalSeparator = ',';
            parse.thousandsSeparator = '.';
          } else if (
            !hint?.nativeExcelNumeric &&
            (numStats.hasAmbiguous3DigitDot || numStats.hasAmbiguous3DigitComma) &&
            !numStats.hasDecimalDot &&
            !numStats.hasDecimalComma
          ) {
            if (chosenLocale === 'eu') {
              parse.locale = 'de-DE';
              parse.decimalSeparator = ',';
              parse.thousandsSeparator = '.';
            } else if (chosenLocale === 'us') {
              parse.locale = 'en-US';
              parse.decimalSeparator = '.';
              parse.thousandsSeparator = ',';
            } else {
              needsDecision.push({
                id: localeDecisionId,
                kind: 'number_locale',
                column: name,
                prompt: `Numbers in "${name}" (such as 1,234 or 1.234) could mean thousands or decimals. Choose a convention:`,
                options: [
                  { value: 'us', label: 'Dot decimal, comma thousands (1,234.56)' },
                  { value: 'eu', label: 'Comma decimal, dot thousands (1.234,56)' },
                ],
                blocking: true,
              });
            }
          }

          const anyDecimal =
            numStats.anyNonInt ||
            numStats.hasPercent ||
            Boolean(numStats.currencySymbol) ||
            parse.decimalSeparator === ',';
          if (anyDecimal) {
            type = 'decimal';
            if (numStats.hasPercent) {
              decimalScale = Math.min(8, Math.max(4, numStats.maxScale + 2));
            } else if (numStats.currencySymbol || numStats.maxScale <= 4) {
              decimalScale = Math.min(4, Math.max(2, numStats.maxScale));
            } else {
              decimalScale = Math.min(8, numStats.maxScale);
            }
          } else {
            type = 'integer';
          }
        }
      } else {
        warnings.push({
          code: 'LEADING_ZERO_ID',
          severity: 'info',
          column: name,
          message: `Column "${name}" has leading-zero identifiers and is kept as text so leading zeros are preserved.`,
        });
      }
    }

    const { role, defaultAggregation } = inferSemanticRole(
      name,
      type,
      nonNullValues,
      parse.isPercent || Boolean(hint?.isPercent),
    );
    const resolvedUnit = parse.currencySymbol ?? hint?.currencySymbol;
    const resolvedFormat = parse.isPercent || hint?.isPercent ? 'percent' : undefined;
    const resolvedScale = hint?.isPercent && type === 'decimal' ? Math.max(decimalScale ?? 4, 4) : decimalScale;
    columns.push({
      sourceIndex: colIdx,
      originalHeader,
      name,
      type,
      ...(resolvedScale !== undefined ? { decimalScale: resolvedScale } : {}),
      parse,
      role,
      defaultAggregation,
      ...(resolvedUnit ? { unit: resolvedUnit } : {}),
      ...(resolvedFormat ? { format: resolvedFormat } : {}),
    });
  }

  return { columns, needsDecision, warnings };
}
