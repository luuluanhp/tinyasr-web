const ALLOWED_LANGS = new Set(["en", "vi"]);
const MAX_TEXT_LENGTH = 20000;
const CHUNK_LIMIT = 450;

/**
 * Split a paragraph into sentence-aligned chunks under CHUNK_LIMIT characters
 * so seq2seq models like m2m100-1.2b translate cleanly without truncation.
 */
function chunkParagraph(paragraph) {
  const trimmed = paragraph.trim();
  if (!trimmed) return [];
  if (trimmed.length <= CHUNK_LIMIT) return [trimmed];

  const sentences = trimmed.match(/[^.!?…\n]+[.!?…]*/g) || [trimmed];
  const chunks = [];
  let current = "";

  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if (current && current.length + 1 + sentence.length > CHUNK_LIMIT) {
      chunks.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function translateChunk(env, text, sourceLang, targetLang) {
  const res = await env.AI.run("@cf/meta/m2m100-1.2b", {
    text,
    source_lang: sourceLang,
    target_lang: targetLang,
  });
  return (res && typeof res.translated_text === "string" ? res.translated_text : "").trim();
}

async function translateText(env, text, sourceLang, targetLang) {
  const paragraphs = text.split(/\n{2,}/);
  const translatedParagraphs = [];

  for (const para of paragraphs) {
    const chunks = chunkParagraph(para);
    if (!chunks.length) continue;

    // Translate chunks with modest concurrency (4 at a time) to stay fast and safe
    const results = new Array(chunks.length);
    for (let i = 0; i < chunks.length; i += 4) {
      const slice = chunks.slice(i, i + 4);
      const batch = await Promise.all(
        slice.map(chunk => translateChunk(env, chunk, sourceLang, targetLang))
      );
      for (let j = 0; j < batch.length; j++) {
        results[i + j] = batch[j];
      }
    }
    translatedParagraphs.push(results.filter(Boolean).join(" "));
  }

  return translatedParagraphs.join("\n\n");
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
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

      if (!text) {
        return jsonResponse({ translatedText: "", sourceLang, targetLang });
      }
      if (text.length > MAX_TEXT_LENGTH) {
        return jsonResponse({ error: `Văn bản quá dài (tối đa ${MAX_TEXT_LENGTH} ký tự).` }, 413);
      }
      if (!ALLOWED_LANGS.has(sourceLang) || !ALLOWED_LANGS.has(targetLang) || sourceLang === targetLang) {
        return jsonResponse({ error: "Chỉ hỗ trợ dịch hai chiều giữa Tiếng Anh (en) và Tiếng Việt (vi)." }, 400);
      }

      try {
        const translatedText = await translateText(env, text, sourceLang, targetLang);
        return jsonResponse({ translatedText, sourceLang, targetLang });
      } catch (err) {
        console.error(JSON.stringify({ event: "translate_error", message: String(err?.message || err) }));
        return jsonResponse({ error: "Lỗi khi gọi Cloudflare Workers AI: " + String(err?.message || err) }, 502);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
