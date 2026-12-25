// Проверки в настоящем Chromium. Нужен пакет playwright (см. README).
// Большая часть идёт на управляемых часах, два последних раунда — в реальном времени.
// Номера в названиях — строки таблицы из раздела 8 технического задания.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { serve, round, mark, calibration, localMidnight, HOUR, DAY } from './helpers.mjs';

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const FRAME = 16;
let site;
let browser;

before(async () => { site = await serve(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); site?.close(); });

// ---------- Помощники ----------

/** Новый чистый профиль. fake — управляемые часы и одинаковые ожидания по 3250 мс. */
async function open({ fake = false, time = new Date(), events = [], init, ...options } = {}) {
  const context = await browser.newContext({ ...PHONE, ...options });
  if (init) await context.addInitScript(init);
  if (fake) {
    await context.clock.install({ time });
    await context.addInitScript(() => {
      Math.random = () => 0;
      Object.defineProperty(Event.prototype, 'timeStamp', { get: () => performance.now() });
    });
  }
  const page = await context.newPage();
  const seen = { errors: [], requests: [] };
  page.on('pageerror', (e) => seen.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') seen.errors.push(m.text()); });
  context.on('request', (r) => seen.requests.push(r.url()));
  await page.goto(site.url);
  await page.waitForSelector('#home:not([data-loading])');
  if (events.length) {
    await seed(page, events);
    await page.reload();
    await page.waitForSelector('#home:not([data-loading])');
  }
  if (fake) await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 50));
  return { context, page, seen, close: () => context.close() };
}

/** Без ожидания загрузки истории. */
async function openRaw({ init }) {
  const context = await browser.newContext(PHONE);
  await context.addInitScript(init);
  const page = await context.newPage();
  await page.goto(site.url);
  return { page, close: () => context.close() };
}

const seed = (page, events) => page.evaluate(async (list) => {
  const db = await new Promise((ok) => { const r = indexedDB.open('mana-keeper', 1); r.onsuccess = () => ok(r.result); });
  const tx = db.transaction('events', 'readwrite');
  for (const e of list) tx.objectStore('events').put(e);
  await new Promise((ok) => { tx.oncomplete = ok; });
  db.close();
}, events);

const stored = (page) => page.evaluate(async () => {
  const db = await new Promise((ok) => { const r = indexedDB.open('mana-keeper', 1); r.onsuccess = () => ok(r.result); });
  const all = await new Promise((ok) => { const r = db.transaction('events').objectStore('events').getAll(); r.onsuccess = () => ok(r.result); });
  db.close();
  return all;
});

async function until(check, what, tries = 240) {
  for (let i = 0; i < tries; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`не дождались: ${what}`);
}

const text = (page, id) => page.locator(`#${id}`).evaluate((el) => (el.checkVisibility({ visibilityProperty: true }) ? el.textContent.trim() : ''));
const gem = (page) => page.locator('#gem').getAttribute('data-gem');
const view = (page) => page.evaluate(() => document.documentElement.dataset.view ?? 'home');

async function thumb(page) {
  const box = await page.locator('#field').boundingBox();
  return [box.x + box.width / 2, box.y + box.height * 0.82];
}
async function tap(page) { await page.touchscreen.tap(...await thumb(page)); }

/** Крутит управляемые часы до искры. Возвращается ровно в момент её показа. */
async function toSpark(page) {
  const phase = await page.evaluate(() => performance.now());
  if (phase % FRAME) await page.clock.runFor(FRAME - (phase % FRAME));
  for (let i = 0; i < 400; i += 1) {
    if (await page.evaluate(() => document.getElementById('spark').classList.contains('on'))) return;
    await page.clock.runFor(FRAME);
  }
  throw new Error('искра не появилась');
}

/** Раунд на управляемых часах: число — ответ через столько мс, null — пропуск. */
async function play(page, rts, { start = true, press = tap } = {}) {
  if (start) await page.locator('#start').click();
  for (const [i, rt] of rts.entries()) {
    await page.clock.runFor(start && i === 0 ? 3888 : 3344);
    await toSpark(page);
    await page.clock.runFor(rt ?? 1520);
    if (rt !== null) await press(page);
  }
}

const slowDay = () => calibration({ values: [280, 285, 290, 295, 300, 300, 305, 310, 315, 320], days: 5, lastDay: localMidnight() - DAY, hour: 9 });

// ---------- Проверки ----------

describe('Главный экран и отметка', () => {
  test('01. Чистый профиль: обе кнопки, инструкция, никаких окон', async () => {
    const { page, seen, close } = await open();
    assert.equal(await text(page, 'start'), 'Начать · ≈30 секунд');
    assert.equal(await text(page, 'mark'), 'Сил больше нет');
    assert.equal(await text(page, 'r-title'), 'Первый замер');
    assert.match(await text(page, 'hint-full'), /Когда внутри камня появится белая искра, сразу коснись игровой области\.\s+Целиться в искру не нужно\./);
    assert.equal(await text(page, 'where'), 'Записи хранятся только в этом браузере');
    assert.equal(await page.locator('dialog[open], input, form').count(), 0);
    assert.equal(await gem(page), 'empty');
    assert.deepEqual(seen.errors, []);
    await close();
  });

  test('14. Отметка, отмена, перезагрузка: записи нет, раунды прежние', async () => {
    const last = round({ start: Date.now() - 10 * 60000, rt: 304 });
    const { page, close } = await open({ events: [...slowDay(), last] });
    const before = JSON.stringify(await stored(page));
    assert.equal(await gem(page), 'mid');
    const box = await page.locator('#mark').boundingBox();
    const spot = [box.x + box.width * 0.88, box.y + box.height / 2]; // здесь же появится «Отменить»
    await page.touchscreen.tap(...spot);
    await page.touchscreen.tap(...spot); // второе касание подряд не должно ни отменить, ни удвоить
    await until(async () => (await text(page, 'undo-text')) === 'Отметка сохранена', 'подтверждение');
    assert.equal((await stored(page)).filter((e) => e.kind === 'depleted').length, 1);
    assert.equal(await gem(page), 'dim');
    assert.match(await text(page, 'r-title'), /^Сил больше нет · отмечено в \d\d:\d\d$/);
    assert.equal(await page.locator('#mark').isVisible(), false);
    await page.waitForTimeout(550);
    await page.locator('#undo-button').click();
    await until(async () => (await gem(page)) === 'mid', 'прежний экран');
    assert.equal(JSON.stringify(await stored(page)), before);
    await page.reload();
    await page.waitForSelector('#home:not([data-loading])');
    assert.equal(JSON.stringify(await stored(page)), before);
    assert.equal(await text(page, 'r-title'), 'В твоём обычном диапазоне');
    await close();
  });

  test('15. Отметка без игры: одно событие depleted, «Отменить» исчезает через 10 секунд', async () => {
    const { page, close } = await open({ fake: true });
    await page.locator('#mark').click();
    await until(() => page.locator('#undo').isVisible(), 'отмена');
    const all = await stored(page);
    assert.equal(all.length, 1);
    assert.deepEqual(Object.keys(all[0]).sort(), ['at', 'id', 'kind', 'localDate', 'offsetMinutes']);
    assert.equal(all[0].kind, 'depleted');
    assert.match(all[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(await text(page, 'live'), '');
    await page.clock.runFor(9800);
    assert.equal(await text(page, 'live'), 'Отметка сохранена');
    assert.equal(await page.locator('#undo').isVisible(), true);
    await page.clock.runFor(400);
    assert.equal(await page.locator('#undo').isVisible(), false);
    assert.equal(await page.locator('#mark').isVisible(), true);
    assert.equal(await text(page, 'start'), 'Начать · ≈30 секунд');
    await close();
  });

  test('17. Часы на 2 часа вперёд: уровень скрыт, результат датирован', async () => {
    const time = new Date(new Date().setHours(12, 0, 0, 0));
    const last = round({ start: time.getTime() - 5 * 60000, rt: 304, offset: -time.getTimezoneOffset() });
    const { page, close } = await open({ fake: true, time, events: [...slowDay(), last] });
    assert.equal(await gem(page), 'mid');
    await page.clock.fastForward(2 * HOUR);
    await page.clock.runFor(61000); // обновление раз в минуту
    assert.equal(await gem(page), 'dim');
    assert.match(await text(page, 'r-title'), /^Последний замер сегодня в 11:5\d$/);
    assert.equal(await text(page, 'r-line'), 'В твоём обычном диапазоне');
    await close();
  });

  test('Уровни жидкости: 30, 55 и 80% внутренней высоты', async () => {
    const { page, close } = await open({ reducedMotion: 'reduce' });
    const shares = await page.evaluate(() => {
      const [, ...points] = document.querySelector('#gem-inner path').getAttribute('d').split(/[MLZ ]+/).map(Number);
      const ys = points.filter((_, i) => i % 2 === 1).slice(0, 6);
      const [top, bottom] = [Math.min(...ys), Math.max(...ys)];
      const box = document.getElementById('gem');
      return ['low', 'mid', 'high'].map((level) => {
        box.dataset.gem = level;
        const y = new DOMMatrix(getComputedStyle(document.getElementById('liquid')).transform).f;
        return (bottom - y) / (bottom - top);
      });
    });
    [0.30, 0.55, 0.80].forEach((want, i) => assert.ok(Math.abs(shares[i] - want) < 0.002, `${shares[i]}`));
    await close();
  });
});

describe('Игра на управляемых часах', () => {
  test('03, 05. Фальстарт, двойное касание и click: один исход на искру, расписание прежнее', async () => {
    const { page, seen, close } = await open({ fake: true });
    await page.locator('#start').click();
    assert.equal(await view(page), 'game');
    assert.equal(await text(page, 'ready'), 'Приготовься');
    await tap(page); // во время «Приготовься» не считается
    await page.clock.runFor(1600);
    assert.equal(await text(page, 'ready'), '');
    await tap(page); // фальстарт
    await page.clock.runFor(2288);
    await toSpark(page);
    await page.clock.runFor(305);
    await tap(page);
    await tap(page);
    await page.locator('#field').dispatchEvent('click');
    assert.equal(await page.locator('#ticks .on').count(), 1);
    assert.equal(await page.locator('#spark.on').count(), 0);
    await play(page, Array(7).fill(300), { start: false });
    const [event] = await until(async () => { const all = await stored(page); return all.length && all; }, 'запись');
    assert.equal(event.trials.length, 8);
    assert.deepEqual([event.trials[0].earlyTaps, event.trials[0].result, event.trials[0].rtMs], [1, 'hit', 305]);
    assert.deepEqual(event.trials.slice(1).map((t) => [t.earlyTaps, t.rtMs]), Array(7).fill([0, 300]));
    assert.equal(event.input, 'touch');
    assert.ok(Math.abs(event.trials[0].shownAtMs - 3950) <= 2 * FRAME);
    await until(async () => (await view(page)) === 'home', 'результат');
    assert.equal(await gem(page), 'dots');
    assert.equal(await text(page, 'r-title'), 'Знакомимся с твоей реакцией');
    assert.equal(await text(page, 'r-line'), '1 из 10 замеров · 1 из 3 дней');
    assert.equal(await text(page, 'hint-short'), ''); // сразу после раунда вместо инструкции результат
    assert.deepEqual(seen.errors, []);
    await close();
  });

  test('06. Все искры пропущены: раунд завершается и сохраняется', async () => {
    const { page, close } = await open({ fake: true });
    await play(page, Array(8).fill(null));
    const [event] = await until(async () => { const all = await stored(page); return all.length && all; }, 'запись');
    assert.deepEqual(event.trials.map((t) => t.result), Array(8).fill('miss'));
    assert.equal(event.input, null);
    await until(async () => (await gem(page)) === 'matte', 'результат');
    assert.equal(await text(page, 'r-line'), 'Поймано 0 из 8 искр');
    await close();
  });

  test('Экран результата 500 мс не реагирует на остаточные касания', async () => {
    const { page, close } = await open({ fake: true });
    const start = await page.locator('#start').boundingBox();
    const mid = [start.x + start.width / 2, start.y + start.height / 2];
    await play(page, Array(8).fill(300), { press: (p) => p.touchscreen.tap(...mid) }); // последняя искра поймана прямо над кнопкой
    await until(async () => (await view(page)) === 'home', 'результат');
    for (let i = 0; i < 4; i += 1) { await page.touchscreen.tap(...mid); await page.clock.runFor(100); }
    assert.equal(await view(page), 'home');
    await until(async () => (await stored(page)).length === 1, 'запись раунда');
    await page.clock.runFor(700);
    await page.touchscreen.tap(...mid);
    assert.equal(await view(page), 'game');
    await close();
  });

  test('Кристалл появляется только после подтверждённой записи', async () => {
    const { page, close } = await open({
      fake: true,
      init: () => { // транзакция раунда завершается через 400 мс настоящего времени
        const put = IDBObjectStore.prototype.put;
        const clock = Date.now;
        IDBObjectStore.prototype.put = function (value) {
          const request = put.call(this, value);
          if (value.kind === 'round') {
            const until = clock.call(Date) + 400;
            const hold = () => { if (clock.call(Date) < until) this.get('').onsuccess = hold; else window.committed = true; };
            hold();
          }
          return request;
        };
      },
    });
    await play(page, Array(8).fill(300));
    const early = await page.evaluate(() => ({ view: document.documentElement.dataset.view, committed: Boolean(window.committed) }));
    assert.deepEqual(early, { view: 'game', committed: false });
    await page.locator('#exit').click(); // раунд уже завершён, прервать его нельзя
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    assert.equal(await view(page), 'game');
    await until(async () => (await view(page)) === 'home', 'результат');
    assert.equal(await page.evaluate(() => window.committed), true);
    assert.equal((await stored(page)).length, 1);
    assert.equal(await text(page, 'notice'), '');
    assert.equal(await text(page, 'r-title'), 'Знакомимся с твоей реакцией');
    await close();
  });

  test('База молчит: результат всё равно виден через секунду', async () => {
    const { page, close } = await open({ fake: true });
    await page.evaluate(() => { IDBDatabase.prototype.transaction = () => ({ objectStore: () => ({ put: () => ({}) }) }); });
    await play(page, Array(8).fill(300));
    await page.clock.runFor(900);
    assert.equal(await view(page), 'game');
    await page.clock.runFor(200);
    assert.equal(await view(page), 'home');
    assert.equal(await gem(page), 'dots');
    await page.clock.runFor(3500);
    assert.equal(await text(page, 'alarm-text'), 'Не удалось сохранить на устройстве.\nСкачай копию до закрытия.');
    await close();
  });

  test('09. Прерывания: записи нет, старые кадры не срабатывают', async () => {
    const hide = (p) => p.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const causes = {
      'скрытие вкладки': hide,
      'потеря фокуса': (p) => p.evaluate(() => window.dispatchEvent(new Event('blur'))),
      pagehide: (p) => p.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide'))),
      'смена ориентации': (p) => p.evaluate(() => screen.orientation.dispatchEvent(new Event('change'))),
      'кнопка «Выйти»': (p) => p.locator('#exit').click(),
    };
    for (const [name, cause] of Object.entries(causes)) {
      const { page, seen, close } = await open({ fake: true });
      await play(page, Array(7).fill(300));
      assert.equal(await page.locator('#ticks .on').count(), 7, name);
      await cause(page);
      assert.equal(await view(page), 'home', name);
      assert.equal(await text(page, 'notice'), 'Замер прерван.\nНачни заново, когда удобно.', name);
      await page.clock.runFor(8000);
      assert.equal(await page.locator('#spark.on').count(), 0, name);
      assert.equal((await stored(page)).length, 0, name);
      if (cause === hide) {
        await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
        await page.clock.runFor(100);
        assert.equal(await gem(page), 'empty');
      }
      // Новый раунд после прерывания чистый
      await page.locator('#start').click();
      assert.equal(await page.locator('#ticks .on').count(), 0, name);
      assert.equal(await text(page, 'ready'), 'Приготовься', name);
      assert.deepEqual(seen.errors, [], name);
      await close();
    }
  });

  test('09. Обновление страницы посреди раунда записи не создаёт', async () => {
    const { page, close } = await open({ fake: true });
    await play(page, [300, 300, 300]);
    await page.reload();
    await page.waitForSelector('#home:not([data-loading])');
    assert.equal((await stored(page)).length, 0);
    assert.equal(await text(page, 'r-title'), 'Первый замер');
    await close();
  });

  test('Клавиатура: пробел играет, автоповтор и касания другим способом не считаются', async () => {
    const { page, close } = await open({ fake: true, hasTouch: false, isMobile: false, viewport: { width: 1280, height: 800 } });
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'start');
    await page.keyboard.press('Enter');
    assert.equal(await view(page), 'game');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'field');
    await page.clock.runFor(1600);
    await page.keyboard.down('Space');
    for (let i = 0; i < 5; i += 1) await page.keyboard.down('Space'); // автоповтор
    await page.keyboard.up('Space');
    await page.clock.runFor(2288);
    await toSpark(page);
    await page.clock.runFor(250);
    await page.mouse.click(640, 700); // мышь после пробела не принимается
    await page.clock.runFor(10);
    await page.keyboard.press('Space');
    await play(page, Array(7).fill(300), { start: false, press: (p) => p.keyboard.press('Space') });
    const [event] = await until(async () => { const all = await stored(page); return all.length && all; }, 'запись');
    assert.equal(event.input, 'keyboard');
    assert.deepEqual([event.trials[0].earlyTaps, event.trials[0].rtMs], [1, 260]);
    await until(async () => (await view(page)) === 'home', 'результат'); // пробел не нажал ни «Выйти», ни «Новый замер»
    await close();
  });

  test('Правая кнопка и второй палец не считаются', async () => {
    const { page, close } = await open({ fake: true });
    await page.locator('#start').click();
    await page.clock.runFor(1600);
    await page.evaluate(() => {
      const field = document.getElementById('field');
      const fire = (o) => field.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: true, button: 0, ...o }));
      fire({ isPrimary: false });
      fire({ pointerType: 'mouse', button: 2 });
    });
    await page.clock.runFor(2288);
    await toSpark(page);
    await page.clock.runFor(300);
    await tap(page);
    await play(page, Array(7).fill(300), { start: false });
    const [event] = await until(async () => { const all = await stored(page); return all.length && all; }, 'запись');
    assert.equal(event.trials[0].earlyTaps, 0);
    assert.equal(event.input, 'touch');
    await close();
  });

  test('24. После медленного раунда отметка: уровень скрыт, медиана в истории прежняя', async () => {
    const time = new Date(new Date().setHours(15, 0, 0, 0));
    const { page, close } = await open({ fake: true, time, events: slowDay() });
    await play(page, Array(8).fill(352));
    await until(async () => (await gem(page)) === 'low', 'результат');
    assert.equal((await stored(page)).length, 11);
    assert.equal(await text(page, 'r-title'), 'Медленнее обычного');
    assert.equal(await text(page, 'r-line'), '352 мс · обычно 300 мс');
    assert.equal(await text(page, 'r-extra'), 'Можно сделать паузу');
    await page.clock.runFor(700);
    assert.equal(await text(page, 'live'), 'Медленнее обычного. 352 мс · обычно 300 мс. Можно сделать паузу.');
    await page.locator('#mark').click();
    await until(async () => (await gem(page)) === 'dim', 'уровень скрыт');
    await page.locator('#open-history').click();
    const rows = await page.locator('.rows li').allInnerTexts();
    assert.match(rows[0], /Сил больше нет/);
    assert.match(rows[1], /Медленнее обычного\s+352 мс · 8 из 8 искр · фальстартов 0/);
    await close();
  });
});

describe('История, выгрузка и сбои хранилища', () => {
  test('19, 22. JSON с раундом и отметкой, ни одного сетевого запроса кроме самой страницы', async () => {
    const { page, seen, close } = await open({ fake: true, acceptDownloads: true });
    await play(page, Array(8).fill(300));
    await until(async () => (await view(page)) === 'home', 'результат');
    await page.clock.runFor(700);
    await page.locator('#mark').click();
    await until(async () => (await stored(page)).length === 2, 'две записи');
    await page.locator('#open-history').click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#save-json').click()]);
    assert.match(download.suggestedFilename(), /^mana-keeper-\d{4}-\d\d-\d\d-\d{4}\.json$/);
    const file = JSON.parse(readFileSync(await download.path(), 'utf8'));
    assert.deepEqual([file.events.length, file.summaries.length, file.events[0].trials.length], [2, 1, 8]);
    assert.deepEqual(file.events.map((e) => e.kind), ['round', 'depleted']);
    assert.deepEqual(file.summaries[0], { roundId: file.events[0].id, validHits: 8, falseStarts: 0, medianMs: 300, baselineMs: null, toleranceMs: null, status: 'learning' });
    const outside = seen.requests.filter((u) => !u.startsWith('blob:'));
    assert.deepEqual(outside, [site.url]);
    assert.deepEqual(seen.errors, []);
    await close();
  });

  test('22. Страница и при желании не может отправить данные', async () => {
    const { page, close } = await open();
    const results = await page.evaluate(async () => [
      await fetch('/leak').then(() => 'ушло', () => 'запрещено'),
      navigator.sendBeacon('/leak', 'x'),
      await new Promise((r) => { const i = new Image(); i.onload = () => r('ушло'); i.onerror = () => r('запрещено'); i.src = '/leak.png'; }),
    ]);
    assert.equal(results[0], 'запрещено');
    assert.equal(results[2], 'запрещено');
    assert.deepEqual(site.hits.filter((h) => h.includes('leak')), []);
    await close();
  });

  test('20. Удаление всего: сначала отмена, потом подтверждение и чистый экран', async () => {
    const { page, close } = await open({ events: [...slowDay(), mark(Date.now() - 1000)] });
    await page.locator('#open-history').click();
    await page.locator('#wipe').click();
    assert.equal(await text(page, 'ask-text'), 'Удалить все замеры и отметки с этого устройства?');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'ask-no');
    await page.keyboard.press('Enter'); // безопасный выбор по умолчанию
    assert.equal(await page.locator('#ask').evaluate((d) => d.open), false);
    assert.equal((await stored(page)).length, 11);
    assert.equal(await page.locator('.rows li').count(), 11);
    await page.locator('#wipe').click();
    await page.locator('#ask-yes').click();
    await until(async () => !(await page.locator('#history').evaluate((d) => d.open)), 'панель закрыта');
    assert.equal((await stored(page)).length, 0);
    assert.equal(await text(page, 'r-title'), 'Первый замер');
    assert.equal(await text(page, 'start'), 'Начать · ≈30 секунд');
    assert.equal(await gem(page), 'empty');
    await close();
  });

  test('Удаление одной записи и пустая история', async () => {
    const { page, close } = await open({ events: [round({ start: Date.now() - HOUR }), mark(Date.now() - 1000)] });
    await page.locator('#open-history').click();
    await page.locator('.rows button').first().click();
    assert.match(await text(page, 'ask-text'), /^Удалить отметку в \d\d:\d\d\?$/);
    await page.locator('#ask-yes').click();
    await until(async () => (await stored(page)).length === 1, 'удаление отметки');
    assert.equal((await stored(page))[0].kind, 'round');
    await page.locator('.rows button').first().click();
    await page.locator('#ask-yes').click();
    await until(async () => (await text(page, 'history-empty')) === 'Здесь появятся замеры и отметки', 'пустая история');
    await close();
  });

  test('Панель истории: фокус внутри, Escape и «Закрыть» возвращают его на «История»', async () => {
    const { page, close } = await open({ events: slowDay(), hasTouch: false, isMobile: false, viewport: { width: 1280, height: 800 } });
    for (const leave of [(p) => p.keyboard.press('Escape'), (p) => p.locator('#close-history').click()]) {
      await page.locator('#open-history').click();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'close-history');
      for (let i = 0; i < 40; i += 1) {
        await page.keyboard.press('Tab');
        assert.ok(await page.evaluate(() => document.getElementById('history').contains(document.activeElement)));
      }
      await page.locator('#close-history').focus();
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'wipe');
      await leave(page);
      assert.equal(await page.locator('#history').evaluate((d) => d.open), false);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'open-history');
    }
    await close();
  });

  test('18. IndexedDB заблокирована: предупреждение, игра и JSON работают', async () => {
    const { page, seen, close } = await open({
      fake: true, acceptDownloads: true,
      init: () => { IDBFactory.prototype.open = () => { throw new DOMException('blocked', 'SecurityError'); }; },
    });
    assert.equal(await text(page, 'alarm-text'), 'История недоступна.\nНовые записи останутся только до закрытия страницы.');
    assert.equal(await text(page, 'where'), '');
    await play(page, Array(8).fill(300));
    await until(async () => (await text(page, 'alarm-text')).startsWith('Не удалось сохранить'), 'предупреждение');
    assert.equal(await text(page, 'alarm-text'), 'Не удалось сохранить на устройстве.\nСкачай копию до закрытия.');
    assert.equal(await text(page, 'r-title'), 'Знакомимся с твоей реакцией');
    await page.clock.runFor(700);
    await page.locator('#mark').click();
    await until(() => page.locator('#undo').isVisible(), 'отметка');
    assert.equal(await text(page, 'undo-text'), 'Отметка до закрытия страницы'); // не выдаём за сохранённую
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#alarm-save').click()]);
    const file = JSON.parse(readFileSync(await download.path(), 'utf8'));
    assert.deepEqual([file.events.length, file.summaries.length], [2, 1]);
    await page.locator('#open-history').click();
    assert.equal(await page.locator('.rows li').count(), 2);
    assert.deepEqual(seen.errors, []);
    await close();
  });

  test('18. Запись не удалась один раз: событие ждёт в памяти и дописывается при возврате', async () => {
    const { page, close } = await open({
      init: () => {
        const put = IDBObjectStore.prototype.put;
        window.failPut = true;
        IDBObjectStore.prototype.put = function (...a) { if (window.failPut) throw new DOMException('full', 'QuotaExceededError'); return put.apply(this, a); };
      },
    });
    await page.locator('#mark').click();
    await until(async () => (await text(page, 'alarm-text')).startsWith('Не удалось сохранить'), 'предупреждение');
    assert.equal((await stored(page)).length, 0);
    await page.evaluate(() => { window.failPut = false; document.dispatchEvent(new Event('visibilitychange')); });
    await until(async () => (await stored(page)).length === 1, 'повторная запись');
    await until(async () => (await text(page, 'alarm-text')) === '', 'предупреждение снято');
    assert.equal(await text(page, 'where'), 'Записи хранятся только в этом браузере');
    await close();
  });

  test('Ошибка удаления не скрывает запись', async () => {
    const { page, close } = await open({
      events: [mark(Date.now() - HOUR)],
      init: () => {
        const fail = () => { throw new DOMException('no', 'InvalidStateError'); };
        IDBObjectStore.prototype.delete = fail;
        IDBObjectStore.prototype.clear = fail;
      },
    });
    await page.locator('#open-history').click();
    await page.locator('.rows button').first().click();
    await page.locator('#ask-yes').click();
    await until(async () => (await text(page, 'history-notice')) === 'Не удалось удалить. Запись осталась на месте.', 'сообщение');
    assert.equal(await page.locator('.rows li').count(), 1);
    await page.locator('#wipe').click();
    await page.locator('#ask-yes').click();
    await until(async () => (await text(page, 'history-notice')) === 'Не удалось удалить данные. Записи остались на месте.', 'сообщение');
    assert.equal(await page.locator('.rows li').count(), 1);
    assert.equal((await stored(page)).length, 1);
    await close();
  });

  test('16. Сыграть раунд, закрыть браузер и открыть тот же адрес: результат и история на месте', async (t) => {
    const profile = mkdtempSync(join(tmpdir(), 'mana-'));
    let context = await chromium.launchPersistentContext(profile, PHONE);
    t.after(async () => { await context.close(); rmSync(profile, { recursive: true, force: true }); });
    await context.clock.install({ time: new Date() });
    await context.addInitScript(() => {
      Math.random = () => 0;
      Object.defineProperty(Event.prototype, 'timeStamp', { get: () => performance.now() });
    });
    let page = await context.newPage();
    await page.goto(site.url);
    await page.waitForSelector('#home:not([data-loading])');
    await seed(page, slowDay());
    await page.reload();
    await page.waitForSelector('#home:not([data-loading])');
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 50));
    await play(page, Array(8).fill(304));
    await until(async () => (await gem(page)) === 'mid', 'результат');
    await context.close(); // сразу, как только виден кристалл
    context = await chromium.launchPersistentContext(profile, PHONE);
    page = context.pages()[0];
    await page.goto(site.url);
    await page.waitForSelector('#home:not([data-loading])');
    assert.equal(await text(page, 'r-title'), 'В твоём обычном диапазоне');
    assert.equal(await text(page, 'r-line'), '304 мс · обычно 300 мс');
    assert.equal(await text(page, 'hint-short'), 'Коснись экрана, когда увидишь искру');
    await page.locator('#open-history').click();
    assert.equal(await page.locator('.rows li').count(), 11);
  });

  test('База отвечает слишком поздно: предупреждение, а потом всё дописывается само', { timeout: 20000 }, async () => {
    const { page, close } = await openRaw({
      init: () => {
        const open = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function (...a) {
          const fake = {};
          setTimeout(() => {
            const real = open.apply(this, a);
            for (const name of ['onupgradeneeded', 'onsuccess', 'onerror']) {
              real[name] = () => { fake.result = real.result; fake.error = real.error; fake[name]?.(); };
            }
          }, window.instant ? 0 : 6000);
          return fake;
        };
      },
    });
    await page.locator('#mark').click(); // отметку можно поставить, пока база молчит
    await until(async () => (await text(page, 'r-title')).startsWith('Сил больше нет'), 'экран ответил сразу');
    await until(async () => (await text(page, 'alarm-text')).startsWith('Не удалось сохранить'), 'предупреждение');
    await until(async () => (await text(page, 'alarm-text')) === '', 'предупреждение снято', 400);
    await page.evaluate(() => { window.instant = true; });
    assert.equal((await stored(page)).length, 1);
    await close();
  });
});

describe('21. Размеры экрана', () => {
  const offset = -new Date().getTimezoneOffset();
  const states = {
    'первый визит': [],
    'замедление': () => [...slowDay(), round({ start: Date.now() - 60000, rt: 352, offset })],
    'готово': () => calibration({ values: Array(10).fill(300), days: 5, lastDay: localMidnight() - DAY }).slice(1).concat(round({ start: Date.now() - 60000, offset })),
    'отметка': () => [...slowDay(), round({ start: Date.now() - 60000, offset }), mark(Date.now() - 500, offset)],
  };
  for (const [width, height, phone] of [[360, 640, true], [390, 844, true], [430, 932, true], [1280, 800, false]]) {
    test(`${width}×${height}: действия видны без прокрутки, игра не прокручивается`, async () => {
      for (const [name, events] of Object.entries(states)) {
        const { page, close } = await open({ viewport: { width, height }, isMobile: phone, hasTouch: phone, events: typeof events === 'function' ? events() : events });
        for (const id of ['open-history', 'start', 'mark', 'where']) {
          const b = await page.locator(`#${id}`).boundingBox();
          assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= width && b.y + b.height <= height, `${name}: ${id} ${JSON.stringify(b)}`);
        }
        for (const b of await page.locator('button:visible').all()) assert.ok((await b.boundingBox()).height >= 48);
        const size = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
        assert.ok(size[0] <= width && size[1] <= height, `${name}: ${size}`);
        const art = await page.locator('.home .stage').boundingBox();
        assert.ok(art.height <= 310.5 && art.height >= 112, `${name}: рисунок ${art.height}`);

        await page.locator('#start').click();
        const field = await page.locator('#field').boundingBox();
        assert.equal(field.width, Math.min(width, 480));
        assert.equal(Math.round(field.y + field.height), height);
        const spark = await page.locator('#spark').boundingBox();
        assert.deepEqual([spark.width, spark.height], [44, 44]);
        assert.equal(await page.locator('#field').evaluate((f) => getComputedStyle(f).touchAction), 'none');
        await page.mouse.move(width / 2, height / 2);
        await page.mouse.wheel(0, 600);
        await page.waitForTimeout(60);
        assert.equal(await page.evaluate(() => window.scrollY), 0);
        await close();
      }
    });
  }

  test('Увеличенный вдвое текст: главный экран прокручивается, ничего не обрезано', async () => {
    const { page, close } = await open({ viewport: { width: 360, height: 640 }, events: states['замедление']() });
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const size = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
    assert.ok(size[0] <= 360 && size[1] > 640);
    await page.locator('#where').scrollIntoViewIfNeeded();
    const b = await page.locator('#where').boundingBox();
    assert.ok(b.y + b.height <= 640);
    assert.ok((await page.locator('.home .stage').boundingBox()).height <= 113); // первым сжался рисунок
    await close();
  });

  test('prefers-reduced-motion: ни переходов, ни движения', async () => {
    const { page, close } = await open({ reducedMotion: 'reduce', events: states['замедление']() });
    const moving = await page.evaluate(() => [...document.querySelectorAll('*')].filter((el) => {
      const s = getComputedStyle(el);
      return s.animationName !== 'none' || s.transitionDuration.split(',').some((d) => parseFloat(d) > 0);
    }).length);
    assert.equal(moving, 0);
    await close();
  });

  test('Во время игры все декоративные движения остановлены', async () => {
    const { page, close } = await open({ events: states['замедление']() });
    assert.ok(await page.evaluate(() => document.getAnimations().length) > 0);
    await page.locator('#start').click();
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    await close();
  });
});

describe('Реальное время', () => {
  /** Следит за искрой внутри страницы и сообщает о каждом показе. */
  const watch = (page) => page.evaluate(() => {
    window.shows = [];
    new MutationObserver(() => {
      if (document.getElementById('spark').classList.contains('on')) window.shows.push(performance.now());
    }).observe(document.getElementById('spark'), { attributes: true });
  });
  const nextShow = (page, n) => page.waitForFunction((k) => window.shows.length >= k, n, { polling: 5, timeout: 8000 });

  test('Полный раунд настоящими касаниями без управляемых часов', { timeout: 60000 }, async (t) => {
    const { page, seen, close } = await open();
    await watch(page);
    const spot = await thumb(page).catch(() => null);
    assert.equal(spot, null); // до старта игровой области нет
    const from = Date.now();
    await page.locator('#start').click();
    for (let i = 1; i <= 8; i += 1) {
      await nextShow(page, i);
      await page.waitForTimeout(180 + i * 15);
      await tap(page);
    }
    await until(async () => (await stored(page)).length === 1, 'запись');
    const took = Date.now() - from;
    const [event] = await stored(page);
    assert.equal(event.trials.reduce((n, x) => n + x.waitMs, 0), 26000);
    assert.deepEqual(event.trials.map((x) => x.result), Array(8).fill('hit'));
    assert.ok(event.trials.every((x) => x.clock === 'event' && !x.timingIssue && x.rtMs > 180 && x.rtMs < 600), JSON.stringify(event.trials.map((x) => x.rtMs)));
    // Показ отстаёт от расписания не больше чем на пару кадров
    let due = 700;
    event.trials.forEach((x, i) => {
      due += x.waitMs;
      const late = x.shownAtMs - due;
      assert.ok(late >= 0 && late < 60, `искра ${i + 1}: опоздание ${late}`);
      due = x.shownAtMs + x.rtMs + 150;
    });
    assert.ok(event.durationMs > 28000 && event.durationMs < 32500, `${event.durationMs}`);
    await until(async () => (await gem(page)) === 'dots', 'результат');
    assert.deepEqual(seen.errors, []);
    t.diagnostic(`раунд ${(event.durationMs / 1000).toFixed(2)} с, вместе с запуском ${(took / 1000).toFixed(2)} с, ответы ${event.trials.map((x) => Math.round(x.rtMs)).join(', ')} мс`);
    await close();
  });

  test('23. Страница замерла на 200 мс, пока видна искра: попытка помечена и исключена', { timeout: 60000 }, async (t) => {
    const { page, close } = await open();
    await watch(page);
    await page.locator('#start').click();
    for (let i = 1; i <= 8; i += 1) {
      await nextShow(page, i);
      if (i === 3) await page.evaluate(() => { const end = performance.now() + 200; while (performance.now() < end); });
      await page.waitForTimeout(200);
      await tap(page);
    }
    await until(async () => (await stored(page)).length === 1, 'запись');
    const [event] = await stored(page);
    assert.deepEqual(event.trials.map((x) => x.timingIssue), [false, false, true, false, false, false, false, false]);
    assert.equal(event.trials[2].result, 'hit');
    const usable = event.trials.filter((x) => !x.timingIssue).map((x) => x.rtMs).sort((a, b) => a - b);
    await until(async () => (await gem(page)) === 'dots', 'результат');
    const shown = await page.evaluate(() => document.getElementById('r-extra').textContent);
    assert.equal(shown, `Медиана ${Math.round(usable[3])} мс`);
    t.diagnostic(`ответ с задержкой кадра ${Math.round(event.trials[2].rtMs)} мс, медиана остальных ${Math.round(usable[3])} мс`);
    await close();
  });
});
