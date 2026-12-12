import { isMap, isScalar, isSeq, parseDocument, stringify, visit, type Document, type Node } from "yaml";
import { canonical, type ResearchTeam } from "../shared/research-team";

export const isTeamConfigFile = (file: string) => /\.(json|ya?ml)$/i.test(file);
const isJson = (file: string) => /\.json$/i.test(file);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function requireFiniteNumber(_key: string, value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Swarm configuration numbers must be finite");
  return value;
}

function yamlDocument(source: string) {
  const doc: Document = parseDocument(source, { version: "1.2", uniqueKeys: true, stringKeys: true, resolveKnownTags: false });
  if (doc.errors.length || doc.warnings.length) throw new Error([...doc.errors, ...doc.warnings].map(error => error.message).join("\n"));
  const value: unknown = doc.toJS({ maxAliasCount: 100 });
  // Team definitions, including provider feature values, have JSON data semantics.
  JSON.stringify(value, requireFiniteNumber); // Also rejects circular alias graphs.
  return { doc, value };
}

export function parseTeamConfig(file: string, source: string): unknown {
  return isJson(file) ? JSON.parse(source, requireFiniteNumber) : yamlDocument(source).value;
}

/** How many YAML aliases a definition uses. JSON has none. */
export function countConfigAliases(file: string, source: string) {
  let count = 0;
  if (!isJson(file)) visit(yamlDocument(source).doc, { Alias() { count++; } });
  return count;
}

/** Update existing nodes so comments on unchanged fields survive an editor save. */
type ItemIdentity = (value: unknown) => string | undefined;
const idOf: ItemIdentity = value => object(value) && typeof value.id === "string" ? value.id : undefined;
function updateNode(doc: Document, node: Node | null | undefined, before: unknown, after: unknown, identify: ItemIdentity, inlineAliases = false): Node {
  if (node && (!inlineAliases || isScalar(node)) && canonical(before) === canonical(after)) return node;
  if (isMap(node) && object(before) && object(after)) {
    for (const key of Object.keys(before)) if (!(key in after) || after[key] === undefined) node.delete(key);
    for (const [key, value] of Object.entries(after)) if (value !== undefined) node.set(key, updateNode(doc, node.get(key, true) as Node | undefined, before[key], value, identify, inlineAliases));
    return node;
  }
  if (isSeq(node) && Array.isArray(before) && Array.isArray(after)) {
    const previous = [...node.items];
    const used = new Set<number>();
    node.items = after.map((value, index) => {
      // Role/member identity keeps comments with their owner when reordered.
      const id = identify(value);
      const match = before.findIndex((old, i) => !used.has(i) && (id !== undefined ? identify(old) === id : canonical(old) === canonical(value)));
      const oldIndex = match >= 0 ? match : id === undefined && !used.has(index) ? index : -1;
      if (oldIndex >= 0) used.add(oldIndex);
      return updateNode(doc, oldIndex >= 0 ? previous[oldIndex] as Node : undefined, before[oldIndex], value, identify, inlineAliases);
    });
    return node;
  }
  if (isScalar(node) && (after === null || typeof after !== "object")) { node.value = after; return node; }
  const next = doc.createNode(after);
  if (node) {
    next.comment = node.comment;
    next.commentBefore = node.commentBefore;
    next.spaceBefore = node.spaceBefore;
  }
  return next;
}

export function serializeTeamConfig(file: string, team: ResearchTeam, source?: string): string {
  return serializeCommentedConfig(file, team, source);
}

export function serializeCommentedConfig(file: string, content: unknown, source?: string, identify = idOf, preserveComments = false): string {
  // A Workspace rename must not reformat unrelated bytes, including trailing blank lines.
  if (source !== undefined && object(content) && typeof content.workspace === "string") {
    let patch: string | undefined;
    try {
      const { doc, value } = yamlDocument(source);
      const node = doc.get("workspace", true);
      if (object(value) && value.workspace !== content.workspace && isScalar(node) && node.range &&
          canonical({ ...value, workspace: content.workspace }) === canonical(content)) {
        const scalar = isJson(file) ? JSON.stringify(content.workspace) : stringify(content.workspace, { lineWidth: 0 }).trimEnd();
        const candidate = source.slice(0, node.range[0]) + scalar + source.slice(node.range[1]);
        if (canonical(parseTeamConfig(file, candidate)) === canonical(content)) patch = candidate;
      }
    } catch { /* Unsafe scalar/alias layouts use the normal verified serializer below. */ }
    if (patch !== undefined) return patch;
  }
  if (isJson(file)) return JSON.stringify(content, null, 2) + "\n";
  if (source !== undefined) {
    const { doc, value } = yamlDocument(source);
    if (canonical(value) === canonical(content)) return source;
    doc.contents = updateNode(doc, doc.contents, value, content, identify);
    try {
      const output = doc.toString({ lineWidth: 0 });
      // An edited/removed anchor can affect aliases elsewhere. Never write altered settings.
      if (canonical(parseTeamConfig(file, output)) === canonical(content)) return output;
    } catch { /* Rebuild alias-dependent documents from the validated team below. */ }
    if (preserveComments) {
      // An alias can outlive a removed entry or point to a field that changed.
      // Inline aliases in a fresh document so other nodes keep their comments.
      const original = yamlDocument(source);
      original.doc.contents = updateNode(original.doc, original.doc.contents, original.value, content, identify, true);
      const output = original.doc.toString({ lineWidth: 0 });
      if (canonical(parseTeamConfig(file, output)) === canonical(content)) return output;
      throw new Error("Could not update the model guide while preserving YAML comments.");
    }
  }
  return stringify(content, { lineWidth: 0 });
}
