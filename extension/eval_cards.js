// Проверка помощника на эталонных карточках: тот же запрос, что в боковой панели (card.js, rules.js), ответ
// модели сверяется с правильным решением (какой атрибут отклонить и по какой резолюции).
//   node extension/eval_cards.js knowledge/_rules-ozon.json tests/fixtures/moderation_cards.json [модель]
// Ключ — из переменной OPENROUTER_API_KEY (или GEMINI_API_KEY с EVAL_PROVIDER=gemini). Фото в эталонных
// карточках нет — проверяется чтение текста карточки и выбор пункта правил. EVAL_BUDGET — потолок в долларах.
const fs = require('fs');
const { RulesBook } = require('./rules.js');
const C = require('./card.js');

const norm = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[«»"'.,:;!?()]/g, ' ')
  .replace(/\s+/g, ' ').trim();
const similar = (a, b) => {
  const x = norm(a); const y = norm(b);
  return Boolean(x && y && (x.includes(y) || (y.includes(x) && x.length > 10)));
};

// верно ли решена карточка: каждое ожидаемое отклонение найдено с той же резолюцией, лишних отклонений нет
function score(item, verdicts) {
  const list = (verdicts && verdicts.list) || [];
  const rejected = list.filter((v) => v.decision === 'отклонить');
  const expected = item.expect.reject;
  const found = expected.map((e) => rejected.find((v) => (item.expect.any_attribute || norm(v.attribute) === norm(e.attribute))
    && similar(v.resolution, e.resolution)));
  const extra = rejected.filter((v) => !found.includes(v));
  const ruleNamed = expected.every((e, i) => found[i] && norm(`${found[i].section} ${found[i].reason}`).includes(norm(e.rule)));
  return { ok: found.every(Boolean) && !extra.length, found: found.filter(Boolean).length, extra, ruleNamed };
}

// POST без предела ожидания соединения: fetch в Node обрывает соединение через 10 с (UND_ERR_CONNECT_TIMEOUT),
// а до OpenRouter соединение бывает дольше; браузер ждёт дольше — расширению это не мешает
function request(url, data, headers) {
  const lib = url.startsWith('https:') ? require('https') : require('http');
  return new Promise((resolve, reject) => {
    // family 4: у пользователя путь по IPv6 до OpenRouter не работает (соединение висит), curl и браузер идут по IPv4
    const req = lib.request(url, { method: 'POST', family: 4, headers: { ...headers, 'Content-Length': Buffer.byteLength(data) } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, ok: res.statusCode < 300, text: async () => text,
                    json: async () => JSON.parse(text) });
        });
      });
    req.setTimeout(120000, () => req.destroy(new Error('нет ответа 120 с')));
    req.on('error', reject);
    req.end(data);
  });
}

// фото карточки — как в панели (cardPhotos): проверяемые атрибуты без видео, у «Изменено» — новое и старое.
// Адрес ir.ozone.ru — скачать (wc1000, как в панели), иначе — файл рядом с файлом карточек
function cardPhotos(card) {
  const photos = [];
  for (const a of card.attributes) {
    if (!a.checkable || a.video) continue;
    a.images.forEach((src, i) => {
      const label = a.changed && a.images.length === 2 ? (i === 0 ? ' (новое)' : ' (старое)') : '';
      photos.push({ src, label: `«${a.title}»${label}` });
    });
  }
  return photos;
}

// размер фото: EVAL_PHOTO_SIZE (как настройка панели) — ozone.ru отдаёт уменьшенную копию по адресу …/wc700/…,
// локальные фото — из папки <папка>_<размер> (заранее уменьшенные копии), если она есть
const PHOTO_SIZE = Number(process.env.EVAL_PHOTO_SIZE || 1000);

function download(url) {
  const wc = url.replace(/^(https:\/\/ir[^/]*\.ozone\.ru\/s3\/[^/]+\/)(?!wc\d+\/)([^/?#]+\.(?:jpe?g|png|webp))$/i, `$1wc${PHOTO_SIZE}/$2`);
  return new Promise((resolve, reject) => {
    require('https').get(wc, { family: 4, timeout: 60000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => (res.statusCode === 200 ? resolve(Buffer.concat(chunks)) : reject(new Error('фото ' + res.statusCode))));
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('фото: нет ответа')); });
  });
}

async function photoData(src, baseDir) {
  const path = require('path');
  let local = path.resolve(baseDir, src);
  const small = path.join(path.dirname(local) + '_' + PHOTO_SIZE, path.basename(local));
  if (PHOTO_SIZE < 1000 && fs.existsSync(small)) local = small;
  const data = /^https?:/.test(src) ? await download(src) : fs.readFileSync(local);
  const ext = (src.match(/\.(png|webp|jpe?g)(?:$|\?)/i) || [, 'jpeg'])[1].toLowerCase().replace('jpg', 'jpeg');
  return `data:image/${ext};base64,${data.toString('base64')}`;
}

async function ask(item, book, resolutions, opts) {
  const photos = cardPhotos(item.card);
  const facts = C.scanCard(item.card, book);
  const text = book.excerpts(C.cardQuery(item.card, null), opts.budget, C.excerptSkip(item.card), C.excerptPin(item.card)) + '\n\n'
    + C.cardText(item.card, photos, resolutions, null) + C.factsText(facts);
  const content = [{ type: 'text', text }];
  const invContent = [{ type: 'text', text: C.invIntro(item.card) }];
  for (const [i, p] of photos.entries()) {
    const url = await photoData(p.src, opts.baseDir).catch(() => null);
    for (const c of [content, invContent]) {
      c.push({ type: 'text', text: `ФОТО ${i + 1} — ${p.label}` + (url ? '' : ' (не загрузилось)') });
      if (url) c.push({ type: 'image_url', image_url: { url } });
    }
  }
  const body = { model: opts.model, temperature: 0, max_tokens: 6000, response_format: { type: 'json_object' },
                 messages: [{ role: 'system', content: C.CARD_PROMPT }, { role: 'user', content }] };
  if (opts.provider === 'openrouter') {
    body.usage = { include: true };
    body.reasoning = { effort: process.env.EVAL_REASONING || 'minimal' };   // как в панели; low — модель «думает»
  }
  // связь с сервисом рвётся («fetch failed», 5xx) — повторить, с паузой 2, 4, 8 с
  const post = async (b = body) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await request(opts.url, JSON.stringify(b),
          { 'Content-Type': 'application/json', Authorization: 'Bearer ' + opts.keys[opts.keyIndex] });
        // лимит ключа (429): есть запасной — сразу на него, иначе подождать (минутный лимит)
        // ключ не подходит (401/403) — как в панели: на следующий ключ
        if ([401, 403].includes(r.status) && opts.keys.length > 1 && attempt < opts.keys.length) {
          opts.keyIndex = (opts.keyIndex + 1) % opts.keys.length; continue;
        }
        // 429 бывает двух видов: минутный лимит (15 запросов в минуту — с описью фото у карточки два запроса) — подождать
        // сколько сказал Google (retryDelay) и повторить; дневной («PerDay») — ключ на сегодня выбыл, следующий ключ; все
        // ключи выбыли — 429 наверх, прогон остановится. Раньше любой 429 считался дневным, и прогон вставал зря (02.12)
        if (r.status === 429) {
          const err = await r.text();
          if (/PerDay/i.test(err)) {
            opts.dead = opts.dead || new Set(); opts.dead.add(opts.keyIndex);
            const next = opts.keys.findIndex((k, i) => !opts.dead.has(i));
            if (next < 0) return { status: 429, ok: false, text: async () => err };
            opts.keyIndex = next; continue;
          }
          if (attempt >= 8) return { status: 429, ok: false, text: async () => err };
          const delay = Number((err.match(/"retryDelay":\s*"(\d+)/) || [])[1] || 20);
          if (opts.keys.length > 1) opts.keyIndex = (opts.keyIndex + 1) % opts.keys.length;
          while (opts.dead && opts.dead.has(opts.keyIndex)) opts.keyIndex = (opts.keyIndex + 1) % opts.keys.length;
          await new Promise((ok) => setTimeout(ok, Math.min(60, delay + 1) * 1000)); continue;
        }
        // 503 «high demand» у Gemini — как в панели: ещё две попытки через 5 и 10 с, потом запасная модель (ниже)
        if (r.status === 503) {
          if (attempt >= 2) return r;
          await new Promise((ok) => setTimeout(ok, 5000 * (attempt + 1))); continue;
        }
        if (r.status < 500 || attempt >= 3) return r;
      } catch (e) {
        if (attempt >= 3) throw e;
      }
      await new Promise((ok) => setTimeout(ok, 2000 * 2 ** attempt));
    }
  };
  // «глаза»: отдельный запрос только с фото — опись, параллельно основному (как в панели; EVAL_INV=0 — без него)
  const invAsk = (async () => {
    if (!opts.inv || !photos.length) return [];
    const invBody = { model: body.model, temperature: 0, max_tokens: 4000, response_format: { type: 'json_object' },
                      messages: [{ role: 'system', content: C.INV_PROMPT }, { role: 'user', content: invContent }] };
    try {
      let r = await post(invBody);
      if (r.status === 503 && opts.provider === 'gemini') {
        invBody.model = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'].find((m) => m !== invBody.model);
        r = await post(invBody);
      }
      if (!r.ok) { console.error(`#${item.id}: опись не получена (${r.status})`); return []; }
      const d = await r.json();
      return C.parseInventory((d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '');
    } catch (e) { console.error(`#${item.id}: опись не получена (${e.message})`); return []; }
  })();
  let res = await post();
  if (res.status === 400 && body.reasoning) { delete body.reasoning; res = await post(); }
  let spare = '';
  if (res.status === 503 && opts.provider === 'gemini') {      // перегрузка держится — запасная модель, как в панели
    spare = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'].find((m) => m !== body.model);
    body.model = spare;
    res = await post();
  }
  if (res.status === 429) throw new Error(`429 ${(await res.text()).slice(0, 200)}`);   // лимит — прогон остановится
  const readOf = (d) => (d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '';
  const parsedOf = (r) => { const p = C.parseVerdicts(r); return p && p.list.length ? p : null; };
  const usage = { cost: 0, tokens: 0 };
  const count = (d) => { if (d && d.usage) { usage.cost += d.usage.cost || 0; usage.tokens += (d.usage.prompt_tokens || 0) + (d.usage.completion_tokens || 0); } };
  let reply = '';
  if (res.ok) {
    let data = await res.json(); count(data); reply = readOf(data);
    // ответ не разобрался (оборван, не JSON) — как в панели: ещё раз; фильтр Google («PROHIBITED_CONTENT») не повторяем
    if (!parsedOf(reply)) {
      const ch = data.choices && data.choices[0];
      console.error(`#${item.id}: ответ не разобран (finish_reason ${ch && ch.finish_reason}, ${reply.length} символов): ${reply.slice(0, 150)} … ${reply.slice(-150)}`);
      if (!/filter|safety|prohibited/i.test(String(ch && ch.finish_reason))) {
        const again = await post();
        if (again.ok) { data = await again.json(); count(data); reply = readOf(data); }
      }
    }
  }
  const labels = photos.map((p) => p.label);
  const inv = await invAsk;
  const withInv = (p) => (p ? { ...p, photos: C.mergeInventory(p.photos, inv) } : p);
  let parsed = withInv(parsedOf(reply));
  let final = parsed ? C.finalize(parsed, item.card, book, resolutions, facts, labels) : null;
  // второе мнение (EVAL_STRONG, как в панели): основная модель сомневается по фото, ответила «смотрите сами» не по
  // видео или не ответила — тот же запрос сильной модели, её решение (после скрипта) — итоговое
  let strong = ''; let why = [];
  if (opts.strong) {
    why = C.secondOpinionReasons(parsed, final, item.card);
    if (why.length) {
      const mainModel = body.model;
      body.model = opts.strong;
      const r2 = await post();
      if (r2.ok) {
        const d2 = await r2.json(); count(d2);
        const p2 = withInv(parsedOf(readOf(d2)));
        if (p2) { parsed = p2; final = C.finalize(p2, item.card, book, resolutions, facts, labels); strong = opts.strong; }
      } else {
        strong = `${opts.strong} не ответила (${r2.status})`;
      }
      body.model = mainModel;
    }
  }
  // не ответил никто — только находки скрипта, с пометкой (молча «всё принять» не бывает)
  const scriptOnly = !final;
  if (!final) final = C.finalize({ list: [], photos: inv }, item.card, book, resolutions, facts, labels);
  return { verdicts: final, spare, strong, why, scriptOnly, cost: usage.cost, tokens: usage.tokens };
}

async function main() {
  const [rulesPath, cardsPath, modelArg] = process.argv.slice(2);
  const provider = process.env.EVAL_PROVIDER || 'openrouter';
  const opts = {
    provider, budget: Number(process.env.EVAL_RULES_CHARS || 40000), baseDir: require('path').dirname(cardsPath),
    model: modelArg || (provider === 'gemini' ? 'gemini-3.5-flash-lite' : 'z-ai/glm-5.3-flash'),
    // запасные ключи Gemini (другие проекты Google — свои лимиты): GEMINI_API_KEY_2, GEMINI_API_KEY_3
    keys: (provider === 'gemini' ? [process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEY_2, process.env.GEMINI_API_KEY_3]
      : [process.env.OPENROUTER_API_KEY]).filter(Boolean),
    keyIndex: 0,
    strong: process.env.EVAL_STRONG || '',
    inv: process.env.EVAL_INV !== '0',         // отдельный запрос-опись фото (как в панели)     // сильная модель для второго мнения (gemini-3.8-flash)
    url: process.env.EVAL_API_URL || (provider === 'gemini'
      ? 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions'),
  };
  if (!opts.keys.length) throw new Error('нет ключа: переменная OPENROUTER_API_KEY или GEMINI_API_KEY');
  const book = new RulesBook(JSON.parse(fs.readFileSync(rulesPath, 'utf8')));
  const resolutions = C.buildResolutions(book);
  const cards = JSON.parse(fs.readFileSync(cardsPath, 'utf8'));
  const limit = Number(process.env.EVAL_BUDGET || 0.1);
  let spent = 0; let ok = 0; let ruleNamed = 0; let tokens = 0; const rows = [];
  const par = Number(process.env.EVAL_PAR || 2);       // карточек одновременно (Gemini бесплатно — 1)
  for (let i = 0; i < cards.length; i += par) {
    if (spent >= limit) { console.log(`СТОП: потрачено $${spent.toFixed(4)} из $${limit}`); break; }
    const batch = cards.slice(i, i + par);
    const answers = await Promise.all(batch.map((item) => ask(item, book, resolutions, opts)
      .catch((e) => ({ error: e.message }))));
    // дневной лимит (429 и после повторов, и с запасным ключом) — дальше только отказы: остановиться и показать,
    // что успели проверить
    if (answers.some((a) => a.error && /^429/.test(a.error))) {
      console.log(`СТОП: лимит запросов исчерпан (429) на карточке #${batch[0].id} — итог по проверенным ниже`);
      break;
    }
    batch.forEach((item, k) => {
      const a = answers[k];
      if (a.error) { rows.push({ item, error: a.error }); return; }
      spent += a.cost; tokens += a.tokens;
      const s = score(item, a.verdicts);
      ok += s.ok; ruleNamed += s.ok && s.ruleNamed;
      rows.push({ item, s, verdicts: a.verdicts, spare: a.spare, strong: a.strong, why: a.why, scriptOnly: a.scriptOnly });
    });
  }
  for (const r of rows) {
    const exp = r.item.expect.reject.map((e) => `${e.attribute}: ${e.resolution}`).join('; ') || 'всё принять';
    if (r.error) { console.log(`#${r.item.id} ОШИБКА ${r.error}`); continue; }
    const got = (r.verdicts ? r.verdicts.list : []).filter((v) => v.decision === 'отклонить')
      .map((v) => `${v.attribute}: ${v.resolution}`).join('; ') || 'всё принять';
    console.log(`#${r.item.id} ${r.s.ok ? 'ВЕРНО ' : 'ОШИБКА'} ${r.item.case}${r.spare ? ` (503 — ответила запасная ${r.spare})` : ''}${r.strong ? ` [второе мнение ${r.strong}: ${(r.why || []).join('; ').slice(0, 120)}]` : ''}${r.scriptOnly ? ' [модель не ответила — только скрипт]' : ''}\n    эталон: ${exp}\n    модель: ${got}`);
    if (!r.s.ok && r.verdicts) {          // почему модель так решила
      for (const v of r.verdicts.list.filter((x) => x.decision === 'отклонить' || x.reason)) {
        console.log(`      ${v.attribute} → ${v.decision}: ${String(v.reason).slice(0, 160)}`);
      }
      for (const ph of r.verdicts.photos || []) {   // опись фото — что модель увидела
        console.log(`      ФОТО ${ph.n}: «${String(ph.text).slice(0, 60)}» / ${String(ph.seen).slice(0, 120)}`);
      }
    }
  }
  // «смотрите сами» не по видео и не по рич-контенту засчитывается как «не отклонил», но решать всё равно человеку —
  // сколько таких карточек, показывается отдельно
  // не считаются: видео, рич-контент (его надо открыть и пролистать) и атрибуты «не проверяется»
  const realUnsure = (r, v) => v.decision === 'смотрите сами' && !/видео|рич|rich/i.test(v.attribute)
    && (r.item.card.attributes.find((a) => a.title.toLowerCase() === String(v.attribute).toLowerCase()) || { checkable: true }).checkable;
  const unsure = rows.filter((r) => r.verdicts && r.verdicts.list.some((v) => realUnsure(r, v)));
  if (unsure.length) {
    console.log(`\n«Смотрите сами» (не видео и не рич-контент) — в ${unsure.length} карточках:`);
    for (const r of unsure) {
      for (const v of r.verdicts.list.filter((x) => realUnsure(r, x))) {
        console.log(`  #${r.item.id} ${v.attribute}: ${String(v.reason).slice(0, 200)}`);
      }
    }
  }
  console.log(`\nИТОГ: верно ${ok} из ${rows.length}; из них пункт правил назван — ${ruleNamed}. Модель ${opts.model}, `
    + `потрачено $${spent.toFixed(4)}, токенов на карточку в среднем ${Math.round(tokens / Math.max(1, rows.length))}`
    + `, фото ${PHOTO_SIZE} px`
    + (opts.strong ? `; второе мнение ${opts.strong} — ${rows.filter((r) => r.strong && !/не ответила/.test(r.strong)).length} раз`
      + ` (не ответила — ${rows.filter((r) => /не ответила/.test(r.strong || '')).length})` : '')
    + `; только скрипт (модель промолчала) — ${rows.filter((r) => r.scriptOnly).length}`);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { score, similar };
