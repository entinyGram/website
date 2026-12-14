import type { APIRoute } from "astro";
import { handleBotApi } from "../../../lib/bot/handler";

export const ALL: APIRoute = async ({ request, params }) => {
  return handleBotApi(request, params.path ?? "");
};
