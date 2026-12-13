import { downloadModel } from "../src/models.ts";

const args = process.argv.slice(2);
const force = args.includes("--force");
const dirIndex = args.indexOf("--dir");
const destDir = dirIndex >= 0 ? args[dirIndex + 1] : undefined;

const targets: Array<"silero-vad" | "smart-turn"> = args.includes("--silero-only")
  ? ["silero-vad"]
  : args.includes("--smart-turn-only")
    ? ["smart-turn"]
    : ["silero-vad", "smart-turn"];

for (const id of targets) {
  await downloadModel(id, { destDir, force, log: (msg) => console.log(msg) });
}
