// Summarize WebLLM spike results (one line per model) for docs/FEASIBILITY.md §6.
// Usage: node scripts/summarize-webllm.mjs results/webllm-<model>-full.json [...]
import { readFileSync } from 'node:fs';

const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? '—' : Number(v).toFixed(d));

for (const file of process.argv.slice(2)) {
  const r = JSON.parse(readFileSync(file, 'utf8'));
  const steps = r.page.results.steps;
  const get = (n) => steps.find((s) => s.name === n);
  const sel = get('model.selected');
  const interp = get('interpret.summary');
  const narr = get('narrate.summary');
  console.log(`\n=== ${sel?.modelId} (${file})`);
  console.log(`vram ${sel?.vramRequiredMB} MB | lowResource ${sel?.lowResourceRequired} | ctx ${sel?.contextWindow}`);
  console.log(`load ${fmt(get('model.load')?.ms / 1000, 1)} s | page wall ${r.page.wallS} s | timedOut ${r.page.timedOut}`);
  console.log(`memory ${JSON.stringify(r.memory)}`);
  console.log(`hosts ${JSON.stringify(r.network.hosts)} | csp reports ${r.cspReports.length} | failed ${r.network.failed.length}`);
  for (const n of ['bench.warmup', 'bench.decode128', 'bench.prefillLong', 'grammar.simple', 'grammar.interpretNoLimits', 'grammar.narrateNoLimits', 'grammar.interpretNewDatasetVariant']) {
    const s = get(n);
    if (s) console.log(`${n.padEnd(36)} wall ${fmt(s.wallS, 2)} s | prompt ${s.promptTokens} | out ${s.completionTokens} | prefill ${fmt(s.prefillTokPerS)} tok/s | decode ${fmt(s.decodeTokPerS)} tok/s | ttft ${fmt(s.ttftS, 2)} | grammar ${fmt(s.grammarInitS, 2)} s`);
  }
  if (interp) {
    const items = interp.items;
    const analytic = items.filter((i) => i.score && 'intent' in i.score);
    const colQs = items.filter((i) => i.score && ('measures' in i.score || 'dimensions' in i.score));
    const colOk = colQs.filter((i) => (i.score.measures ?? true) && (i.score.dimensions ?? true)).length;
    console.log(`interpret: valid JSON ${interp.validJson}/${interp.questions} | all fields ${interp.allFieldsCorrect} | scope ${interp.scopeCorrect}/${interp.questions} | intent ${analytic.filter((i) => i.score.intent).length}/${analytic.length} | column mapping ${colOk}/${colQs.length} | mean ${interp.meanWallS} s | max ${interp.maxWallS} s`);
    for (const i of items) {
      const o = i.output ?? {};
      console.log(`  ${i.q.slice(0, 48).padEnd(48)} ${fmt(i.wallS, 1).padStart(6)} s | prompt ${i.promptTokens} out ${i.completionTokens} | grammar ${fmt(i.grammarInitS, 2)} | think ${i.thinkPrefix}${i.retriedAfterDeviceLoss ? ' | RETRIED' : ''}${i.limitViolations?.length ? ` | limits ${i.limitViolations}` : ''}${i.error ? ` | ERROR ${i.error.slice(0, 60)}` : ''} | ${JSON.stringify(i.score)} | scope=${o.scope} intent=${o.intent} m=${JSON.stringify(o.measures)} d=${JSON.stringify(o.dimensions)} f=${JSON.stringify(o.filters)} grain=${o.timeGrain} reasonChars=${i.reasonChars}`);
    }
  }
  if (narr) {
    for (const i of narr.items) {
      console.log(`narrate: ${i.q.slice(0, 40).padEnd(40)} ${fmt(i.wallS, 1)} s | grammar ${fmt(i.grammarInitS, 2)} | prompt ${i.promptTokens} out ${i.completionTokens} | valid ${i.validJson} | claims ${i.claims} | maxClaimChars ${i.maxClaimChars} | unverified ${JSON.stringify(i.unverifiedNumbers)} | uncited obs ${i.uncitedObservations} | finish ${i.finish}`);
      if (i.output) console.log(`    headline: ${i.output.headline}\n    ${i.output.claims?.map((c) => `[${c.kind} ${c.facts.join(',')}] ${c.text}`).join('\n    ')}`);
    }
  }
  const dev = get('device.summary');
  if (dev) console.log(`device losses: ${dev.losses} ${JSON.stringify(dev.items)}`);
  for (const c of r.console.filter((c) => c.text.startsWith('[dm]'))) console.log(`console: ${c.text.split('\n')[0].slice(0, 200)}`);
  const errs = r.page.results.errors ?? [];
  if (errs.length) console.log('errors', JSON.stringify(errs).slice(0, 500));
}
