import { describe, expect, it } from 'vitest';
import { inferImportColumns } from './inference';

describe('column inference, locales, ambiguity decisions, and semantic roles', () => {
  it('infers US integers, currency, negative parens, percents, booleans, dates, and leading-zero IDs', () => {
    const headers = ['order_id', 'zip_code', 'order_date', 'amount', 'margin', 'country', 'is_vip'];
    const rows: Array<Array<string | null>> = [
      ['1001', '02139', '2024-01-15', '$1,250.50', '12.5%', 'USA', 'true'],
      ['1002', '01002', '2024-01-16', '($300.00)', '8.0%', 'Canada', 'false'],
      ['1003', '94107', '2024-01-17', '$95.00', '15.2%', 'Germany', 'yes'],
    ];

    const res = inferImportColumns(headers, rows);
    expect(res.needsDecision).toHaveLength(0);
    expect(res.warnings.some((w) => w.code === 'LEADING_ZERO_ID' && w.column === 'zip_code')).toBe(true);

    const byName = new Map(res.columns.map((c) => [c.name, c]));
    expect(byName.get('order_id')).toMatchObject({ type: 'integer', role: 'identifier' });
    expect(byName.get('zip_code')).toMatchObject({ type: 'text', role: 'identifier' });
    expect(byName.get('order_date')).toMatchObject({ type: 'date', role: 'time', parse: { dateFormat: '%Y-%m-%d' } });
    expect(byName.get('amount')).toMatchObject({
      type: 'decimal',
      decimalScale: 2,
      unit: '$',
      role: 'measure.additive',
      parse: { negativeParentheses: true, currencySymbol: '$', decimalSeparator: '.', thousandsSeparator: ',' },
    });
    expect(byName.get('margin')).toMatchObject({
      type: 'decimal',
      role: 'measure.ratio',
      defaultAggregation: 'avg',
      format: 'percent',
      parse: { isPercent: true },
    });
    expect(byName.get('country')).toMatchObject({ type: 'text', role: 'geography' });
    expect(byName.get('is_vip')).toMatchObject({ type: 'boolean', role: 'boolean' });
  });

  it('infers European comma decimals automatically and flags ambiguous 3-digit separators', () => {
    const res = inferImportColumns(
      ['eu_exact', 'ambig_num'],
      [
        ['1.234,56', '1,234'],
        ['2.000,00', '2,500'],
      ],
    );

    const eu = res.columns[0];
    expect(eu?.type).toBe('decimal');
    expect(eu?.parse.decimalSeparator).toBe(',');
    expect(eu?.parse.thousandsSeparator).toBe('.');

    const decision = res.needsDecision.find((d) => d.kind === 'number_locale' && d.column === 'ambig_num');
    expect(decision).toBeDefined();
    expect(decision?.blocking).toBe(true);

    const resolved = inferImportColumns(
      ['eu_exact', 'ambig_num'],
      [
        ['1.234,56', '1,234'],
        ['2.000,00', '2,500'],
      ],
      { 'number_locale:ambig_num': 'eu' },
    );
    expect(resolved.needsDecision).toHaveLength(0);
    expect(resolved.columns[1]).toMatchObject({
      type: 'decimal',
      parse: { decimalSeparator: ',', thousandsSeparator: '.' },
    });
  });

  it('requires explicit confirmation for ambiguous slash dates and infers unambiguous ones', () => {
    const res = inferImportColumns(
      ['ambig_date', 'eu_date', 'two_digit_date'],
      [
        ['03/04/2024', '25/03/2024', '01/02/24'],
        ['05/06/2024', '28/03/2024', '04/05/24'],
      ],
    );

    expect(res.columns[1]?.parse.dateFormat).toBe('%d/%m/%Y');
    expect(res.needsDecision.some((d) => d.kind === 'date_order' && d.column === 'ambig_date')).toBe(true);
    expect(res.warnings.some((w) => w.code === 'TWO_DIGIT_YEAR' && w.column === 'two_digit_date')).toBe(true);

    const resolved = inferImportColumns(['ambig_date'], [['03/04/2024'], ['05/06/2024']], {
      'date_order:ambig_date': '%m/%d/%Y',
    });
    expect(resolved.needsDecision).toHaveLength(0);
    expect(resolved.columns[0]?.parse.dateFormat).toBe('%m/%d/%Y');
  });
});
