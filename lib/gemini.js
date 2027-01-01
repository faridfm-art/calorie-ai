import { GoogleGenAI } from "@google/genai";

/* Satu pintu ke Gemini untuk analyze-food dan analyze-day.
   Model utama dipakai dulu. Kalau ditolak karena ramai, atau belum menjawab setelah SLOW_MS,
   model cadangan yang lebih ringan ikut dikirimi. Jawaban pertama yang utuh dipakai. */

export const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash";
const SPARE = process.env.GEMINI_SPARE_MODEL || "gemini-3.5-flash-lite";
const SLOW_MS = Number(process.env.GEMINI_SLOW_MS || 9000);
const LIMIT_MS = Number(process.env.GEMINI_LIMIT_MS || 45000);
const API_KEY = process.env.GEMINI_API_KEY;

export const ai = API_KEY ? new GoogleGenAI({ apiKey: API_KEY }) : null;

const KEY_PROBLEM = /\b401\b|UNAUTHENTICATED|API.?KEY|PERMISSION_DENIED/i;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Urutan percobaan: [model, jeda setelah percobaan sebelumnya gagal]. */
const plan = () => [[MODEL, 0], [SPARE, 0], [MODEL, 1500], [SPARE, 3000]];

async function ask(client, model, request, read, signal) {
  const config = { ...request.config, abortSignal: signal };
  // Menebak kalori tidak butuh berpikir panjang, dan berpikir itulah yang paling lama.
  if (/^gemini-3/.test(model)) config.thinkingConfig = { thinkingLevel: "LOW" };
  const response = await client.models.generateContent({ ...request, model, config });
  return read(response.text);
}

/* read(teks) mengubah jawaban menjadi data, dan melempar error kalau isinya tidak utuh. */
export async function generate(request, read, client = ai, slow = SLOW_MS, limit = LIMIT_MS) {
  const stop = new AbortController();
  const steps = plan();
  let firstError = null;

  try {
    return await new Promise((resolve, reject) => {
      let running = 0;
      let timer = null;
      const over = setTimeout(() => reject(firstError || new Error("504 DEADLINE_EXCEEDED")), limit);
      const end = (fn) => (value) => { clearTimeout(over); clearTimeout(timer); fn(value); };
      const done = end(resolve);
      const fail = end(reject);

      const next = async (afterError) => {
        clearTimeout(timer);
        const step = steps.shift();
        if (!step) return running || fail(firstError);
        running++;
        if (afterError && step[1]) await wait(step[1]);
        if (stop.signal.aborted) return;
        if (steps.length && running < 2) timer = setTimeout(next, slow);
        try {
          done(await ask(client, step[0], request, read, stop.signal));
        } catch (error) {
          running--;
          if (stop.signal.aborted) return;
          firstError ||= error;
          console.error(`GEMINI ${step[0]}:`, String(error?.message || error).slice(0, 300));
          if (KEY_PROBLEM.test(String(error?.message))) return fail(error);
          next(true);
        }
      };
      next(false);
    });
  } finally {
    stop.abort();
  }
}

/* Kalimat untuk pengguna, bukan kode mentah dari Gemini. */
export function errorFor(error) {
  const message = String(error?.message || "");
  if (KEY_PROBLEM.test(message))
    return [401, "Gemini API key tidak valid atau tidak memiliki akses."];
  if (/\b429\b|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(message))
    return [429, "Kuota Gemini tercapai. Coba lagi nanti."];
  if (/\b50[34]\b|UNAVAILABLE|overloaded|high demand|DEADLINE/i.test(message))
    return [503, "Server AI sedang ramai. Coba lagi sebentar lagi."];
  if (/\b404\b|NOT_FOUND/i.test(message))
    return [500, `Model "${MODEL}" tidak tersedia.`];
  return [500, "AI gagal membuat analisis. Coba lagi."];
}
