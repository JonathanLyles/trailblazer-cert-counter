// Reporter used by the test guard: one JSON line per test result, with its full "Suite > test" name
import path from 'node:path';

export default async function* guardReporter(source) {
  const stacks = new Map();
  for await (const event of source) {
    if (!['test:start', 'test:pass', 'test:fail'].includes(event.type)) continue;
    const d = event.data;
    const file = d.file ? path.resolve(d.file) : '';
    const stack = stacks.get(file) ?? [];
    stacks.set(file, stack);
    if (event.type === 'test:start') { stack.length = d.nesting; stack.push(d.name); continue; }
    if (d.details?.type === 'suite' && event.type === 'test:pass') continue;
    const name = [...stack.slice(0, d.nesting), d.name].join(' > ');
    const err = d.details?.error;
    yield JSON.stringify({
      file, name, type: d.details?.type ?? 'test',
      status: event.type === 'test:pass' ? 'pass' : err?.failureType === 'cancelledByParent' ? 'cancelled' : 'fail',
      skip: Boolean(d.skip), todo: Boolean(d.todo),
      message: err ? String(err.cause?.message ?? err.message ?? err).slice(0, 300) : undefined,
    }) + '\n';
  }
}
