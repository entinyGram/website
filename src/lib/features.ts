import featureMarkdown from "../content/entinygram-features.md?raw";
import featureMarkdownUk from "../content/entinygram-features.uk.md?raw";
import { renderSafeMarkdown } from "./safe-markdown";

const topicMeta: Record<string, { id: string; uk: string; en: string }> = {
  "privacy & protection": { id: "privacy", uk: "Приватність і захист", en: "Privacy & protection" },
  "unlocks & restrictions": { id: "unlocks", uk: "Захищений контент і обмеження", en: "Unlocks & restrictions" },
  "translation & ai": { id: "translation", uk: "Переклад і AI", en: "Translation & AI" },
  "appearance & customization": { id: "appearance", uk: "Вигляд і кастомізація", en: "Appearance & customization" },
  "profile & identity": { id: "profile", uk: "Профіль і акаунт", en: "Profile & identity" },
  "messages & sending": { id: "messages", uk: "Повідомлення й надсилання", en: "Messages & sending" },
  "media, camera & player": { id: "media", uk: "Медіа, камера й плеєр", en: "Media, camera & player" },
  "chat list & folders": { id: "chat-list", uk: "Список чатів і папки", en: "Chat list & folders" },
  "notifications & calls": { id: "notifications", uk: "Сповіщення й дзвінки", en: "Notifications & calls" },
  "proxy, plugins & performance": { id: "plugins", uk: "Плагіни й продуктивність", en: "Plugins & performance" },
  "debloat & premium noise": { id: "debloat", uk: "Очищення й приховування шуму", en: "Debloat & premium noise" },
};

export function getFeatureTopics(uk: boolean) {
  const additions = (uk ? featureMarkdownUk : featureMarkdown).split(/^## entinygram additions\s*$/im)[1]?.split(/^## /m)[0] ?? "";
  return Promise.all(
    additions
      .split(/^### /m)
      .slice(1)
      .map(async (section) => {
        const [rawHeading, ...lines] = section.trim().split(/\r?\n/);
        const key = rawHeading.trim().toLowerCase();
        const meta = topicMeta[key];
        const id = meta?.id ?? key.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        const title = meta ? (uk ? meta.uk : meta.en) : rawHeading.trim();
        const rawBody = lines.join("\n").replaceAll("🗑️", "&#x1F5D1;&#xFE0F;");
        const itemCount = lines.filter((line) => /^\s*[-*]\s+/.test(line)).length;
        return {
          id,
          title,
          itemCount,
          plain: `${title} ${lines.join(" ")}`.toLowerCase(),
          body: await renderSafeMarkdown(rawBody),
        };
      })
  );
}
