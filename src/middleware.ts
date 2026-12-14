import { defineMiddleware } from "astro:middleware";

type Language = App.Locals["language"];

function parsePreference(value: string | undefined | null): Language | undefined {
  if (value === "uk" || value === "ua") return "uk";
  if (value === "en") return "en";
}

function browserLanguage(header: string | null): Language {
  let language: Language = "en";
  let bestWeight = 0;

  for (const entry of header?.split(",") ?? []) {
    const [tag, ...parameters] = entry.trim().toLowerCase().split(";");
    const base = tag.trim().split("-")[0];
    if (base !== "uk" && base !== "en") continue;

    const quality = parameters.find((parameter) => parameter.trim().startsWith("q="));
    const weight = quality === undefined ? 1 : Number(quality.trim().slice(2));
    if (weight > bestWeight && weight <= 1) {
      language = base;
      bestWeight = weight;
    }
  }

  return language;
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, url, cookies, locals } = context;
  if (url.pathname === "/bot" || url.pathname.startsWith("/bot/") || url.pathname.startsWith("/api/bot/")) {
    return next();
  }
  locals.language = parsePreference(cookies.get("lang")?.value) ?? browserLanguage(request.headers.get("Accept-Language"));

  if (request.method === "GET" && !url.pathname.startsWith("/api/") && url.searchParams.has("lang")) {
    const language = parsePreference(url.searchParams.get("lang"));
    if (language) {
      cookies.set("lang", language === "uk" ? "ua" : "en", {
        path: "/", maxAge: 365 * 24 * 60 * 60, sameSite: "lax", secure: url.protocol === "https:",
      });
    }

    const clean = new URL(url);
    clean.searchParams.delete("lang");
    const response = context.redirect(clean.href, 302);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }

  const response = await next();
  if (!response.headers.get("Content-Type")?.includes("text/html")) return response;

  const localized = new Response(response.body, response);
  localized.headers.set("Cache-Control", "private, no-cache");
  localized.headers.set("Content-Language", locals.language);
  localized.headers.append("Vary", "Accept-Language, Cookie");
  return localized;
});
