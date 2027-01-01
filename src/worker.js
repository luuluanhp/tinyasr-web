const LANG_NAMES = {
  en: "English",
  vi: "Vietnamese",
};
const MAX_TEXT_LENGTH = 8000;
const STREAM_MODEL = "@cf/meta/llama-3.1-8b-instruct-fp8-fast";

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function buildMessages(text, sourceLang, targetLang) {
  const src = LANG_NAMES[sourceLang];
  const dst = LANG_NAMES[targetLang];
  return [
    {
      role: "system",
      content:
        `You are a real-time speech translator. Translate the user's text from ${src} to ${dst}. ` +
        `Output ONLY the natural translation with no quotes, labels, notes, or explanations. Preserve punctuation and paragraph breaks.`,
    },
    { role: "user", content: text },
  ];
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/translate") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }
      if (!env.AI) {
        return jsonResponse({ error: "Workers AI binding chưa được cấu hình." }, 500);
      }

      let payload;
      try {
        payload = await request.json();
      } catch {
        return jsonResponse({ error: "JSON không hợp lệ." }, 400);
      }

      const text = typeof payload?.text === "string" ? payload.text.trim() : "";
      const sourceLang = payload?.sourceLang;
      const targetLang = payload?.targetLang;
      const wantStream = payload?.stream !== false;

      if (!text) {
        return jsonResponse({ translatedText: "", sourceLang, targetLang });
      }
      if (text.length > MAX_TEXT_LENGTH) {
        return jsonResponse({ error: `Đoạn văn quá dài (tối đa ${MAX_TEXT_LENGTH} ký tự mỗi lượt).` }, 413);
      }
      if (!LANG_NAMES[sourceLang] || !LANG_NAMES[targetLang] || sourceLang === targetLang) {
        return jsonResponse({ error: "Chỉ hỗ trợ dịch hai chiều giữa Tiếng Anh (en) và Tiếng Việt (vi)." }, 400);
      }

      const messages = buildMessages(text, sourceLang, targetLang);
      const max_tokens = Math.min(2048, Math.max(96, Math.ceil(text.length * 2.2)));

      try {
        if (wantStream) {
          const stream = await env.AI.run(STREAM_MODEL, {
            messages,
            temperature: 0.1,
            max_tokens,
            stream: true,
          });
          return new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        const res = await env.AI.run(STREAM_MODEL, {
          messages,
          temperature: 0.1,
          max_tokens,
          stream: false,
        });
        const translatedText = (res?.response || res?.choices?.[0]?.message?.content || "").trim();
        return jsonResponse({ translatedText, sourceLang, targetLang });
      } catch (err) {
        console.error(JSON.stringify({ event: "translate_error", message: String(err?.message || err) }));
        return jsonResponse({ error: "Lỗi Cloudflare Workers AI: " + String(err?.message || err) }, 502);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
