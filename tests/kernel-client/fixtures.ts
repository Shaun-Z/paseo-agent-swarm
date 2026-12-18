import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { protocolDir } from "../../scripts/kernel";

// Vector inputs are heterogeneous JSON fixtures owned by the verifier.
export interface Vector {
  id: string;
  spec_section: string;
  applies_to: "kernel" | "client" | "both";
  description: string;
  input: Record<string, any>;
  expected: Record<string, any>;
}

const root = join(protocolDir(), "vectors");
export const vectors: readonly Vector[] = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
  .map(entry => {
    const vector = JSON.parse(readFileSync(join(entry.parentPath, entry.name), "utf8"));
    return vector as Vector;
  })
  .sort((a, b) => a.id.localeCompare(b.id));

export function vector(id: string): Vector {
  const result = vectors.find(entry => entry.id === id);
  if (!result) throw new Error(`Missing protocol vector ${id}`);
  return result;
}

export function fieldValue(entry: { value?: string; generator?: { repeat: string; count: number; suffix: string } }): string {
  if (entry.value !== undefined) return entry.value;
  if (!entry.generator) throw new Error("The vector has no value or generator.");
  return entry.generator.repeat.repeat(entry.generator.count) + entry.generator.suffix;
}
