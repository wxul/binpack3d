// Quick throughput benchmarks for large cargo sets.
// Run with: npm run bench  (builds dist first)
import { performance } from 'node:perf_hooks';
import { pack } from '../dist/index.js';

const container = {
  partno: 'container',
  whd: [12000, 2400, 2600],
  maxWeight: 1e9,
};

const mixedShapes = [
  [600, 400, 400],
  [400, 300, 200],
  [300, 200, 200],
];

function mixedItems(count) {
  return Array.from({ length: count }, (_, i) => ({
    partno: `box-${i}`,
    whd: [...mixedShapes[i % mixedShapes.length]],
    weight: 5,
  }));
}

function uniqueItems(count) {
  return Array.from({ length: count }, (_, i) => ({
    partno: `box-${i}`,
    whd: [200 + (i % 37) * 10, 200 + (i % 17) * 10, 200 + (i % 13) * 10],
    weight: 5,
  }));
}

const workloads = [
  ['mixed 600 (3 shapes)', mixedItems(600)],
  ['mixed 1200 (3 shapes)', mixedItems(1200)],
  ['mixed 2000 (3 shapes)', mixedItems(2000)],
  ['unique 150', uniqueItems(150)],
  ['unique 500', uniqueItems(500)],
];

for (const [label, items] of workloads) {
  const input = {
    bins: [container],
    items,
    options: { numberOfDecimals: 0 },
  };
  const start = performance.now();
  const result = pack(input);
  const elapsed = performance.now() - start;
  console.log(
    `${label.padEnd(24)} ${elapsed.toFixed(0).padStart(6)} ms` +
      `  fitted=${result.bins[0].fittedItems.length}` +
      `  unfit=${result.unfitItems.length}`,
  );
}
