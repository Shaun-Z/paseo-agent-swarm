/** Regenerate with `node tests/kernel-client/generate-wire-v03.ts --write`. */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The schemas of the kernel checkout in SWARM_KERNEL_SRC, or the pinned copy. This file also runs on its own with node, so it does not
// import protocolDir from scripts/kernel.ts, whose rule it repeats.
const source = process.env.SWARM_KERNEL_SRC;
const root = source ? pathToFileURL(`${join(resolve(source), "protocol", "schema")}/`) : new URL("../../kernel-protocol/protocol/schema/", import.meta.url);
const output = new URL("../../server/kernel-client/wire-v03.ts", import.meta.url);

interface Schema {
  $ref?: string;
  type?: string;
  enum?: string[];
  const?: string | number | boolean;
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean | Schema;
  propertyNames?: Schema;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  maxProperties?: number;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  "x-maxUtf8Bytes"?: number;
  oneOf?: Schema[];
  anyOf?: Schema[];
  allOf?: Schema[];
  if?: Schema;
  then?: Schema;
  else?: Schema;
  not?: Schema;
  dependentRequired?: Record<string, string[]>;
}

const sources = [
  "authority", "lifecycle", "availability", "policy", "driver", "delivery", "message", "session", "events", "error", "common",
] as const;
const documents = sources.map(name => ({
  name,
  ...JSON.parse(readFileSync(new URL(name + ".json", root), "utf8")) as {
    $id: string; $defs: Record<string, Schema>; properties?: Record<string, Schema>;
  },
}));

const keywords = new Set([
  "$ref", "type", "enum", "const", "required", "properties", "additionalProperties", "propertyNames",
  "items", "minItems", "maxItems", "uniqueItems", "maxProperties", "minimum", "maximum",
  "minLength", "maxLength", "pattern", "x-maxUtf8Bytes", "oneOf", "anyOf", "allOf",
  // JSON Schema defaults are annotations. Preserve omission on the wire.
  "if", "then", "else", "not", "dependentRequired", "description", "default", "x-since",
]);

type Document = typeof documents[number];
const literal = JSON.stringify;
const member = (name: string) => /^[a-zA-Z_$][\w$]*$/.test(name) ? name : literal(name);
const requiredProvenance = new Set(["message.get.result", "message.list.result"]);

export function generateWireV03() {
  const definitions = new Map<string, string>();
  const resolving = new Set<string>();

  function reference(document: Document, pointer: string) {
    const [, group, key] = pointer.split("/");
    const schema = group === "$defs" ? document.$defs[key] : group === "properties" ? document.properties?.[key] : undefined;
    if (!schema) throw new Error(`Unknown schema pointer: ${document.name}${pointer}`);
    const name = document.name + "_" + key.replaceAll(".", "_");
    if (!definitions.has(name)) {
      if (resolving.has(name)) throw new Error(`Recursive definition: ${name}`);
      resolving.add(name);
      // §14.11 requires as_of in 0.3. The shared schema also describes older sessions.
      const versioned = requiredProvenance.has(key)
        ? { ...schema, required: [...(schema.required ?? []), "as_of"] }
        : schema;
      definitions.set(name, codec(versioned, document, ""));
      resolving.delete(name);
    }
    return name;
  }

  // Conditions in these wire schemas test property presence, value, and array length.
  function condition(schema: Schema, document: Document): string {
    const terms: string[] = [];
    for (const [keyword, value] of Object.entries(schema)) {
      if (keyword === "required") {
        terms.push(`hasFields(value, ${literal(value)})`);
      } else if (keyword === "properties") {
        for (const [key, property] of Object.entries(schema.properties!)) {
          const access = `value[${literal(key)}]`;
          // JSON Schema's minItems applies only when the property's value is an array.
          const check = property.const !== undefined ? `${access} === ${literal(property.const)}`
            : property.enum ? `${literal(property.enum)}.some(option => option === ${access})`
            : property.minItems !== undefined ? `!Array.isArray(${access}) || ${access}.length >= ${literal(property.minItems)}`
            : property.$ref ? `${codec(property, document, "")}.safeParse(${access}).success`
            : undefined;
          if (!check || Object.keys(property).length !== 1) {
            throw new Error(`Unsupported conditional property constraint for ${key}`);
          }
          terms.push(`(!Object.hasOwn(value, ${literal(key)}) || ${check})`);
        }
      } else if (keyword === "not") {
        terms.push(`!(${condition(schema.not!, document)})`);
      } else if (keyword === "anyOf") {
        terms.push(`(${schema.anyOf!.map(branch => condition(branch, document)).join(" || ")})`);
      } else if (keyword === "if") {
        terms.push(`(${condition(schema.if!, document)} ? ${condition(schema.then ?? {}, document)} : ${condition(schema.else ?? {}, document)})`);
      } else if (keyword !== "then" && keyword !== "else") {
        throw new Error(`Unsupported conditional keyword: ${keyword}`);
      }
    }
    return terms.join(" && ") || "true";
  }

  function codec(schema: Schema, document: Document, indent: string): string {
    for (const keyword of Object.keys(schema)) {
      if (!keywords.has(keyword)) throw new Error(`Unsupported schema keyword: ${keyword}`);
    }
    const nested = (value: Schema) => codec(value, document, indent);
    const childIndent = indent + "  ";
    let expression = "z.unknown()";
    if (schema.$ref) {
      const [id, pointer] = schema.$ref.split("#");
      const target = id ? documents.find(entry => entry.$id === id) : document;
      if (!target || !pointer) throw new Error(`Unsupported schema reference: ${schema.$ref}`);
      expression = reference(target, pointer);
    } else if (schema.enum) {
      expression = `z.enum(${literal(schema.enum)})`;
    } else if (schema.const !== undefined) {
      expression = `z.literal(${literal(schema.const)})`;
    } else if (schema.oneOf || schema.anyOf) {
      const branches = (schema.oneOf ?? schema.anyOf)!;
      const options = branches.map(branch => codec(branch, document, childIndent));
      expression = `z.${schema.oneOf ? "xor" : "union"}([\n${options.map(option => childIndent + option).join(",\n")},\n${indent}])`;
    } else if (schema.type === "object" || schema.properties || schema.required) {
      if (typeof schema.additionalProperties === "object") {
        if (schema.properties) throw new Error("Mixed named and dictionary properties");
        expression = `z.record(${schema.propertyNames ? nested(schema.propertyNames) : "z.string()"}, ${nested(schema.additionalProperties)})`;
      } else {
        const object = schema.additionalProperties === false ? "strictObject" : "looseObject";
        const properties = Object.entries(schema.properties ?? {}).map(([key, value]) =>
          `${childIndent}${member(key)}: ${codec(value, document, childIndent)}${schema.required?.includes(key) ? "" : ".optional()"},\n`);
        expression = properties.length ? `z.${object}({\n${properties.join("")}${indent}})` : `z.${object}({})`;
        if (schema.required?.some(key => !Object.hasOwn(schema.properties ?? {}, key))) {
          throw new Error("Required property has no declared schema");
        }
      }
      if (schema.maxProperties !== undefined) expression += `.refine(value => Object.keys(value).length <= ${schema.maxProperties})`;
    } else if (schema.type === "array") {
      if (!schema.items) throw new Error("Array without items");
      expression = `z.array(${nested(schema.items)})`;
      if (schema.minItems !== undefined) expression += `.min(${schema.minItems})`;
      if (schema.maxItems !== undefined) expression += `.max(${schema.maxItems})`;
      if (schema.uniqueItems) {
        expression += ".refine(values => new Set(values).size === values.length)";
      }
    } else if (schema.type === "string") {
      expression = "z.string()";
      if (schema.minLength !== undefined) expression += `.refine(value => [...value].length >= ${schema.minLength})`;
      if (schema.maxLength !== undefined) expression += `.refine(value => [...value].length <= ${schema.maxLength})`;
      if (schema.pattern) expression += `.regex(new RegExp(${literal(schema.pattern)}, "u"))`;
      if (schema["x-maxUtf8Bytes"] !== undefined) expression += `.refine(value => Buffer.byteLength(value) <= ${schema["x-maxUtf8Bytes"]})`;
    } else if (schema.type === "integer") {
      expression = "z.int()";
      if (schema.minimum !== undefined) expression += `.min(${schema.minimum})`;
      if (schema.maximum !== undefined) expression += `.max(${schema.maximum})`;
    } else if (schema.type === "boolean") {
      expression = "z.boolean()";
    } else if (schema.type === "null") {
      expression = "z.null()";
    } else if (schema.type) {
      throw new Error(`Unsupported schema type: ${schema.type}`);
    }
    if (schema.not) expression += `.refine(value => ${condition({ not: schema.not }, document)})`;
    if (schema.if) expression += `.refine(value => ${condition({ if: schema.if, then: schema.then, else: schema.else }, document)})`;
    for (const rule of schema.allOf ?? []) expression += `.refine(value => ${condition(rule, document)})`;
    for (const [key, required] of Object.entries(schema.dependentRequired ?? {})) {
      expression += `.refine(value => !Object.hasOwn(value, ${literal(key)}) || hasFields(value, ${literal(required)}))`;
    }
    return expression;
  }

  const registry: string[] = [];
  for (const document of documents.filter(entry => !["events", "error", "common"].includes(entry.name))) {
    // Only method parameter definitions register requests. The standalone CLI
    // downgrade and receipt schemas never enter the wire registry.
    for (const key of Object.keys(document.$defs).filter(key => key.endsWith(".params"))) {
      const method = key.slice(0, -".params".length);
      const params = reference(document, `/$defs/${key}`);
      const result = reference(document, `/$defs/${method}.result`);
      const minVersion = ["authority", "lifecycle", "availability"].includes(document.name) ? ', minVersion: "0.3"' : "";
      registry.push(`  ${literal(method)}: { params: ${params}, result: ${result}${minVersion} },`);
    }
  }
  const find = (name: string) => documents.find(document => document.name === name)!;
  const lifecycleEvent = reference(find("events"), "/$defs/lifecycle.available.params");
  const cliDefinitions = ["downgrade_request", "downgrade_receipt", "handback_record", "swarm_show_record"].map(key =>
    `  ${key}: ${reference(find("authority"), `/$defs/${key}`)},`);
  const reasons = ["forbidden", "conflict", "invalid_params"].map(code =>
    `  ${code}: ${reference(find("error"), `/$defs/${code}_data`)},`);
  return `// Generated from kernel/protocol/schema/*.json. Edit the protocol schemas instead.
// Regenerate with: node tests/kernel-client/generate-wire-v03.ts --write
import { z } from "zod";

const hasFields = (value: object, keys: readonly string[]) =>
  keys.every(key => Object.hasOwn(value, key));

${[...definitions].map(([name, definition]) => `const ${name} = ${definition};`).join("\n\n")}

export const wireV03 = {
${registry.join("\n")}
} as const;

export const downgradeCliV03 = {
${cliDefinitions.join("\n")}
} as const;

export const wireReasonsV03 = {
${reasons.join("\n")}
} as const;

export const lifecycleAvailableV03 = ${lifecycleEvent};

export type KernelV03Method = keyof typeof wireV03;
export type KernelV03OnlyMethod = {
  [Method in KernelV03Method]: typeof wireV03[Method] extends { minVersion: "0.3" } ? Method : never
}[KernelV03Method];
export type KernelV03Params<Method extends KernelV03Method> = z.input<typeof wireV03[Method]["params"]>;
export type KernelV03Result<Method extends KernelV03Method> = z.output<typeof wireV03[Method]["result"]>;
export type KernelV03ErrorReason = z.output<(typeof wireReasonsV03)[keyof typeof wireReasonsV03]>["reason"];
`;
}

if (process.argv.includes("--write")) writeFileSync(output, generateWireV03());
