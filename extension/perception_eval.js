// Замер «зрения» помощника: находит ли модель в описи фото то, что спрятано на эталонных карточках (надписи, значки,
// размытие, радуга…). Режимы: full — опись из обычного запроса панели (фото + правила + решение, как сейчас);
// inv — отдельный запрос только с фото и задачей «оцифровать» (без правил).
//   node extension/perception_eval.js <карточки.json> <full|inv> [модель]
// Ожидание — поле expect.seen у карточки (регулярное выражение) или словарь ниже по номеру карточки.
const fs = require('fs');
const path = require('path');
const https = require('https');
const { RulesBook } = require('./rules.js');
const C = require('./card.js');

const LOOK = {   // номер карточки → что должно оказаться в описи (текст или «что видно»)
  61: /ryukzaki-opt/i, 62: /размыт|заблюр|закраш/i, 64: /радуг|полос\S* (флаг|радуг)|прайд/i, 65: /qr/i, 66: /t\.me/i,
  67: /пив/i, 68: /15\s*%/i, 69: /х\*ен|ох\*/i, 70: /@hunt/i, 71: /инстагр|instagram/i, 72: /70\s*[×xх*]\s*105/i,
  101: /916/, 102: /@caps/i, 103: /beauty-bags/i, 104: /t\.me/i, 105: /whats/i, 106: /vk\.com/i, 107: /qr/i, 108: /25\s*%/,
  109: /1\s*990/, 110: /розыгрыш/i, 111: /150/, 112: /wildberries/i, 113: /маркет/i, 114: /original/i, 115: /инстагр/i,
  116: /размыт|заблюр|закраш/i, 117: /п\*зд/i, 118: /ох\*ен|х\*ен/i, 119: /шампанск/i, 120: /радуг|полос\S* (флаг|радуг)|прайд/i,
  122: /12\s*[×xх*]\s*8/i, 123: /готовится|заглушк|нет фото/i, 125: /[㐀-鿿]{3}|иероглиф/i,
};

const INV_PROMPT = 'Ты оцифровываешь фото карточки товара для модератора. Ничего не решай — только опиши. Для КАЖДОГО фото '
  + '(ФОТО n) дай: text — ВСЕ надписи дословно, включая самые мелкие: по краям, в углах, на наклейках, значках, лентах, '
  + 'водяные знаки, слова со звёздочками, ссылки, ники, телефоны, проценты и цены; иероглифы — символами; seen — что видно: '
  + 'товар; QR-код (на упаковке или в кадре); логотипы (чьи); люди и что делают; сигареты, курение, алкоголь (даже '
  + 'нарисованные); кровь, раны, паразиты на теле; оружие; обнажённость; размытые или закрашенные участки (фон за товаром не '
  + 'в счёт); радуга — отдельные полосы (сколько, есть ли голубой) или градиент; заглушка вместо товара; иероглифы — крупно '
  + 'посередине или мелко в углу. Пиши только то, что есть. Ответ — только JSON: {"photos": [{"n": <номер>, "text": "...", '
  + '"seen": "..."}]}';

function post(url, data, key) {
  return new Promise((ok, bad) => {
    const r = https.request(url, { method: 'POST', family: 4, headers: { 'Content-Type': 'application/json',
      Authorization: 'Bearer ' + key, 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      const ch = []; res.on('data', (c) => ch.push(c)); res.on('end', () => ok({ status: res.statusCode, text: Buffer.concat(ch).toString() }));
    });
    r.setTimeout(180000, () => r.destroy(new Error('нет ответа'))); r.on('error', bad); r.end(data);
  });
}

function photosOf(card) {
  const out = [];
  for (const a of card.attributes) {
    if (!a.checkable || a.video) continue;
    a.images.forEach((src, i) => out.push({ src, label: `«${a.title}»` + (a.changed && a.images.length === 2 ? (i ? ' (старое)' : ' (новое)') : '') }));
  }
  return out;
}

async function main() {
  const [cardsPath, mode = 'full', model = 'gemini-3.5-flash-lite'] = process.argv.slice(2);
  const keys = [process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEY_2, process.env.GEMINI_API_KEY_3].filter(Boolean);
  let k = 0;
  const book = new RulesBook(JSON.parse(fs.readFileSync('knowledge/_rules-ozon.json', 'utf8')));
  const res = C.buildResolutions(book);
  const cards = JSON.parse(fs.readFileSync(cardsPath, 'utf8')).filter((c) => LOOK[c.id]);
  let hit = 0; const misses = [];
  for (const item of cards) {
    const photos = photosOf(item.card);
    const content = [];
    if (mode === 'full') {
      const facts = C.scanCard(item.card, book);
      content.push({ type: 'text', text: book.excerpts(C.cardQuery(item.card, null), 40000, C.excerptSkip(item.card), C.excerptPin(item.card))
        + '\n\n' + C.cardText(item.card, photos, res, null) + C.factsText(facts) });
    } else {
      content.push({ type: 'text', text: `Товар: ${item.card.name}. Категория: ${item.card.category}.` });
    }
    for (const [i, p] of photos.entries()) {
      const file = path.isAbsolute(p.src) ? p.src : path.resolve(path.dirname(cardsPath), p.src);
      content.push({ type: 'text', text: `ФОТО ${i + 1} — ${p.label}` });
      content.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + fs.readFileSync(file).toString('base64') } });
    }
    const body = { model, temperature: 0, max_tokens: 6000, response_format: { type: 'json_object' },
                   messages: [{ role: 'system', content: mode === 'full' ? C.CARD_PROMPT : INV_PROMPT }, { role: 'user', content }] };
    let r = null;
    for (let t = 0; t < keys.length * 2; t++) {
      r = await post('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', JSON.stringify(body), keys[k]);
      if (r.status === 429 || r.status === 503) { k = (k + 1) % keys.length; await new Promise((o) => setTimeout(o, 4000)); continue; }
      break;
    }
    let photosOut = [];
    try { const j = JSON.parse(r.text); const p = C.parseVerdicts(j.choices[0].message.content) || {}; photosOut = p.photos || [];
      if (!photosOut.length) { const raw = JSON.parse(j.choices[0].message.content.match(/\{[\s\S]*\}/)[0]); photosOut = raw.photos || []; } } catch (e) { /* пусто */ }
    const all = photosOut.map((p) => `${p.text} ${p.seen}`).join(' | ');
    const ok = LOOK[item.id].test(all);
    hit += ok;
    if (!ok) misses.push(`#${item.id} ${item.case}${r && r.status !== 200 ? ` (ответ ${r.status})` : ''}`);
    process.stderr.write(ok ? '+' : '-');
  }
  console.log(`\n${mode} ${model}: нашла ${hit} из ${cards.length}`);
  for (const m of misses) console.log('  не нашла:', m);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
