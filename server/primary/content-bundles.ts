import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { privateDirectory, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";

export const contentDigest = (content: string) => "sha256:" + createHash("sha256").update(content, "utf8").digest("hex");
const digestValue = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const limit = 4 * 1024 * 1024;
const publication = z.array(z.strictObject({
  path: z.string().min(1).max(1024).refine(path => !/[\\\x00-\x1f\x7f]/.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..")),
  content: z.string(),
})).max(512);
export type PublicationFile = z.infer<typeof publication>[number];

function encode(value: string) {
  if (Buffer.from(value, "utf8").toString("utf8") !== value) throw new Error("Bundle content is not UTF-8.");
  return value;
}

function approvedPublication(input: readonly PublicationFile[]) {
  const files = publication.parse(input).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  if (files.some((file, index) => index > 0 && files[index - 1].path === file.path)) throw new Error("Duplicate publication path.");
  // Array order is fixed by path. The manifest excludes file bytes and object keys are in canonical order.
  const manifest = files.map(file => ({ path: encode(file.path), sha256: contentDigest(encode(file.content)) }));
  return { files, digest: contentDigest(JSON.stringify(manifest)) };
}

/** Local, owner-only content addressed by the exact approved UTF-8 bytes. */
export class ContentBundles {
  readonly directory: string;

  constructor(readonly root: string) {
    this.directory = join(root, "intent-bundles");
  }

  async #store(namespace: string, digest: string, json: string) {
    if (Buffer.byteLength(json) > limit) throw new Error("Bundle content exceeds its limit.");
    await privateDirectory(this.root);
    await privateDirectory(this.directory, true);
    await syncDirectory(this.root);
    const path = this.#path(namespace, digest);
    try {
      await privateWrite(path, json, false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST" || await privateRead(path, limit) !== json) throw error;
    }
    return digest;
  }

  #path(namespace: string, digest: string) {
    return join(this.directory, `${namespace}-${digestValue.parse(digest).slice("sha256:".length)}.json`);
  }

  async #read(namespace: string, digest: string): Promise<unknown> {
    await privateDirectory(this.root);
    await privateDirectory(this.directory);
    return JSON.parse(await privateRead(this.#path(namespace, digest), limit));
  }

  put(kind: "launch" | "prompt" | "definition", content: string) {
    return this.#store(kind, contentDigest(encode(content)), JSON.stringify(content));
  }

  async read(kind: "launch" | "prompt" | "definition", digest: string) {
    const bytes = encode(z.string().parse(await this.#read(kind, digest)));
    if (contentDigest(bytes) !== digest) throw new Error("Bundle content differs from its approved digest.");
    return bytes;
  }

  putPublication(input: readonly PublicationFile[]) {
    const { files, digest } = approvedPublication(input);
    return this.#store("publication", digest, JSON.stringify(files));
  }

  async readPublication(digest: string) {
    const verified = approvedPublication(publication.parse(await this.#read("publication", digest)));
    if (verified.digest !== digest) throw new Error("Publication content differs from its approved manifest.");
    return verified.files;
  }
}
