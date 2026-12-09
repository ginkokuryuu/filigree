import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { generateWorkspace, PRESETS, type SeedData, type SeedOptions } from "./generate.ts";

const { values } = parseArgs({
  options: {
    preset: { type: "string", default: "large" },
    out: { type: "string" },
    seed: { type: "string", default: "1" },
  },
});

const presetName = values.preset as string;
const preset = (PRESETS as Record<string, SeedOptions | undefined>)[presetName];
if (!preset) {
  console.error(`Unknown preset "${presetName}". Available: ${Object.keys(PRESETS).join(", ")}`);
  process.exit(1);
}
if (!values.out) {
  console.error("Usage: pnpm seed --preset <name> --out <file> [--seed <n>]");
  process.exit(1);
}
const seed = Number(values.seed);
if (!Number.isInteger(seed)) {
  console.error(`--seed must be an integer, got "${values.seed}"`);
  process.exit(1);
}

const start = performance.now();
const data = generateWorkspace({ ...preset, seed });
const out = createWriteStream(values.out);

// Write row by row (never one giant string), honouring backpressure.
async function write(chunk: string): Promise<void> {
  if (!out.write(chunk)) await once(out, "drain");
}

const collections = Object.keys(data) as (keyof SeedData)[];
await write("{");
for (const [ci, name] of collections.entries()) {
  await write(`${ci === 0 ? "" : ","}\n${JSON.stringify(name)}:[`);
  let batch = "";
  for (const [ri, row] of data[name].entries()) {
    batch += `${ri === 0 ? "" : ","}\n${JSON.stringify(row)}`;
    if (batch.length > 1 << 16) {
      await write(batch);
      batch = "";
    }
  }
  await write(`${batch}\n]`);
}
await write("\n}\n");
out.end();
await once(out, "finish");

const counts = collections.map((c) => `${c}=${data[c].length}`).join(" ");
console.log(`Wrote ${values.out} (${counts}) in ${((performance.now() - start) / 1000).toFixed(1)}s`);
