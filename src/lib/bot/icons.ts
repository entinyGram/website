import type { TursoDb } from "./turso";

const MAX_PNG_BYTES = 90 * 1024;
const cache = new Map<string, string>();
const TEXT = {
  en: { request: "custom icon", approve: "approve", decline: "decline" },
  uk: { request: "власна іконка", approve: "схвалити", decline: "відхилити" },
  ru: { request: "своя иконка", approve: "одобрить", decline: "отклонить" },
};

export async function ownIcon(db: TursoDb, userId: number): Promise<string | undefined> {
  const row = (await db<{ emoji_id: string }>("SELECT emoji_id FROM inu_supporter_icons WHERE entity_id=?", [userId])).rows[0];
  return row ? String(row.emoji_id) : undefined;
}

export async function baseEmoji(db: TursoDb): Promise<string | undefined> {
  const row = (await db<{ emoji_id: string }>("SELECT emoji_id FROM inu_badges WHERE slug='supporter'")).rows[0];
  return row?.emoji_id ? String(row.emoji_id) : undefined;
}

async function tg<T>(token: string, method: string, body: object): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    signal: AbortSignal.timeout(12_000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as { ok: boolean; result: T };
  if (!data.ok) throw new Error("telegram " + method);
  return data.result;
}

type Sticker = { custom_emoji_id: string; file_id: string; is_animated: boolean; is_video: boolean; thumbnail?: { file_id: string } };

// data urls, because an <img> cannot send the init data header and the file url carries the bot token
export async function emojiImages(token: string | undefined, ids: string[]): Promise<Record<string, string>> {
  const missing = ids.filter(id => !cache.has(id));
  if (token && missing.length) {
    try {
      const stickers = await tg<Sticker[]>(token, "getCustomEmojiStickers", { custom_emoji_ids: missing });
      await Promise.all(stickers.map(async s => {
        const fileId = s.is_animated || s.is_video ? s.thumbnail?.file_id : s.file_id;
        if (!fileId) return;
        const file = await tg<{ file_path: string }>(token, "getFile", { file_id: fileId });
        const res = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, { signal: AbortSignal.timeout(12_000) });
        if (!res.ok) return;
        const type = file.file_path.endsWith(".png") ? "image/png" : file.file_path.endsWith(".jpg") ? "image/jpeg" : "image/webp";
        cache.set(s.custom_emoji_id, `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}`);
      }));
    } catch {
      // previews are optional, the tiles fall back to a placeholder
    }
  }
  return Object.fromEntries(ids.flatMap(id => (cache.has(id) ? [[id, cache.get(id)!]] : [])));
}

export function parseIconPng(input: unknown): Buffer | undefined {
  if (typeof input !== "string" || !input.startsWith("data:image/png;base64,")) return;
  const png = Buffer.from(input.slice(22), "base64");
  if (png.length < 24 || png.length > MAX_PNG_BYTES || png.toString("latin1", 1, 4) !== "PNG") return;
  if (png.readUInt32BE(16) !== 100 || png.readUInt32BE(20) !== 100) return;
  return png;
}

// the bot owns the approve and decline buttons, so the caption and callback data must match it
export async function sendIconForReview(token: string, ownerId: number, userId: number, lang: keyof typeof TEXT, png: Buffer) {
  const t = TEXT[lang];
  const form = new FormData();
  form.set("chat_id", String(ownerId));
  form.set("document", new Blob([new Uint8Array(png)], { type: "image/png" }), `icon-${userId}.png`);
  form.set("caption", `${t.request}\ntelegram id: ${userId}`);
  form.set("reply_markup", JSON.stringify({
    inline_keyboard: [[
      { text: t.approve, callback_data: `ic:a:${userId}`, style: "success" },
      { text: t.decline, callback_data: `ic:d:${userId}`, style: "danger" },
    ]],
  }));
  const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", signal: AbortSignal.timeout(15_000), body: form });
  return res.ok;
}
