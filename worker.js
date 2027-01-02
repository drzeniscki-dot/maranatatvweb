// Cloudflare Worker para Maranata TV Web — Upload e gerenciamento no R2 com trava de 9 GB
const SUPABASE_URL = "https://eqmzmjnuunciggewexvl.supabase.co";
const SUPABASE_KEY = "sb_publishable_oUhLTCUTncsKK9sFgFsutQ_OantfTw1";

// Trava rígida em 9,00 GB (decimal = 9.000.000.000 bytes) para ficar com folga abaixo dos 10 GB grátis do R2
const MAX_BUCKET_BYTES = 9_000_000_000;
const MAX_FILE_BYTES = 2_000_000_000; // 2 GB por arquivo
const SINGLE_UPLOAD_MAX = 10 * 1024 * 1024; // 10 MB para envio em 1 parte; acima disso usa multipart
const ALLOWED_FOLDERS = new Set(["vinhetas", "autodj", "radio"]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function fmtGB(bytes) {
  return (bytes / 1_000_000_000).toFixed(2).replace(".", ",") + " GB";
}

function sanitizeKeySegment(name) {
  return String(name || "video")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80) || "video";
}

function isValidKey(key) {
  if (!key || typeof key !== "string") return false;
  if (key.includes("..") || key.startsWith("/")) return false;
  const parts = key.split("/");
  return parts.length === 2 && ALLOWED_FOLDERS.has(parts[0]) && parts[1].length > 0;
}

async function verifyAdmin(request) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  if (!token) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) return null;
    const user = await res.json();
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}

async function listAllObjects(bucket) {
  const files = [];
  let totalBytes = 0;
  let cursor;
  do {
    const page = await bucket.list({ cursor, limit: 1000, include: ["httpMetadata", "customMetadata"] });
    for (const obj of page.objects || []) {
      totalBytes += obj.size || 0;
      files.push(obj);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  files.sort((a, b) => new Date(b.uploaded || 0) - new Date(a.uploaded || 0));
  return { files, totalBytes };
}

function parseRange(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith("bytes=")) return null;
  const spec = rangeHeader.slice(6).split(",")[0].trim();
  const [startStr, endStr] = spec.split("-");
  let start, end;
  if (startStr === "") {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? totalSize - 1 : Number(endStr);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return null;
  }
  end = Math.min(end, totalSize - 1);
  return { offset: start, length: end - start + 1, start, end };
}

async function handleMediaRequest(request, env, pathname) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }
  const key = decodeURIComponent(pathname.slice("/media/".length));
  if (!isValidKey(key)) return new Response("Not Found", { status: 404 });

  if (request.method === "HEAD") {
    const head = await env.MEDIA_BUCKET.head(key);
    if (!head) return new Response("Not Found", { status: 404 });
    const headers = new Headers();
    head.writeHttpMetadata(headers);
    headers.set("Content-Length", String(head.size));
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("Access-Control-Allow-Origin", "*");
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) {
    const head = await env.MEDIA_BUCKET.head(key);
    if (!head) return new Response("Not Found", { status: 404 });
    const range = parseRange(rangeHeader, head.size);
    if (!range) {
      return new Response("Requested Range Not Satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${head.size}` },
      });
    }
    const obj = await env.MEDIA_BUCKET.get(key, {
      range: { offset: range.offset, length: range.length },
    });
    if (!obj) return new Response("Not Found", { status: 404 });
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${head.size}`);
    headers.set("Content-Length", String(range.length));
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("Access-Control-Allow-Origin", "*");
    return new Response(obj.body, { status: 206, headers });
  }

  const obj = await env.MEDIA_BUCKET.get(key);
  if (!obj) return new Response("Not Found", { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("Content-Length", String(obj.size));
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(obj.body, { status: 200, headers });
}


// =========================================================================
// ROBÔ DE NOTÍCIAS AUTOMÁTICAS (BAGÉ/RS + MUNDO CRISTÃO) — /api/news-auto
// =========================================================================
const NEWS_FEEDS = [
  { name: "Folha do Sul Bagé", tag: "Bagé • RS", url: "https://www.jornalfolhadosul.com.br/rss", max: 4, fetchOg: true },
  { name: "G1 Rio Grande do Sul", tag: "Rio Grande do Sul", url: "https://g1.globo.com/rss/g1/rs/rio-grande-do-sul/", max: 4, fetchOg: false },
  { name: "Comunhão", tag: "Mundo Cristão", url: "https://comunhao.com.br/feed/", max: 4, fetchOg: false },
  { name: "Gospel Prime", tag: "Mundo Cristão", url: "https://www.gospelprime.com.br/feed/", max: 4, fetchOg: false },
  { name: "Pleno News", tag: "Mundo Cristão", url: "https://pleno.news/feed", max: 4, fetchOg: false },
];

const NEWS_BLOCK_RE = /\b(homic[íi]d|assassin|estupr|bala perdida|esquartej|suic[íi]d|tr[áa]fico de drogas|cad[áa]ver|chacina|feminic[íi]d|pedofil|abuso sexual|latroc[íi]n|tiroteio|morto a tiros|morta a tiros|executado a tiros|decapitad|morte de beb[êe]|viol[êe]ncia sexual|pornograf)\w*/i;

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function stripHtmlTags(str) {
  return decodeXmlEntities(str)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return m ? m[1] : "";
}

function extractImageFromItem(block) {
  const patterns = [
    /<media:content[^>]+url=["']([^"']+)["']/i,
    /<media:thumbnail[^>]+url=["']([^"']+)["']/i,
    /<enclosure[^>]+type=["']image\/[^"']+["'][^>]+url=["']([^"']+)["']/i,
    /<enclosure[^>]+url=["']([^"']+\.(?:jpg|jpeg|png|webp)[^"']*)["']/i,
    /<img[^>]+src=["']([^"']+)["']/i,
  ];
  const decoded = decodeXmlEntities(block);
  for (const re of patterns) {
    const m = block.match(re) || decoded.match(re);
    if (m && /^https:\/\//i.test(m[1]) && !/pixel|tracker|gravatar|1x1/i.test(m[1])) {
      return m[1].replace(/&amp;/g, "&");
    }
  }
  return "";
}

async function fetchOgImage(articleUrl) {
  if (!articleUrl || !/^https:\/\//i.test(articleUrl)) return "";
  try {
    const ctrl = new AbortController();
    const tm = setTimeout(() => ctrl.abort(), 3000);
    const res = await fetch(articleUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; MaranataTVBot/1.0)" },
      signal: ctrl.signal,
      redirect: "follow",
    });
    clearTimeout(tm);
    if (!res.ok) return "";
    const html = (await res.text()).slice(0, 35000);
    const m =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ||
      html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i);
    if (m && /^https:\/\//i.test(m[1])) return m[1].replace(/&amp;/g, "&");
  } catch {}
  return "";
}

function fmtNewsDatePtBr(pubDateStr) {
  const ts = Date.parse(pubDateStr || "");
  if (!Number.isFinite(ts)) return { ts: Date.now(), label: "Hoje" };
  try {
    const label = new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ts));
    return { ts, label };
  } catch {
    return { ts, label: "Recente" };
  }
}

async function fetchSingleFeed(feed) {
  try {
    const ctrl = new AbortController();
    const tm = setTimeout(() => ctrl.abort(), 6500);
    const res = await fetch(feed.url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; MaranataTVBot/1.0)" },
      signal: ctrl.signal,
      redirect: "follow",
    });
    clearTimeout(tm);
    if (!res.ok) return [];
    const xml = await res.text();
    const rawItems = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
    const out = [];
    let ogLookups = 0;

    for (const block of rawItems) {
      if (out.length >= feed.max) break;
      const title = stripHtmlTags(extractTag(block, "title")).slice(0, 160);
      const link = stripHtmlTags(extractTag(block, "link"));
      if (!title || !/^https?:\/\//i.test(link)) continue;
      if (NEWS_BLOCK_RE.test(title)) continue;

      const rawDesc = extractTag(block, "description");
      const rawEncoded = extractTag(block, "content:encoded");
      const stripPromo = s => s.replace(/📲?\s*Acesse o canal do g1[^.!?\n]*/gi, "").replace(/Leia mais.*$/i, "").replace(/The post .* appeared first on .*$/i, "").replace(/\s+/g, " ").trim();
      const cleanDesc = stripPromo(stripHtmlTags(rawDesc));
      const cleanFull = stripPromo(stripHtmlTags(rawEncoded || rawDesc));
      if (NEWS_BLOCK_RE.test(cleanDesc.slice(0, 260))) continue;

      let image = extractImageFromItem(block);
      if (!image && feed.fetchOg && ogLookups < 3) {
        ogLookups++;
        image = await fetchOgImage(link);
      }

      const { ts, label } = fmtNewsDatePtBr(extractTag(block, "pubDate"));
      const summary = (cleanDesc || title).slice(0, 220) + (cleanDesc.length > 220 ? "…" : "");
      const bodyText = (cleanFull && cleanFull.length > cleanDesc.length ? cleanFull : cleanDesc || title).slice(0, 900);
      const content = bodyText + (bodyText.length >= 900 ? "…" : "") + `\n\nFonte: ${feed.name}`;

      // Deterministic safe ID
      let hash = 0;
      for (let i = 0; i < link.length; i++) hash = ((hash << 5) - hash + link.charCodeAt(i)) | 0;
      const id = "auto_" + Math.abs(hash).toString(36);

      out.push({
        id,
        title,
        tag: feed.tag,
        summary,
        content,
        image,
        url: link.replace(/^http:\/\//i, "https://"),
        source: feed.name,
        date: label,
        _ts: ts,
        auto: true,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function maybeRewriteWithGemini(items, apiKey) {
  const key = String(apiKey || "").trim();
  if (!key || !items.length) return { count: 0, status: key ? "empty" : "no_key", model: "" };
  const sample = items.slice(0, 8).map((it, idx) => ({
    idx,
    title: it.title,
    source: it.source,
    text: (it.content || it.summary || "").slice(0, 480),
  }));
  const prompt =
    "Você é redator da Maranata TV Web (TV cristã comunitária de Bagé, RS). " +
    "Para cada notícia no JSON abaixo, redija uma nota jornalística própria, clara, respeitosa e objetiva em português do Brasil (2 parágrafos curtos separados por \\n\\n, entre 220 e 450 caracteres no total), sem inventar fatos e sem incluir links ou convites de WhatsApp. " +
    "Retorne SOMENTE um array JSON com objetos {idx, content}.\n\n" +
    JSON.stringify(sample);

  const models = ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-helium"];
  let lastStatus = "err";
  for (const model of models) {
    try {
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 14000);
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          signal: ctrl.signal,
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              responseMimeType: "application/json",
              temperature: 0.3,
            },
          }),
        }
      );
      clearTimeout(tm);
      if (!res.ok) {
        lastStatus = `${model}:http_${res.status}`;
        continue;
      }
      const data = await res.json();
      const rawText = (data?.candidates?.[0]?.content?.parts?.[0]?.text || "").replace(/^```json\s*|```$/gi, "").trim();
      const parsed = JSON.parse(rawText);
      let count = 0;
      if (Array.isArray(parsed)) {
        for (const row of parsed) {
          if (typeof row?.idx === "number" && typeof row?.content === "string" && items[row.idx]) {
            items[row.idx].content = row.content.trim() + `\n\nRedação Maranata • Fonte: ${items[row.idx].source}`;
            count++;
          }
        }
      }
      if (count > 0) return { count, status: "ok", model };
      lastStatus = `${model}:empty_parse`;
    } catch (e) {
      lastStatus = `${model}:${e?.name === "AbortError" ? "timeout" : "err"}`;
    }
  }
  return { count: 0, status: lastStatus, model: "" };
}

async function buildAutoNewsPayload(env) {
  const lists = await Promise.all(NEWS_FEEDS.map(fetchSingleFeed));
  const merged = lists.flat().sort((a, b) => (b._ts || 0) - (a._ts || 0));
  const seen = new Set();
  const deduped = [];
  for (const item of merged) {
    const norm = item.title.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 48);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    deduped.push(item);
    if (deduped.length >= 16) break;
  }
  const ai = await maybeRewriteWithGemini(deduped, env?.GEMINI_API_KEY);
  const cleanItems = deduped.map(({ _ts, ...rest }) => rest);
  return {
    ok: true,
    aiStatus: ai.status,
    aiModel: ai.model,
    aiRewritten: ai.count,
    updatedAt: new Date().toISOString(),
    items: cleanItems,
  };
}

async function handleAutoNews(request, env, ctx) {
  const cache = caches.default;
  const cacheKey = new Request("https://maranatatvweb.internal/api/news-auto-v1", { method: "GET" });
  const forceRefresh = new URL(request.url).searchParams.get("refresh") === "1";

  if (!forceRefresh) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }

  const payload = await buildAutoNewsPayload(env);
  const resp = new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=1800",
      "Access-Control-Allow-Origin": "*",
    },
  });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  } else {
    await cache.put(cacheKey, resp.clone());
  }
  return resp;
}


// ==================== RÁDIO MARANATA: BOLETIM DE NOTÍCIAS COM VOZ REALISTA (GEMINI TTS) ====================
const RADIO_BULLETIN_KEY = "radio/boletim-atual.wav";
const RADIO_BULLETIN_TTL_MS = 2 * 60 * 60 * 1000; // 2 horas

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function ensureWavHeader(bytes, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && // RIFF
    bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45   // WAVE
  ) {
    return bytes;
  }
  const dataSize = bytes.length;
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const writeStr = (off, str) => { for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i)); };
  writeStr(0, "RIFF");
  v.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * (bitsPerSample / 8), true);
  v.setUint16(32, channels * (bitsPerSample / 8), true);
  v.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  v.setUint32(40, dataSize, true);
  const out = new Uint8Array(44 + dataSize);
  out.set(new Uint8Array(header), 0);
  out.set(bytes, 44);
  return out;
}

function buildRadioBulletinScript(items) {
  const list = Array.isArray(items) ? items : [];
  const rs = list.filter(n => /bag[ée]|rio grande/i.test(n.tag || ""));
  const cristao = list.filter(n => /crist/i.test(n.tag || ""));
  const picked = [];
  const usedIds = new Set();
  const addItem = (it) => {
    if (!it || usedIds.has(it.id) || picked.length >= 3) return;
    usedIds.add(it.id);
    picked.push(it);
  };
  if (rs[0]) addItem(rs[0]);
  if (cristao[0]) addItem(cristao[0]);
  if (rs[1]) addItem(rs[1]);
  for (const it of list) addItem(it);

  const cleanSentence = (s) =>
    String(s || "")
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/Redação Maranata\s*•\s*Fonte:.*$/i, "")
      .replace(/Fonte:.*$/i, "")
      .replace(/\s+/g, " ")
      .trim();

  if (!picked.length) {
    return {
      script: "Boletim Maranata Notícias! Acompanhe nossa programação 24 horas com louvores, palavra e informação a serviço da comunidade de Bagé e de todo o Rio Grande do Sul. Você ouve a Rádio Maranata Web!",
      headlines: [],
    };
  }

  const parts = ["Boletim Maranata Notícias! Confira os principais destaques desta hora."];
  const labels = ["Primeiro destaque:", "Também em destaque:", "E para encerrar:"];
  picked.forEach((it, idx) => {
    const title = cleanSentence(it.title).replace(/[.!?]+$/, "");
    const firstPara = cleanSentence((it.content || it.summary || "").split(/\n+/)[0]).slice(0, 175);
    const body = firstPara && firstPara.toLowerCase().slice(0, 28) !== title.toLowerCase().slice(0, 28)
      ? `${title}. ${firstPara}`
      : title;
    parts.push(`${labels[idx] || "Destaque:"} ${body.replace(/[.!?]+$/, "")}.`);
  });
  parts.push("Você ouve a Rádio Maranata Web, de Bagé para o mundo!");

  return {
    script: parts.join(" "),
    headlines: picked.map(it => it.title),
  };
}

async function synthesizeGeminiTts(script, apiKey) {
  const key = String(apiKey || "").trim();
  if (!key) return { ok: false, status: "no_key" };

  const models = ["gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"];
  let lastStatus = "err";

  for (const model of models) {
    const variants = [
      {
        contents: [{
          role: "user",
          parts: [{
            text: script,
            speechMetadata: {
              style: "Locutor de rádio jornalístico brasileiro, voz masculina clara, calorosa, natural e bem ritmada"
            }
          }]
        }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Orus" } }
          }
        }
      },
      {
        contents: [{ role: "user", parts: [{ text: script }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Orus" } }
          }
        }
      }
    ];

    for (const bodyObj of variants) {
      try {
        const ctrl = new AbortController();
        const tm = setTimeout(() => ctrl.abort(), 24000);
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            signal: ctrl.signal,
            body: JSON.stringify(bodyObj),
          }
        );
        clearTimeout(tm);
        if (!res.ok) {
          lastStatus = `${model}:http_${res.status}`;
          if (res.status === 400) continue; // tenta schema alternativo
          break;
        }
        const data = await res.json();
        const parts = data?.candidates?.[0]?.content?.parts || [];
        const audioPart = parts.find(p => p?.inlineData?.data);
        if (!audioPart) {
          lastStatus = `${model}:no_audio`;
          continue;
        }
        const rawBytes = base64ToUint8Array(audioPart.inlineData.data);
        const mime = String(audioPart.inlineData.mimeType || "audio/wav");
        let sampleRate = 24000;
        const rateMatch = mime.match(/rate=(\d+)/i);
        if (rateMatch) sampleRate = Number(rateMatch[1]) || 24000;
        const wavBytes = ensureWavHeader(rawBytes, sampleRate, 1, 16);
        return { ok: true, bytes: wavBytes, model, status: "ok" };
      } catch (e) {
        lastStatus = `${model}:${e?.name === "AbortError" ? "timeout" : "err"}`;
        break;
      }
    }
  }
  return { ok: false, status: lastStatus };
}

async function generateAndStoreRadioBulletin(env, newsItems, force = false) {
  if (!env?.MEDIA_BUCKET) return { ok: false, status: "no_r2" };
  try {
    if (!force) {
      const existing = await env.MEDIA_BUCKET.head(RADIO_BULLETIN_KEY);
      if (existing?.uploaded && (Date.now() - existing.uploaded.getTime()) < RADIO_BULLETIN_TTL_MS) {
        let headlines = [];
        try { headlines = JSON.parse(existing.customMetadata?.headlines || "[]"); } catch {}
        return {
          ok: true,
          cached: true,
          status: "cached",
          model: existing.customMetadata?.model || "",
          updatedAt: existing.customMetadata?.updatedAt || existing.uploaded.toISOString(),
          headlines,
        };
      }
    }
  } catch {}

  let items = Array.isArray(newsItems) && newsItems.length ? newsItems : [];
  if (!items.length) {
    const payload = await buildAutoNewsPayload(env);
    items = payload.items || [];
  }

  const { script, headlines } = buildRadioBulletinScript(items);
  const tts = await synthesizeGeminiTts(script, env?.GEMINI_API_KEY);
  if (!tts.ok) {
    return { ok: false, status: tts.status, headlines };
  }

  const updatedAt = new Date().toISOString();
  await env.MEDIA_BUCKET.put(RADIO_BULLETIN_KEY, tts.bytes, {
    httpMetadata: {
      contentType: "audio/wav",
      cacheControl: "public, max-age=300",
    },
    customMetadata: {
      updatedAt,
      model: tts.model,
      headlines: JSON.stringify(headlines).slice(0, 900),
    },
  });

  return {
    ok: true,
    cached: false,
    status: "ok",
    model: tts.model,
    updatedAt,
    bytes: tts.bytes.length,
    headlines,
  };
}

async function handleRadioBulletinAudio(request, env) {
  if (!env?.MEDIA_BUCKET) return new Response("R2 indisponível.", { status: 503 });
  let head = await env.MEDIA_BUCKET.head(RADIO_BULLETIN_KEY);
  const isStale = !head || !head.uploaded || (Date.now() - head.uploaded.getTime()) >= RADIO_BULLETIN_TTL_MS;
  if (isStale) {
    await generateAndStoreRadioBulletin(env, null, false);
    head = await env.MEDIA_BUCKET.head(RADIO_BULLETIN_KEY);
  }
  if (!head) {
    return new Response("Boletim de áudio ainda não disponível.", { status: 404 });
  }
  return handleMediaRequest(request, env, `/media/${RADIO_BULLETIN_KEY}`);
}

async function handleRadioBulletinInfo(env) {
  if (!env?.MEDIA_BUCKET) return json({ ok: false, available: false, status: "no_r2" });
  const head = await env.MEDIA_BUCKET.head(RADIO_BULLETIN_KEY);
  if (!head) return json({ ok: true, available: false, status: "not_generated", headlines: [] });
  let headlines = [];
  try { headlines = JSON.parse(head.customMetadata?.headlines || "[]"); } catch {}
  return json({
    ok: true,
    available: true,
    status: "ok",
    model: head.customMetadata?.model || "",
    updatedAt: head.customMetadata?.updatedAt || (head.uploaded ? head.uploaded.toISOString() : ""),
    size: head.size || 0,
    headlines,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    // 1. Streaming público de vídeos do R2
    if (pathname.startsWith("/media/")) {
      if (!env.MEDIA_BUCKET) {
        return new Response("Bucket R2 não configurado.", { status: 503 });
      }
      return handleMediaRequest(request, env, pathname);
    }

    // 1.5. API pública de notícias automáticas (Bagé/RS + Mundo Cristão)
    if (pathname === "/api/news-auto" && request.method === "GET") {
      return handleAutoNews(request, env, ctx);
    }

    // 1.6. Rádio Maranata: Boletim de notícias em voz realista (Gemini TTS salvo no R2)
    if (pathname === "/api/radio-bulletin" && (request.method === "GET" || request.method === "HEAD")) {
      return handleRadioBulletinAudio(request, env);
    }
    if (pathname === "/api/radio-bulletin-info" && request.method === "GET") {
      return handleRadioBulletinInfo(env);
    }
    if (pathname === "/api/radio-bulletin/refresh" && request.method === "POST") {
      const user = await verifyAdmin(request);
      if (!user) return json({ error: "Faça login no Painel Admin para atualizar o boletim." }, 401);
      const res = await generateAndStoreRadioBulletin(env, null, true);
      return json(res, res.ok ? 200 : 502);
    }

    // 2. API de gerenciamento e upload R2 (protegida por login admin do Supabase)
    if (pathname.startsWith("/api/r2/")) {
      if (!env.MEDIA_BUCKET) {
        return json({ error: "Bucket R2 'maranata-midia' ainda não está conectado." }, 503);
      }
      const user = await verifyAdmin(request);
      if (!user) {
        return json({ error: "Sessão expirada ou sem permissão. Entre novamente no Painel Admin." }, 401);
      }

      if (pathname === "/api/r2/list" && request.method === "GET") {
        const { files, totalBytes } = await listAllObjects(env.MEDIA_BUCKET);
        const remainingBytes = Math.max(0, MAX_BUCKET_BYTES - totalBytes);
        return json({
          ok: true,
          usedBytes: totalBytes,
          limitBytes: MAX_BUCKET_BYTES,
          remainingBytes,
          percent: Math.min(100, Number(((totalBytes / MAX_BUCKET_BYTES) * 100).toFixed(1))),
          files: files.map((f) => ({
            key: f.key,
            folder: f.key.split("/")[0] || "",
            name: f.customMetadata?.originalName || f.key.split("/").slice(1).join("/"),
            size: f.size,
            uploaded: f.uploaded,
            url: `${url.origin}/media/${encodeURIComponent(f.key).replace(/%2F/g, "/")}`,
          })),
        });
      }

      if (pathname === "/api/r2/upload-start" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const folder = ALLOWED_FOLDERS.has(body.folder) ? body.folder : "autodj";
        const size = Number(body.size) || 0;
        const contentType = String(body.contentType || "video/mp4");
        const originalName = String(body.filename || "video.mp4").slice(0, 140);

        if (size <= 0) return json({ error: "Arquivo vazio ou inválido." }, 400);
        if (size > MAX_FILE_BYTES) {
          return json({ error: "Arquivo maior que 2 GB. Comprima ou divida o vídeo antes de enviar." }, 413);
        }

        const { totalBytes } = await listAllObjects(env.MEDIA_BUCKET);
        if (totalBytes + size > MAX_BUCKET_BYTES) {
          const livre = Math.max(0, MAX_BUCKET_BYTES - totalBytes);
          return json(
            {
              error: `Trava de 9 GB atingida! Usado: ${fmtGB(totalBytes)} (livre: ${fmtGB(livre)}). Apague vídeos antigos na aba "Biblioteca R2" para liberar espaço.`,
              code: "QUOTA_EXCEEDED",
              usedBytes: totalBytes,
              limitBytes: MAX_BUCKET_BYTES,
            },
            413
          );
        }

        const extMatch = originalName.match(/\.([a-zA-Z0-9]{2,5})$/);
        const ext = (extMatch ? extMatch[1].toLowerCase() : "mp4").replace(/[^a-z0-9]/g, "") || "mp4";
        const base = sanitizeKeySegment(originalName.replace(/\.[^.]+$/, ""));
        const key = `${folder}/${Date.now()}-${base}.${ext}`;
        const publicUrl = `${url.origin}/media/${encodeURIComponent(key).replace(/%2F/g, "/")}`;

        if (size <= SINGLE_UPLOAD_MAX) {
          return json({ ok: true, mode: "single", key, url: publicUrl });
        }

        const mp = await env.MEDIA_BUCKET.createMultipartUpload(key, {
          httpMetadata: {
            contentType,
            cacheControl: "public, max-age=31536000, immutable",
          },
          customMetadata: { originalName },
        });
        return json({ ok: true, mode: "multipart", key, uploadId: mp.uploadId, url: publicUrl });
      }

      if (pathname === "/api/r2/upload-single" && request.method === "PUT") {
        const key = url.searchParams.get("key") || "";
        const originalName = url.searchParams.get("name") || key.split("/").pop() || "video.mp4";
        if (!isValidKey(key)) return json({ error: "Chave inválida." }, 400);

        const len = Number(request.headers.get("Content-Length") || 0);
        if (len > SINGLE_UPLOAD_MAX + 1024 * 1024) {
          return json({ error: "Use upload em partes para arquivos acima de 10 MB." }, 413);
        }
        const { totalBytes } = await listAllObjects(env.MEDIA_BUCKET);
        if (totalBytes + len > MAX_BUCKET_BYTES) {
          return json({ error: "Trava de 9 GB atingida! Apague vídeos antigos na aba Biblioteca R2." }, 413);
        }

        await env.MEDIA_BUCKET.put(key, request.body, {
          httpMetadata: {
            contentType: request.headers.get("Content-Type") || "video/mp4",
            cacheControl: "public, max-age=31536000, immutable",
          },
          customMetadata: { originalName: originalName.slice(0, 140) },
        });
        const publicUrl = `${url.origin}/media/${encodeURIComponent(key).replace(/%2F/g, "/")}`;
        return json({ ok: true, key, url: publicUrl });
      }

      if (pathname === "/api/r2/upload-part" && request.method === "PUT") {
        const key = url.searchParams.get("key") || "";
        const uploadId = url.searchParams.get("uploadId") || "";
        const partNumber = Number(url.searchParams.get("partNumber") || 0);
        if (!isValidKey(key) || !uploadId || partNumber < 1 || partNumber > 10000) {
          return json({ error: "Parâmetros de parte inválidos." }, 400);
        }
        const mp = env.MEDIA_BUCKET.resumeMultipartUpload(key, uploadId);
        const uploaded = await mp.uploadPart(partNumber, request.body);
        return json({ ok: true, partNumber: uploaded.partNumber, etag: uploaded.etag });
      }

      if (pathname === "/api/r2/upload-complete" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const { key, uploadId, parts } = body;
        if (!isValidKey(key) || !uploadId || !Array.isArray(parts) || parts.length === 0) {
          return json({ error: "Dados de conclusão inválidos." }, 400);
        }
        const mp = env.MEDIA_BUCKET.resumeMultipartUpload(key, uploadId);
        await mp.complete(parts);
        const publicUrl = `${url.origin}/media/${encodeURIComponent(key).replace(/%2F/g, "/")}`;
        return json({ ok: true, key, url: publicUrl });
      }

      if (pathname === "/api/r2/upload-abort" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const { key, uploadId } = body;
        if (isValidKey(key) && uploadId) {
          try {
            await env.MEDIA_BUCKET.resumeMultipartUpload(key, uploadId).abort();
          } catch {}
        }
        return json({ ok: true });
      }

      if (pathname === "/api/r2/delete" && request.method === "DELETE") {
        const key = url.searchParams.get("key") || "";
        if (!isValidKey(key)) return json({ error: "Arquivo inválido." }, 400);
        await env.MEDIA_BUCKET.delete(key);
        const { totalBytes } = await listAllObjects(env.MEDIA_BUCKET);
        return json({
          ok: true,
          deleted: key,
          usedBytes: totalBytes,
          limitBytes: MAX_BUCKET_BYTES,
          remainingBytes: Math.max(0, MAX_BUCKET_BYTES - totalBytes),
          percent: Math.min(100, Number(((totalBytes / MAX_BUCKET_BYTES) * 100).toFixed(1))),
        });
      }

      return json({ error: "Rota não encontrada." }, 404);
    }

    // 3. Demais arquivos estáticos do site (index.html, config.js, supabase.js, logo.png)
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const req = new Request("https://maranatatvweb.internal/api/news-auto?refresh=1");
      const resp = await handleAutoNews(req, env, ctx);
      try {
        const data = await resp.clone().json();
        await generateAndStoreRadioBulletin(env, data?.items || [], true);
      } catch {
        await generateAndStoreRadioBulletin(env, null, true);
      }
    })());
  },
};
