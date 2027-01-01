(() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

  const WASM_BASE = "https://raw.githubusercontent.com/dkaraush/tinyasr/main/web/";
  const GH_MODELS_BASE = "https://raw.githubusercontent.com/dkaraush/tinyasr/main/models/";
  const HF_MODELS_BASE = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/";

  const LANG_CONFIG = {
    vi: { file: "vi.tzf", lang: "vi", label: "Tiếng Việt", targetLang: "en", targetLabel: "Tiếng Anh", dirLabel: "Việt → Anh", mb: 35.1 },
    en: { file: "en-ru-uk.tzf", lang: "en", label: "Tiếng Anh", targetLang: "vi", targetLabel: "Tiếng Việt", dirLabel: "Anh → Việt", mb: 33.4 },
  };

  // --- Worker scripts (inline Blob so app works from any static host) ---
  const THREADS_SRC = `
    let MEM, H = 0, ctl, runTask;
    const mem = () => new Uint8Array(MEM.buffer);
    function str(p) {
      if (!p) return null;
      const m = mem();
      let e = p;
      while (m[e]) e++;
      return new TextDecoder().decode(m.slice(p, e));
    }
    const SPIN = 2000;
    function parallel_for(n, task, ctx) {
      ctl[1] = n; ctl[4] = task; ctl[5] = ctx;
      Atomics.store(ctl, 2, 0); Atomics.store(ctl, 3, 0);
      Atomics.add(ctl, 0, 1); Atomics.notify(ctl, 0);
      for (;;) {
        const i = Atomics.add(ctl, 2, 1);
        if (i >= n) break;
        runTask(task, ctx, i);
      }
      for (let k = 0, done; (done = Atomics.load(ctl, 3)) < H; k++) {
        if (k > SPIN) Atomics.wait(ctl, 3, done, 1);
      }
    }
    async function instantiate(m, name) {
      const now = () => performance.now() / 1000;
      if (m.mt && m.threads > 1 && self.crossOriginIsolated && typeof SharedArrayBuffer === "function") {
        const helpers = [];
        let src, timeout;
        try {
          MEM = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });
          ctl = new Int32Array(new SharedArrayBuffer(64));
          const mod = new WebAssembly.Module(m.mt);
          const ex = new WebAssembly.Instance(mod, { env: { memory: MEM, now, parallel_for } }).exports;
          runTask = ex[name + "_web_task"];
          if (!runTask) throw new Error("not a threaded build");
          const STACK = 1 << 20, alloc = ex[name + "_alloc"];
          src = URL.createObjectURL(new Blob([m.helper], { type: "text/javascript" }));
          await new Promise((resolve, reject) => {
            let up = 0;
            timeout = setTimeout(() => reject(new Error("helper startup timed out")), 10000);
            for (let k = 1; k < m.threads; k++) {
              const w = new Worker(src);
              helpers.push(w);
              w.onerror = w.onmessageerror = e => { e.preventDefault(); reject(e); };
              w.onmessage = () => { if (++up === m.threads - 1) resolve(); };
              w.postMessage({ mod, name, memory: MEM, ctl, top: alloc(STACK) + STACK, tls: alloc(ex.__tls_size.value), spin: SPIN });
            }
          });
          H = helpers.length;
          for (const w of helpers) w.onerror = w.onmessageerror = w.onmessage = null;
          return ex;
        } catch (err) {
          helpers.forEach(w => w.terminate());
          runTask = null;
          console.warn("TinyASR: falling back to 1 thread", err);
        } finally {
          clearTimeout(timeout);
          if (src) URL.revokeObjectURL(src);
        }
      }
      const ex = new WebAssembly.Instance(new WebAssembly.Module(m.wasm), { env: { now } }).exports;
      MEM = ex.memory;
      return ex;
    }
  `;

  const HELPER_SRC = `
    onmessage = ev => {
      const w = ev.data;
      const e = new WebAssembly.Instance(w.mod, {
        env: { memory: w.memory, now: () => performance.now() / 1000, parallel_for: () => { throw new Error("nested parallel"); } }
      }).exports;
      e.__stack_pointer.value = w.top;
      e.__wasm_init_tls(w.tls);
      postMessage("up");
      const ctl = w.ctl, runTask = e[w.name + "_web_task"];
      let seen = 0;
      for (;;) {
        for (let k = 0; Atomics.load(ctl, 0) === seen; k++) if (k > w.spin) Atomics.wait(ctl, 0, seen);
        seen = Atomics.load(ctl, 0);
        const n = ctl[1], task = ctl[4], ctx = ctl[5];
        for (;;) {
          const i = Atomics.add(ctl, 2, 1);
          if (i >= n) break;
          runTask(task, ctx, i);
        }
        Atomics.add(ctl, 3, 1);
        Atomics.notify(ctl, 3);
      }
    };
  `;

  const WORKER_SRC = `
    let x = null;
    const models = {};
    const BEAM = 1;
    let S = 0, M = 0;
    let vad = null, para = null;

    function put(b) { const p = x.tinyasr_alloc(b.length); mem().set(b, p); return [p, b.length]; }
    function cstr(s) { return put(new TextEncoder().encode(s + "\\0")); }
    function free([p, n]) { x.tinyasr_dealloc(p, n); }
    function withPcm(a, f) {
      const p = x.tinyasr_alloc(a.length * 4);
      new Float32Array(MEM.buffer, p, a.length).set(a);
      try { return f(p); } finally { x.tinyasr_dealloc(p, a.length * 4); }
    }

    function loadModel(file, buf) {
      if (models[file]) return;
      const a = put(new Uint8Array(buf)), v = put(vad), err = x.tinyasr_alloc(256);
      const m = x.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);
      free(a); free(v);
      const e = str(err); x.tinyasr_dealloc(err, 256);
      if (!m) throw new Error(e || "Không thể nạp mô hình " + file);
      if (para) {
        const pb = put(para), pe = x.tinyasr_alloc(256);
        x.tinyasr_set_para(m, pb[0], pb[1], pe, 256);
        free(pb); x.tinyasr_dealloc(pe, 256);
      }
      if (H) x.tinyasr_set_parallel_for(m, x.tinyasr_web_parallel_for(), 0, H + 1);
      models[file] = m;
    }

    function create(make, lang) {
      const l = cstr(lang || ""), err = x.tinyasr_alloc(512);
      mem()[err] = 0;
      const p = make(l[0], err, 512), e = str(err);
      free(l); x.tinyasr_dealloc(err, 512);
      if (!p) throw new Error(e || "Không thể khởi tạo phiên nhận dạng");
      return p;
    }

    function stopSession() {
      if (!S) return;
      postMessage({ type: "events", ev: JSON.parse(str(x.tinyasr_session_finish(S))) });
      x.tinyasr_session_free(S);
      S = 0;
    }

    onmessage = async ev => {
      const m = ev.data;
      try {
        if (m.type === "init") {
          vad = new Uint8Array(m.vad);
          para = m.para ? new Uint8Array(m.para) : null;
          x = await instantiate(m, "tinyasr");
          postMessage({ type: "ready", threads: H + 1 });
        } else if (m.type === "model") {
          loadModel(m.file, m.buf);
          postMessage({ type: "loaded", file: m.file });
        } else if (m.type === "start") {
          stopSession();
          M = models[m.file];
          S = create((l, err, n) => x.tinyasr_session_new(M, l, x.tinyasr_clock(), BEAM, 0, err, n), m.lang);
        } else if (m.type === "audio") {
          if (S) {
            const raw = str(withPcm(m.x, p => x.tinyasr_session_push(S, p, m.x.length)));
            postMessage({ type: "events", ev: JSON.parse(raw) });
          }
        } else if (m.type === "stop") {
          stopSession();
          postMessage({ type: "stopped" });
        } else if (m.type === "file") {
          stopSession();
          const t0 = performance.now();
          const totalSec = m.x.length / 16000;
          const f = create((l, err, n) => x.tinyasr_file_new(models[m.file], l, BEAM, err, n), m.lang);
          const drain = () => {
            for (let r; (r = x.tinyasr_file_next(f));) {
              postMessage({ type: "events", ev: [{ type: "commit", words: JSON.parse(str(r)) }] });
              postMessage({ type: "progress", done: totalSec > 0 ? Math.min(1, x.tinyasr_file_position(f) / totalSec) : 1 });
            }
          };
          for (let off = 0; off < m.x.length; off += 80000) {
            const ch = m.x.subarray(off, Math.min(off + 80000, m.x.length));
            withPcm(ch, p => x.tinyasr_file_push(f, p, ch.length));
            drain();
          }
          x.tinyasr_file_finish(f);
          drain();
          x.tinyasr_file_free(f);
          const elapsed = (performance.now() - t0) / 1000;
          postMessage({ type: "filedone", rtf: totalSec > 0 ? elapsed / totalSec : 0, elapsed, totalSec });
        }
      } catch (err) {
        postMessage({ type: "error", text: String(err && err.message || err) });
      }
    };
  `;

  // --- App state ---
  let worker = null;
  let ready = false;
  let recording = null;
  let recAudio = [];
  let paras = [[]];
  let paraSrc = [null];
  let openW = [];
  let tailW = [];
  const loadedModels = {};
  const loadingModels = {};

  // --- Real-time incremental translation state ---
  const sentenceCache = new Map(); // `${src}->${dst}:${sentence}` -> translated
  const localTranslators = new Map(); // `${src}->${dst}` -> Chrome Translator instance | null
  let committedTransText = "";
  let streamingSegmentText = "";
  let livePartialTransText = "";
  let commitQueueRunning = false;
  let commitQueueDirty = false;
  let commitAbort = null;
  let partialTimer = null;
  let partialAbort = null;
  let lastPartialInput = "";
  let translateEngineLabel = "";

  const threads =
    self.crossOriginIsolated && typeof SharedArrayBuffer === "function"
      ? Math.min(4, navigator.hardwareConcurrency || 1)
      : 1;

  // --- UI helpers ---
  function setStatus(msg, isError = false) {
    const el = $("status-text");
    el.textContent = msg;
    el.classList.toggle("error", isError);
  }

  function setSpeed(text) {
    const el = $("speed-metric");
    if (!text) {
      el.hidden = true;
      return;
    }
    el.textContent = text;
    el.hidden = false;
  }

  function setBusy(isBusy) {
    $("btn-mic").disabled = isBusy && !recording;
    $("select-lang").disabled = isBusy;
    $("input-file").disabled = isBusy;
    $("file-label").classList.toggle("disabled", isBusy);
  }

  function setTranslateStatus(msg, isError = false) {
    const el = $("translate-status");
    if (!msg) {
      el.hidden = true;
      el.textContent = "";
      el.classList.remove("error");
      return;
    }
    el.hidden = false;
    el.textContent = msg;
    el.classList.toggle("error", isError);
  }

  function syncLangLabels() {
    const cfg = LANG_CONFIG[$("select-lang").value];
    $("translate-dir-pill").textContent = cfg.dirLabel;
    $("source-title").textContent = `Văn bản gốc (${cfg.label})`;
    $("target-title").textContent = `Bản dịch (${cfg.targetLabel})`;
  }

  function syncTranslateLayout() {
    const enabled = $("toggle-translate").checked;
    $("translation-card").hidden = !enabled;
    $("panels-grid").classList.toggle("bilingual", enabled);
    $("app-container").classList.toggle("single-pane", !enabled);
    if (enabled && getPlainText()) {
      syncCommittedTranslations();
    }
  }

  function getFullTranslatedText() {
    return [committedTransText, streamingSegmentText].filter(Boolean).join(" ").trim();
  }

  function updateExportButtons() {
    const hasWords = paras.some(p => p.length > 0) || openW.length > 0;
    const hasCommitted = getPlainText().length > 0;
    const hasTrans = getFullTranslatedText().length > 0;
    $("btn-copy").disabled = !hasWords;
    $("btn-txt").disabled = !hasWords;
    $("btn-srt").disabled = !hasWords;
    $("btn-clear").disabled = !hasWords && !recording;
    $("btn-retranslate").disabled = !hasCommitted;
    $("btn-copy-trans").disabled = !hasTrans;
    $("btn-txt-trans").disabled = !hasTrans;
  }

  // --- Real-time translation rendering ---
  const transCommittedEl = document.createElement("span");
  const transStreamEl = document.createElement("span");
  const transLiveEl = document.createElement("span");
  transLiveEl.className = "tail";

  function renderTranslation() {
    const out = $("translation-output");
    if (!committedTransText && !streamingSegmentText && !livePartialTransText) {
      out.innerHTML = `
        <div class="empty-state">
          <p class="empty-title">Bản dịch sẽ hiện tại đây</p>
          <p class="empty-desc">Khi bạn nói hoặc tải tệp lên, hệ thống sẽ tự động dịch realtime từng câu Anh ↔ Việt.</p>
        </div>
      `;
      updateExportButtons();
      return;
    }
    if (!out.contains(transCommittedEl)) {
      out.innerHTML = "";
      out.append(transCommittedEl, transStreamEl, transLiveEl);
    }
    transCommittedEl.textContent = committedTransText;
    const sep1 = committedTransText && streamingSegmentText ? " " : "";
    transStreamEl.textContent = streamingSegmentText ? sep1 + streamingSegmentText : "";
    const hasSolid = Boolean(committedTransText || streamingSegmentText);
    const sep2 = hasSolid && livePartialTransText ? " " : "";
    transLiveEl.textContent = livePartialTransText ? sep2 + livePartialTransText : "";
    out.scrollTop = out.scrollHeight;
    updateExportButtons();
  }

  // --- Sentence splitting for incremental caching ---
  function splitSentences(text) {
    const paragraphs = text.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
    return paragraphs.map(p => {
      const parts = p.match(/[^.!?…\n]+[.!?…]*/g) || [p];
      const merged = [];
      for (const raw of parts) {
        const s = raw.trim();
        if (!s) continue;
        // Keep very short fragments attached to previous sentence for natural translation
        if (merged.length && merged[merged.length - 1].length < 24 && merged[merged.length - 1].length + s.length < 260) {
          merged[merged.length - 1] += " " + s;
        } else {
          merged.push(s);
        }
      }
      return merged;
    });
  }

  // --- Engine 1: Chrome Built-in On-Device Translator API (~20-50ms, 0ms network) ---
  async function getLocalTranslator(sourceLang, targetLang) {
    const key = `${sourceLang}->${targetLang}`;
    if (localTranslators.has(key)) return localTranslators.get(key);
    if (typeof self.Translator !== "function") {
      localTranslators.set(key, null);
      return null;
    }
    try {
      const avail = await self.Translator.availability({ sourceLanguage: sourceLang, targetLanguage: targetLang });
      if (avail === "available") {
        const tr = await self.Translator.create({ sourceLanguage: sourceLang, targetLanguage: targetLang });
        localTranslators.set(key, tr);
        translateEngineLabel = "On-device";
        return tr;
      }
    } catch {}
    localTranslators.set(key, null);
    return null;
  }

  // --- Engine 2: Cloudflare Workers AI SSE Streaming (~150-300ms TTFT) ---
  async function streamWorkersAiTranslate(text, sourceLang, targetLang, signal, onUpdate) {
    const res = await fetch("/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, sourceLang, targetLang, stream: true }),
      signal,
    });

    if (res.status === 404 || res.status === 405 || res.status === 501) {
      throw new Error("Cần chạy trên Cloudflare Workers");
    }

    const ct = res.headers.get("content-type") || "";
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Lỗi dịch (${res.status})`);
    }

    if (!ct.includes("text/event-stream") || !res.body) {
      const data = await res.json();
      const out = (data.translatedText || "").trim();
      onUpdate(out);
      return out;
    }

    translateEngineLabel = "Streaming";
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const obj = JSON.parse(payload);
          const token = obj.response ?? obj.choices?.[0]?.delta?.content ?? "";
          if (token) {
            full += token;
            onUpdate(full.trimStart());
          }
        } catch {}
      }
    }
    return full.trim();
  }

  async function translateOneSegment(text, sourceLang, targetLang, signal, onUpdate) {
    const local = await getLocalTranslator(sourceLang, targetLang);
    if (local) {
      const result = (await local.translate(text)).trim();
      onUpdate(result);
      return result;
    }
    return streamWorkersAiTranslate(text, sourceLang, targetLang, signal, onUpdate);
  }

  // --- Incremental queue for committed sentences (never re-translates cached sentences) ---
  function rebuildCommittedFromCache(paraSentences, sourceLang, targetLang) {
    const builtParas = [];
    for (const sents of paraSentences) {
      const doneSents = [];
      for (const s of sents) {
        const cached = sentenceCache.get(`${sourceLang}->${targetLang}:${s}`);
        if (cached !== undefined) doneSents.push(cached);
        else break;
      }
      if (doneSents.length) builtParas.push(doneSents.join(" "));
    }
    return builtParas.join("\n\n");
  }

  async function syncCommittedTranslations(forceClear = false) {
    if (!$("toggle-translate").checked) return;
    if (forceClear) {
      sentenceCache.clear();
      committedTransText = "";
      streamingSegmentText = "";
    }
    if (commitQueueRunning) {
      commitQueueDirty = true;
      return;
    }

    commitQueueRunning = true;
    try {
      do {
        commitQueueDirty = false;
        const plain = getPlainText();
        if (!plain) {
          committedTransText = "";
          streamingSegmentText = "";
          renderTranslation();
          setTranslateStatus("");
          break;
        }

        const cfg = LANG_CONFIG[$("select-lang").value];
        const paraSentences = splitSentences(plain);
        committedTransText = rebuildCommittedFromCache(paraSentences, cfg.lang, cfg.targetLang);
        renderTranslation();

        let translatedAny = false;
        for (const sents of paraSentences) {
          for (const sentence of sents) {
            const key = `${cfg.lang}->${cfg.targetLang}:${sentence}`;
            if (sentenceCache.has(key)) continue;

            translatedAny = true;
            setTranslateStatus("Đang dịch…");
            if (commitAbort) commitAbort.abort();
            commitAbort = new AbortController();

            streamingSegmentText = "";
            const out = await translateOneSegment(
              sentence,
              cfg.lang,
              cfg.targetLang,
              commitAbort.signal,
              partial => {
                streamingSegmentText = partial;
                renderTranslation();
              }
            );
            sentenceCache.set(key, out);
            streamingSegmentText = "";
            committedTransText = rebuildCommittedFromCache(paraSentences, cfg.lang, cfg.targetLang);
            // Clear live preview once its sentence is committed
            livePartialTransText = "";
            renderTranslation();

            if (commitQueueDirty) break;
          }
          if (commitQueueDirty) break;
        }

        if (!commitQueueDirty) {
          setTranslateStatus(translatedAny || committedTransText ? `Realtime · ${translateEngineLabel || "Streaming"}` : "");
        }
      } while (commitQueueDirty);
    } catch (err) {
      if (err && err.name !== "AbortError") {
        setTranslateStatus(err.message || "Lỗi dịch", true);
      }
    } finally {
      commitQueueRunning = false;
    }
  }

  // --- Live preview translation for the sentence currently being spoken ---
  function getOpenSpeechText() {
    const combined = [...openW, ...tailW];
    return combined
      .map((w, i) => (w.text === "\n" || w.text === "\n\n" ? " " : (i && !w.join ? " " : "") + w.text))
      .join("")
      .trim();
  }

  function schedulePartialPreview() {
    if (!$("toggle-translate").checked || !recording) return;
    const text = getOpenSpeechText();
    if (!text) {
      if (livePartialTransText) {
        livePartialTransText = "";
        renderTranslation();
      }
      return;
    }

    const wordCount = text.split(/\s+/).length;
    if (wordCount < 3) return;
    if (text === lastPartialInput) return;

    const cfg = LANG_CONFIG[$("select-lang").value];
    const hasLocal = Boolean(localTranslators.get(`${cfg.lang}->${cfg.targetLang}`));
    const delay = hasLocal ? 180 : 480;

    clearTimeout(partialTimer);
    partialTimer = setTimeout(async () => {
      if (!recording || !$("toggle-translate").checked) return;
      const latest = getOpenSpeechText();
      if (!latest || latest === lastPartialInput) return;
      lastPartialInput = latest;

      if (partialAbort) partialAbort.abort();
      partialAbort = new AbortController();

      try {
        await translateOneSegment(
          latest,
          cfg.lang,
          cfg.targetLang,
          partialAbort.signal,
          preview => {
            if (!recording) return;
            livePartialTransText = preview;
            renderTranslation();
          }
        );
      } catch (err) {
        if (err && err.name !== "AbortError") {
          console.warn("Partial preview translate:", err);
        }
      }
    }, delay);
  }

  // --- Network & decompression helpers ---
  async function fetchArrayBuffer(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url} (${r.status})`);
    return r.arrayBuffer();
  }

  async function pickWasm(name) {
    try {
      const relaxed = await fetchArrayBuffer(`${WASM_BASE}${name}-relaxed.wasm`);
      if (WebAssembly.validate(relaxed)) return relaxed;
    } catch {}
    return fetchArrayBuffer(`${WASM_BASE}${name}.wasm`);
  }

  async function gunzip(buf) {
    const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;
    return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  }

  async function fetchWithFallback(urls) {
    let lastErr;
    for (const url of urls) {
      try {
        const r = await fetch(url);
        if (r.ok) return r;
        lastErr = new Error(`HTTP ${r.status}`);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error("Không thể tải tệp");
  }

  function ensureModel(langKey) {
    const cfg = LANG_CONFIG[langKey];
    if (loadedModels[cfg.file]) return Promise.resolve();
    if (loadingModels[cfg.file]) return loadingModels[cfg.file].promise;

    let resolveFn, rejectFn;
    const promise = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; });
    loadingModels[cfg.file] = { promise, resolve: resolveFn, reject: rejectFn };

    (async () => {
      const box = $("download-box");
      const textEl = $("download-text");
      const sizeEl = $("download-size");
      const barEl = $("download-bar");
      box.hidden = false;
      textEl.textContent = `Đang tải mô hình ${cfg.label} (chỉ tải lần đầu)…`;
      barEl.style.width = "0%";

      try {
        const res = await fetchWithFallback([
          `${HF_MODELS_BASE}${cfg.file}.gz`,
          `${GH_MODELS_BASE}${cfg.file}.gz`,
        ]);
        const total = Number(res.headers.get("content-length")) || cfg.mb * 1e6;
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.length;
          const pct = Math.min(100, (received / total) * 100);
          barEl.style.width = `${pct.toFixed(1)}%`;
          sizeEl.textContent = `${(received / 1e6).toFixed(1)} / ${(total / 1e6).toFixed(1)} MB`;
        }

        textEl.textContent = `Đang giải nén & nạp mô hình ${cfg.label} vào RAM…`;
        barEl.style.width = "100%";
        const rawBuf = await gunzip(await new Blob(chunks).arrayBuffer());
        worker.postMessage({ type: "model", file: cfg.file, buf: rawBuf }, [rawBuf]);
      } catch (err) {
        box.hidden = true;
        delete loadingModels[cfg.file];
        rejectFn(err);
      }
    })();

    return promise;
  }

  // --- Transcript rendering ---
  const frozenEl = document.createElement("span");
  const openEl = document.createElement("span");
  const tailEl = document.createElement("span");
  tailEl.className = "tail";

  function wordsToHtml(ws, pi) {
    const clickable = pi !== undefined && Boolean(paraSrc[pi]);
    return ws.map((w, i) => {
      if (w.text === "\n" || w.text === "\n\n") return w.text;
      const prefix = i && !w.join ? " " : "";
      if (!clickable || typeof w.start !== "number") return prefix + esc(w.text);
      return `${prefix}<span class="w click" data-t="${w.start.toFixed(2)}" data-p="${pi}">${esc(w.text)}</span>`;
    }).join("");
  }

  function renderFrozen() {
    frozenEl.innerHTML = paras
      .map((p, i) => (p.length ? wordsToHtml(p, i) : null))
      .filter(Boolean)
      .join("\n\n");
  }

  function renderAll() {
    const out = $("transcript-output");
    const hasFrozen = paras.some(p => p.length > 0);
    if (!hasFrozen && !openW.length && !tailW.length) {
      out.innerHTML = `
        <div class="empty-state">
          <p class="empty-title">Chưa có nội dung</p>
          <p class="empty-desc">Bấm <strong>Ghi âm</strong> để nói trực tiếp qua micro, hoặc <strong>kéo thả tệp âm thanh / video</strong> (MP3, WAV, M4A, MP4…) vào khung này.</p>
        </div>
      `;
      updateExportButtons();
      return;
    }
    if (!out.contains(frozenEl)) {
      out.innerHTML = "";
      out.append(frozenEl, openEl, tailEl);
    }
    openEl.innerHTML = (hasFrozen && openW.length && !openW[0].join ? " " : "") + wordsToHtml(openW);
    tailEl.innerHTML = tailW.length
      ? ((hasFrozen || openW.length) && !tailW[0].join ? " " : "") + wordsToHtml(tailW)
      : "";
    out.scrollTop = out.scrollHeight;
    updateExportButtons();
  }

  function startNewPara() {
    if (paras[paras.length - 1].length > 0) {
      paras.push([]);
      paraSrc.push(null);
    }
  }

  function clearAll() {
    clearTimeout(partialTimer);
    if (commitAbort) commitAbort.abort();
    if (partialAbort) partialAbort.abort();
    const player = $("media-player");
    paraSrc.forEach(u => {
      if (u && u.startsWith("blob:") && u !== player.src) URL.revokeObjectURL(u);
    });
    paras = [[]];
    paraSrc = [null];
    openW = [];
    tailW = [];
    recAudio = [];
    committedTransText = "";
    streamingSegmentText = "";
    livePartialTransText = "";
    lastPartialInput = "";
    setTranslateStatus("");
    $("btn-wav").hidden = true;
    $("player-wrap").hidden = true;
    player.pause();
    player.removeAttribute("src");
    setSpeed("");
    renderFrozen();
    renderAll();
    renderTranslation();
  }

  // --- Worker lifecycle ---
  function onWorkerMessage(ev) {
    const m = ev.data;
    if (m.type === "ready") {
      ready = true;
      $("engine-badge").textContent = m.threads > 1 ? `WebAssembly · ${m.threads} luồng` : "WebAssembly · 1 luồng";
      setBusy(false);
      setStatus("Sẵn sàng. Mô hình ngôn ngữ (~35 MB) sẽ tự tải khi bạn ghi âm hoặc chọn tệp lần đầu.");
    } else if (m.type === "loaded") {
      loadedModels[m.file] = true;
      $("download-box").hidden = true;
      if (loadingModels[m.file]) {
        loadingModels[m.file].resolve();
        delete loadingModels[m.file];
      }
    } else if (m.type === "events") {
      let committedChanged = false;
      let partialChanged = false;
      for (const e of m.ev) {
        if (e.type === "commit") {
          paras[paras.length - 1].push(...e.words);
          renderFrozen();
          openW = [];
          tailW = [];
          committedChanged = true;
        } else if (e.type === "replace") {
          const cur = paras[paras.length - 1];
          cur.splice(0, cur.length, ...e.words);
          renderFrozen();
          openW = [];
          tailW = [];
          committedChanged = true;
        } else if (e.type === "partial") {
          openW = e.open || [];
          tailW = e.tail || [];
          partialChanged = true;
        }
      }
      renderAll();
      if (committedChanged) {
        syncCommittedTranslations(false);
      } else if (partialChanged) {
        schedulePartialPreview();
      }
    } else if (m.type === "stopped") {
      clearTimeout(partialTimer);
      if (partialAbort) partialAbort.abort();
      livePartialTransText = "";
      renderTranslation();
      if ($("toggle-translate").checked && getPlainText()) {
        syncCommittedTranslations(false);
      }
    } else if (m.type === "progress") {
      setStatus(`Đang nhận dạng… ${Math.round(m.done * 100)}%`);
    } else if (m.type === "filedone") {
      const speed = m.rtf > 0 ? `${(1 / m.rtf).toFixed(1)}× real-time` : "";
      setSpeed(speed);
      setStatus(`Hoàn tất trong ${m.elapsed.toFixed(2)} giây (tệp dài ${m.totalSec.toFixed(1)} giây).`);
      setBusy(false);
      if ($("toggle-translate").checked && getPlainText()) {
        syncCommittedTranslations(false);
      }
    } else if (m.type === "error") {
      setStatus("Lỗi: " + m.text, true);
      setBusy(false);
    }
  }

  async function boot() {
    syncLangLabels();
    syncTranslateLayout();
    // Warm up Chrome on-device translator check in background
    const initCfg = LANG_CONFIG[$("select-lang").value];
    getLocalTranslator(initCfg.lang, initCfg.targetLang).catch(() => {});

    if (!self.crossOriginIsolated && window.isSecureContext && "serviceWorker" in navigator) {
      try {
        await navigator.serviceWorker.register("sw.js");
        await navigator.serviceWorker.ready;
        const tried = sessionStorage.getItem("tinyasr.coi") === "1";
        sessionStorage.setItem("tinyasr.coi", "1");
        if (!tried) {
          location.reload();
          return;
        }
      } catch (err) {
        console.warn("ServiceWorker:", err);
      }
    }

    setStatus("Đang tải engine WebAssembly (~3 MB)…");
    const [wasm, vad, para, mt] = await Promise.all([
      pickWasm("tinyasr"),
      fetchArrayBuffer(`${GH_MODELS_BASE}silero_vad.onnx.gz`).then(gunzip),
      fetchArrayBuffer(`${GH_MODELS_BASE}tinypar.tpar.gz`).then(gunzip).catch(() => null),
      threads > 1 ? pickWasm("tinyasr-mt").catch(() => null) : null,
    ]);

    const blobUrl = URL.createObjectURL(new Blob([THREADS_SRC, WORKER_SRC], { type: "text/javascript" }));
    worker = new Worker(blobUrl);
    worker.onmessage = onWorkerMessage;
    worker.addEventListener("message", () => URL.revokeObjectURL(blobUrl), { once: true });

    const transfers = [wasm, vad];
    if (para) transfers.push(para);
    if (mt) transfers.push(mt);
    worker.postMessage({ type: "init", wasm, vad, para, mt, threads, helper: HELPER_SRC }, transfers);
  }

  // --- Microphone capture ---
  async function openMic(raw, onChunk) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: raw ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : true,
    });
    const ctx = new AudioContext();
    const workletCode = `
      class Resampler extends AudioWorkletProcessor {
        constructor() { super(); this.r = sampleRate / 16000; this.t = 0; this.p = 0; this.q = 0; this.o = []; }
        process(inputs) {
          const c = inputs[0]?.[0];
          if (!c) return true;
          const r = this.r, n = c.length, x = new Float32Array(n);
          for (let j = 0; j < n; j++) {
            const a = j > 0 ? c[j - 1] : this.p, b = c[j], d = j + 1 < n ? c[j + 1] : c[j];
            x[j] = r >= 2 ? (a + b + d) / 3 : b;
          }
          let t = this.t;
          while (t < n - 1) {
            const k = Math.floor(t), f = t - k, a = k < 0 ? this.q : x[k];
            this.o.push(a + (x[k + 1] - a) * f);
            t += r;
          }
          this.t = t - n; this.p = c[n - 1]; this.q = x[n - 1];
          if (this.o.length >= 640) {
            const o = Float32Array.from(this.o);
            this.o = [];
            this.port.postMessage(o, [o.buffer]);
          }
          return true;
        }
      }
      registerProcessor("resampler", Resampler);
    `;
    const workletUrl = URL.createObjectURL(new Blob([workletCode], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(workletUrl);
    URL.revokeObjectURL(workletUrl);

    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "resampler");
    node.port.onmessage = ev => onChunk(ev.data);
    src.connect(node);
    if (ctx.state === "suspended") await ctx.resume();
    return { stream, ctx };
  }

  function closeMic(m) {
    m.stream.getTracks().forEach(t => t.stop());
    m.ctx.close();
  }

  function encodeWav(chunks) {
    const n = chunks.reduce((acc, c) => acc + c.length, 0);
    const view = new DataView(new ArrayBuffer(44 + 2 * n));
    const writeStr = (off, s) => [...s].forEach((ch, i) => view.setUint8(off + i, ch.charCodeAt(0)));
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + 2 * n, true);
    writeStr(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 16000, true);
    view.setUint32(28, 32000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, 2 * n, true);
    let o = 44;
    for (const c of chunks) {
      for (const v of c) {
        view.setInt16(o, Math.max(-1, Math.min(1, v)) * 32767, true);
        o += 2;
      }
    }
    return new Blob([view], { type: "audio/wav" });
  }

  async function toggleMic() {
    if (recording) {
      stopMic();
      return;
    }
    const langKey = $("select-lang").value;
    const cfg = LANG_CONFIG[langKey];
    setBusy(true);
    setSpeed("");

    try {
      await ensureModel(langKey);
      recAudio = [];
      startNewPara();
      const paraRef = paras[paras.length - 1];
      let peak = 0, heard = 0, rawMode = true;

      const onChunk = chunk => {
        for (const v of chunk) peak = Math.max(peak, Math.abs(v));
        heard += chunk.length;
        if (heard >= 32000 && peak < 0.001 && recording && rawMode) {
          rawMode = false;
          heard = 0;
          closeMic(recording);
          openMic(false, onChunk)
            .then(m => { if (recording) Object.assign(recording, m); else closeMic(m); })
            .catch(err => setStatus("Lỗi micro: " + err.message, true));
        }
        recAudio.push(chunk.slice());
        worker.postMessage({ type: "audio", x: chunk }, [chunk.buffer]);
      };

      const mic = await openMic(true, onChunk);
      worker.postMessage({ type: "start", file: cfg.file, lang: cfg.lang });
      recording = { ...mic, paraRef };
      $("btn-mic").disabled = false;
      $("btn-mic").classList.add("recording");
      $("btn-mic-label").textContent = "Dừng";
      $("btn-clear").disabled = false;
      setStatus(`Đang nghe (${cfg.label})… Hãy nói vào micro.`);
    } catch (err) {
      setBusy(false);
      setStatus("Không thể mở micro hoặc tải mô hình: " + err.message, true);
    }
  }

  function stopMic() {
    const r = recording;
    recording = null;
    closeMic(r);
    worker.postMessage({ type: "stop" });
    $("btn-mic").classList.remove("recording");
    $("btn-mic-label").textContent = "Ghi âm";
    setBusy(false);
    setStatus("Đã dừng ghi âm.");

    const pi = paras.indexOf(r.paraRef);
    if (recAudio.length > 0 && pi >= 0) {
      const wavUrl = URL.createObjectURL(encodeWav(recAudio));
      paraSrc[pi] = wavUrl;
      const player = $("media-player");
      player.src = wavUrl;
      player.dataset.p = String(pi);
      player.style.height = "54px";
      $("player-wrap").hidden = false;
      $("btn-wav").hidden = false;
      renderFrozen();
      renderAll();
    }
  }

  // --- File transcription ---
  async function transcribeFile(file) {
    if (!ready || !file) return;
    if (recording) stopMic();

    clearAll();
    const langKey = $("select-lang").value;
    const cfg = LANG_CONFIG[langKey];

    const url = URL.createObjectURL(file);
    paraSrc[0] = url;
    const player = $("media-player");
    player.src = url;
    player.dataset.p = "0";
    player.style.height = file.type.startsWith("video") ? "" : "54px";
    $("player-wrap").hidden = false;

    setBusy(true);
    try {
      await ensureModel(langKey);
      setStatus(`Đang giải mã âm thanh từ "${file.name}"…`);
      const tmpCtx = new AudioContext();
      const decoded = await tmpCtx.decodeAudioData(await file.arrayBuffer());
      await tmpCtx.close();

      const offCtx = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000);
      const src = offCtx.createBufferSource();
      src.buffer = decoded;
      src.connect(offCtx.destination);
      src.start();
      const pcm = (await offCtx.startRendering()).getChannelData(0).slice();

      setStatus("Đang nhận dạng…");
      worker.postMessage({ type: "file", file: cfg.file, x: pcm, lang: cfg.lang }, [pcm.buffer]);
    } catch (err) {
      setBusy(false);
      setStatus("Không thể xử lý tệp: " + err.message, true);
    }
  }

  // --- Export helpers (Plain text & SRT subtitles) ---
  function getPlainText() {
    const blocks = paras
      .filter(p => p.length > 0)
      .map(p =>
        p.map((w, i) => (w.text === "\n" || w.text === "\n\n" ? w.text : (i && !w.join ? " " : "") + w.text)).join("")
      );
    return blocks.join("\n\n").trim();
  }

  function formatSrtTime(sec) {
    const s = Math.max(0, sec || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = Math.floor(s % 60);
    const ms = Math.round((s - Math.floor(s)) * 1000);
    const pad = (n, l = 2) => String(n).padStart(l, "0");
    return `${pad(h)}:${pad(m)}:${pad(rem)},${pad(ms, 3)}`;
  }

  function buildSrt() {
    const words = paras.flat().filter(w => w.text && w.text !== "\n" && w.text !== "\n\n");
    if (!words.length) return "";

    const cues = [];
    let buf = [];
    let charLen = 0;

    const flush = nextWord => {
      if (!buf.length) return;
      const start = buf[0].start ?? 0;
      const last = buf[buf.length - 1];
      const end =
        typeof last.end === "number" && last.end > start
          ? last.end
          : nextWord && typeof nextWord.start === "number" && nextWord.start > start
            ? Math.min(nextWord.start, start + 4.5)
            : start + 2.0;
      const text = buf.map((w, i) => (i && !w.join ? " " : "") + w.text).join("").trim();
      if (text) cues.push({ start, end, text });
      buf = [];
      charLen = 0;
    };

    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const prev = buf[buf.length - 1];
      const gap = prev && typeof w.start === "number" && typeof prev.start === "number" ? w.start - (prev.end ?? prev.start) : 0;
      if (buf.length > 0 && (gap > 0.8 || buf.length >= 12 || charLen + w.text.length > 58)) {
        flush(w);
      }
      buf.push(w);
      charLen += w.text.length + 1;
      if (/[.!?…]$/.test(w.text) && buf.length >= 4) {
        flush(words[i + 1]);
      }
    }
    flush(null);

    return cues
      .map((c, idx) => `${idx + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}`)
      .join("\n\n") + "\n";
  }

  function downloadBlob(blob, filename) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }

  // --- Event bindings ---
  $("btn-mic").addEventListener("click", toggleMic);
  $("select-lang").addEventListener("change", () => {
    syncLangLabels();
    const cfg = LANG_CONFIG[$("select-lang").value];
    getLocalTranslator(cfg.lang, cfg.targetLang).catch(() => {});
    if ($("toggle-translate").checked && getPlainText()) {
      syncCommittedTranslations(false);
    }
  });
  $("toggle-translate").addEventListener("change", syncTranslateLayout);
  $("btn-retranslate").addEventListener("click", () => syncCommittedTranslations(true));

  $("input-file").addEventListener("change", ev => {
    const file = ev.target.files?.[0];
    if (file) transcribeFile(file);
    ev.target.value = "";
  });

  const dropZone = $("drop-zone");
  ["dragenter", "dragover"].forEach(type => {
    document.addEventListener(type, ev => {
      ev.preventDefault();
      dropZone.classList.add("dragover");
    });
  });
  ["dragleave", "drop"].forEach(type => {
    document.addEventListener(type, ev => {
      ev.preventDefault();
      dropZone.classList.remove("dragover");
    });
  });
  document.addEventListener("drop", ev => {
    const file = ev.dataTransfer?.files?.[0];
    if (file) transcribeFile(file);
  });

  $("transcript-output").addEventListener("click", ev => {
    const w = ev.target.closest(".w.click");
    if (!w) return;
    const player = $("media-player");
    const t = Number(w.dataset.t);
    if (player.dataset.p !== w.dataset.p) {
      player.src = paraSrc[Number(w.dataset.p)];
      player.dataset.p = w.dataset.p;
      $("player-wrap").hidden = false;
      player.addEventListener("loadedmetadata", () => { player.currentTime = t; player.play(); }, { once: true });
    } else {
      player.currentTime = t;
      player.play();
    }
  });

  $("media-player").addEventListener("timeupdate", () => {
    const player = $("media-player");
    const t = player.currentTime;
    let active = null;
    document.querySelectorAll(".w.click").forEach(el => {
      el.classList.remove("now");
      if (el.dataset.p === player.dataset.p && Number(el.dataset.t) <= t) active = el;
    });
    if (active) active.classList.add("now");
  });

  $("btn-copy").addEventListener("click", async () => {
    const text = getPlainText();
    if (!text) return;
    await navigator.clipboard.writeText(text);
    const btn = $("btn-copy");
    btn.textContent = "Đã chép!";
    setTimeout(() => { btn.textContent = "Sao chép"; }, 1400);
  });

  $("btn-copy-trans").addEventListener("click", async () => {
    const text = getFullTranslatedText();
    if (!text) return;
    await navigator.clipboard.writeText(text);
    const btn = $("btn-copy-trans");
    btn.textContent = "Đã chép!";
    setTimeout(() => { btn.textContent = "Sao chép"; }, 1400);
  });

  $("btn-txt").addEventListener("click", () => {
    const text = getPlainText();
    if (text) downloadBlob(new Blob([text], { type: "text/plain;charset=utf-8" }), "tinyasr-transcript.txt");
  });

  $("btn-txt-trans").addEventListener("click", () => {
    const text = getFullTranslatedText();
    if (text) downloadBlob(new Blob([text], { type: "text/plain;charset=utf-8" }), "tinyasr-translation.txt");
  });

  $("btn-srt").addEventListener("click", () => {
    const srt = buildSrt();
    if (srt) downloadBlob(new Blob([srt], { type: "text/plain;charset=utf-8" }), "tinyasr-subtitles.srt");
  });

  $("btn-wav").addEventListener("click", () => {
    if (recAudio.length) downloadBlob(encodeWav(recAudio), "tinyasr-recording.wav");
  });

  $("btn-clear").addEventListener("click", clearAll);

  boot().catch(err => setStatus("Không thể khởi tạo TinyASR: " + err.message, true));
})();
