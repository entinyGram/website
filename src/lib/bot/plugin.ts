export const MAX_PLUGIN_BYTES = 3 * 1024 * 1024;
export const RESERVED_PLUGIN_PREFIX = "entinygram.";
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/;

export const PLUGIN_TAGS = [
  "privacy",
  "chat",
  "media",
  "ui",
  "calls",
  "ai",
  "tools",
  "integrations",
  "fun",
  "dev",
] as const;

export type PluginTag = (typeof PLUGIN_TAGS)[number];
const TAG_SET = new Set<string>(PLUGIN_TAGS);

export function cleanPluginTags(tags: string[]): PluginTag[] {
  const out: PluginTag[] = [];
  for (const raw of tags) {
    const t = raw.trim().toLowerCase().replace(/^#+/, "");
    if (TAG_SET.has(t) && !out.includes(t as PluginTag)) {
      out.push(t as PluginTag);
      if (out.length >= 3) break;
    }
  }
  return out;
}

export function parsePluginManifest(source: string): Map<string, string[]> | null {
  const fields = new Map<string, string[]>();
  let inside = false;
  for (const line of source.split("\n", 400)) {
    const clean = line.trim().replace(/^\/\/\s?/, "");
    if (clean === "==InuPlugin==") {
      inside = true;
      continue;
    }
    if (clean === "==/InuPlugin==") break;
    if (!inside) continue;
    const match = /^@(\S+)\s*(.*)$/.exec(clean);
    if (!match) continue;
    const field = match[1]!.toLowerCase();
    const values = fields.get(field) ?? [];
    values.push(match[2]!.trim());
    fields.set(field, values);
  }
  return fields.get("id")?.[0] ? fields : null;
}

function versionKey(version: string) {
  const [base, pre] = version.split("-", 2);
  return [...(base ?? "").split(/[.+]/).filter(Boolean).map(v => (/^\d+$/.test(v) ? Number(v) : 0)), pre ? 0 : 1];
}

export function compareVersion(left: string, right: string): number {
  const a = versionKey(left);
  const b = versionKey(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}
