// Расчёты и переходы игры. Часы и интервалы управляемые, реального ожидания нет.
// Номера в названиях — строки таблицы из раздела 8 технического задания.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCore, rig, round, mark, calibration, nextId, HOUR, DAY } from './helpers.mjs';

const core = loadCore();
const MIN = 60 * 1000;
const day0 = Date.UTC(2026, 11, 20) - 2 * HOUR; // полночь 20 декабря при смещении +120
const statusOf = (events, id) => core.summarize(events).find((r) => r.summary.roundId === id).summary;
const ten = [280, 285, 290, 295, 300, 300, 305, 310, 315, 320];

// ---------- Интервалы ----------

test('02. 1000 наборов интервалов: 8 целых от 1500 до 5000, сумма 26 000', () => {
  for (let i = 0; i < 1000; i += 1) {
    const waits = core.makeWaits(Math.random);
    assert.equal(waits.length, 8);
    assert.ok(waits.every((w) => Number.isInteger(w) && w >= 1500 && w <= 5000));
    assert.equal(waits.reduce((a, b) => a + b, 0), 26000);
  }
});

test('Интервалы: крайние значения генератора дают ровно 1500, 3250 и 5000', () => {
  assert.deepEqual([...core.makeWaits(() => 0)].sort((a, b) => a - b), Array(8).fill(3250));
  assert.deepEqual([...core.makeWaits(() => 0.9999999)].sort((a, b) => a - b), [1500, 1500, 1500, 1500, 5000, 5000, 5000, 5000]);
});

test('Интервалы: каждая из восьми позиций перемешивается', () => {
  const longFirst = Array(8).fill(0);
  for (let i = 0; i < 8000; i += 1) core.makeWaits(Math.random).forEach((w, k) => { if (w > 3250) longFirst[k] += 1; });
  // Без перемешивания доля длинных была бы 0 или 1
  for (const n of longFirst) assert.ok(n / 8000 > 0.45 && n / 8000 < 0.55, `доля ${n / 8000}`);
});

// ---------- Протокол раунда ----------

test('Обычный раунд: расписание, длительность и запись по контракту', () => {
  const waits = [1500, 5000, 2000, 4500, 3000, 3500, 2500, 4000];
  const r = rig(core, { waits, id: 'round-1' });
  for (let i = 0; i < 8; i += 1) r.answer(300);
  const [event] = r.log.done;
  assert.equal(r.log.done.length, 1);
  assert.equal(r.game.state, 'done');
  assert.equal(r.log.ticks, 8);
  assert.deepEqual(r.log.waits, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(event.durationMs, 700 + 26000 + 8 * 300 + 7 * 150);
  assert.deepEqual(Object.keys(event).sort(), ['at', 'durationMs', 'id', 'input', 'kind', 'localDate', 'offsetMinutes', 'protocol', 'startedAt', 'trials']);
  assert.equal(event.protocol, 'spark-8-v1');
  assert.equal(event.input, 'touch');
  assert.equal(Date.parse(event.at) - Date.parse(event.startedAt), 30150);
  assert.deepEqual(event.trials.map((t) => t.waitMs), waits);
  assert.deepEqual(event.trials.map((t) => t.index), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(event.trials[0].shownAtMs, 700 + 1500);
  assert.deepEqual(event.trials[0], { index: 1, waitMs: 1500, shownAtMs: 2200, earlyTaps: 0, result: 'hit', rtMs: 300, clock: 'event', timingIssue: false });
});

test('03. Нажатие в WAIT и ответ через 305 мс: один фальстарт, один hit, расписание прежнее', () => {
  const r = rig(core, { waits: Array(8).fill(2000) });
  r.toState('wait');
  r.run(900);
  r.tap();
  assert.equal(r.game.state, 'wait');
  r.answer(305);
  assert.deepEqual(r.log.signals, [700 + 2000]); // искра появилась по расписанию
  for (let i = 1; i < 8; i += 1) r.answer(300);
  const [event] = r.log.done;
  assert.equal(event.trials[0].earlyTaps, 1);
  assert.equal(event.trials[0].result, 'hit');
  assert.equal(event.trials[0].rtMs, 305);
  assert.equal(core.assess(event).falseStarts, 1);
});

test('04. 99, 100, 1499 и 1500 мс: premature, hit, hit, miss', () => {
  for (const [rt, expected] of [[99, 'premature'], [100, 'hit'], [1499, 'hit'], [1500, 'miss']]) {
    const r = rig(core);
    r.toState('signal');
    r.freeze(rt); // кадр ещё не успел зафиксировать пропуск, решает само касание
    r.tap();
    assert.equal(r.game.state, 'gap');
    for (let i = 1; i < 8; i += 1) r.answer(300);
    const [first] = r.log.done[0].trials;
    assert.equal(first.result, expected, `${rt} мс`);
    assert.equal(first.rtMs, expected === 'miss' ? null : rt);
    assert.equal(first.clock, expected === 'miss' ? null : 'event');
  }
});

test('05. Два касания подряд на одну искру дают ровно один исход', () => {
  const r = rig(core);
  r.answer(300);
  r.tap();
  r.run(20);
  r.tap();
  assert.equal(r.log.ticks, 1);
  for (let i = 1; i < 8; i += 1) r.answer(300);
  const [event] = r.log.done;
  assert.equal(event.trials.length, 8);
  assert.equal(core.assess(event).falseStarts, 0); // лишние касания пришлись на паузу
});

test('06. Все сигналы пропущены: 8 miss, медиана null, способ ввода неизвестен', () => {
  const r = rig(core);
  for (let i = 0; i < 8; i += 1) r.miss();
  const [event] = r.log.done;
  assert.deepEqual(event.trials.map((t) => t.result), Array(8).fill('miss'));
  assert.ok(event.trials.every((t) => t.rtMs === null && t.clock === null));
  assert.equal(event.input, null);
  const s = statusOf([event], event.id);
  assert.equal(s.medianMs, null);
  assert.equal(s.status, 'unreliable');
});

test('Гонка таймера и касания: позднее касание не переносится в следующую попытку', () => {
  const r = rig(core);
  r.miss();
  assert.equal(r.game.state, 'gap');
  r.tap();
  r.toState('wait');
  r.tap('touch', r.t - 5); // коснулась ещё в паузе, обработчик сработал уже в новой попытке
  for (let i = 1; i < 8; i += 1) r.answer(300);
  assert.equal(r.log.done[0].trials[1].earlyTaps, 0);
});

test('Касания во время «Приготовься» не считаются', () => {
  const r = rig(core);
  r.run(300);
  r.tap();
  for (let i = 0; i < 8; i += 1) r.answer(300);
  assert.equal(r.log.done[0].trials[0].earlyTaps, 0);
});

test('Способ ввода фиксируется первым игровым нажатием, включая фальстарт', () => {
  const r = rig(core);
  r.toState('wait');
  r.tap('keyboard');
  r.toState('signal');
  r.run(250);
  r.tap('touch'); // другой способ не принимается
  assert.equal(r.game.state, 'signal');
  r.run(50);
  r.tap('keyboard');
  for (let i = 1; i < 8; i += 1) r.answer(300, 'keyboard');
  const [event] = r.log.done;
  assert.equal(event.input, 'keyboard');
  assert.equal(event.trials[0].rtMs, 300);
  assert.equal(event.trials[0].earlyTaps, 1);
});

test('Часы: время события берётся, только если оно правдоподобно', () => {
  const clockFor = (stampOf) => {
    const r = rig(core);
    r.toState('signal');
    r.run(300);
    r.tap('touch', stampOf(r));
    for (let i = 1; i < 8; i += 1) r.answer(300);
    return r.log.done[0].trials[0];
  };
  const own = clockFor((r) => r.t - 12);
  assert.deepEqual([own.clock, own.rtMs], ['event', 288]);
  for (const bad of [() => 0, (r) => r.t + 40, () => Date.UTC(2026, 11, 25), () => 3, () => NaN]) {
    const t = clockFor(bad);
    assert.deepEqual([t.clock, t.rtMs, t.result], ['handler', 300, 'hit']);
  }
});

test('Касание за миг до показа, обработанное уже после него, — premature', () => {
  const r = rig(core);
  r.toState('signal');
  r.tap('touch', r.t - 4);
  for (let i = 1; i < 8; i += 1) r.answer(300);
  const [first] = r.log.done[0].trials;
  assert.equal(first.result, 'premature');
  assert.equal(first.rtMs, -4);
});

test('09. Прерывание после седьмой искры: записи нет, старые кадры ничего не меняют', () => {
  const r = rig(core);
  for (let i = 0; i < 7; i += 1) r.answer(300);
  r.toState('signal');
  r.game.abort();
  assert.equal(r.log.signal, false);
  r.run(20000);
  r.tap();
  assert.equal(r.game.state, 'aborted');
  assert.equal(r.log.done.length, 0);
});

test('23. Задержка кадра 200 мс в SIGNAL: timingIssue сохранён и исключён из медианы', () => {
  const r = rig(core, { step: 16 });
  r.toState('signal');
  r.run(48);
  r.freeze(200); // касание обработано раньше следующего кадра
  r.tap();
  r.toState('signal');
  r.run(48);
  r.freeze(200);
  r.game.frame(); // следующий кадр пришёл поздно, касание после него
  r.run(100);
  r.tap();
  for (let i = 2; i < 8; i += 1) r.answer(300);
  const [event] = r.log.done;
  assert.deepEqual(event.trials.map((t) => t.timingIssue), [true, true, false, false, false, false, false, false]);
  assert.deepEqual(event.trials.slice(0, 2).map((t) => t.result), ['hit', 'hit']);
  const a = core.assess(event);
  assert.equal(a.validHits, 6);
  const usable = event.trials.slice(2).map((t) => t.rtMs);
  assert.equal(a.medianMs, core.median(usable));
});

test('Разрыв кадров ровно 150 мс допустим, 151 мс — нет', () => {
  for (const [gap, expected] of [[150, false], [151, true]]) {
    const r = rig(core);
    r.toState('signal');
    r.freeze(gap);
    r.tap();
    for (let i = 1; i < 8; i += 1) r.answer(300);
    assert.equal(r.log.done[0].trials[0].timingIssue, expected);
  }
});

// ---------- Качество и медиана ----------

test('Медиана: порядок не важен, чётная длина, пустой список', () => {
  assert.equal(core.median([]), null);
  assert.equal(core.median([5]), 5);
  assert.equal(core.median([100, 9, 80]), 80); // числовая сортировка, не строковая
  assert.equal(core.median([4, 1, 3, 2]), 2.5);
});

test('07. 6 hit и 2 miss пригоден, 5 hit и 3 miss — нет', () => {
  const start = day0 + 10 * HOUR;
  const good = round({ start, rts: [300, 'miss', 310, 320, 'miss', 330, 340, 350] });
  const bad = round({ start: start + HOUR, rts: [300, 'miss', 310, 320, 'miss', 330, 340, 'miss'] });
  const [a, b] = core.summarize([good, bad]);
  assert.equal(a.summary.status, 'learning');
  assert.equal(a.summary.medianMs, 325);
  assert.equal(a.progress.rounds, 1);
  assert.equal(b.summary.status, 'unreliable');
  const next = round({ start: start + 2 * HOUR });
  assert.equal(core.summarize([good, bad, next])[2].progress.rounds, 2); // негодный раунд в счёт не идёт
});

test('08. 3 фальстарта при 8 hit: unreliable и вне ориентира', () => {
  const start = day0 + 10 * HOUR;
  const r3 = round({ start, rts: [{ rt: 300, early: 2 }, { rt: 300, early: 1 }, 300, 300, 300, 300, 300, 300] });
  const r2 = round({ start: start + HOUR, rts: [{ rt: 300, early: 2 }, 300, 300, 300, 300, 300, 300, 300] });
  const [a, b] = core.summarize([r3, r2]);
  assert.deepEqual([a.summary.validHits, a.summary.falseStarts, a.summary.status], [8, 3, 'unreliable']);
  assert.equal(b.summary.status, 'learning');
  assert.equal(b.progress.rounds, 1);
  assert.equal(core.homeView([r3], start + HOUR).line, 'Слишком много ранних касаний');
});

test('premature в SIGNAL считается фальстартом', () => {
  const r = round({ start: day0, rts: [{ rt: 50, premature: true }, { rt: 60, premature: true }, 300, 300, 300, 300, 300, 300] });
  assert.deepEqual([core.assess(r).falseStarts, core.assess(r).validHits, core.assess(r).reliable], [2, 6, true]);
});

// ---------- Ориентир ----------

test('10. Контрольный расчёт: B = 300, T = 30, точные границы', () => {
  const base = core.baselineOf(ten);
  assert.deepEqual(base, { baselineMs: 300, toleranceMs: 30 });
  assert.deepEqual([269, 270, 330, 331].map((x) => core.compare(x, base)), ['faster', 'typical', 'typical', 'slower']);
  assert.deepEqual([269.999, 330.001].map((x) => core.compare(x, base)), ['faster', 'slower']); // до округления
  assert.deepEqual(core.baselineOf(Array(10).fill(300)), { baselineMs: 300, toleranceMs: 30 }); // MAD = 0
});

test('10. Тот же пример через историю раундов', () => {
  const events = calibration({ values: ten, days: 3, lastDay: day0 });
  for (const [rt, status] of [[269, 'faster'], [270, 'typical'], [330, 'typical'], [331, 'slower']]) {
    const now = round({ start: day0 + DAY, rt });
    const s = statusOf([...events, now], now.id);
    assert.deepEqual([s.status, s.baselineMs, s.toleranceMs], [status, 300, 30]);
  }
});

test('Широкий разброс: допуск равен 2 × MAD', () => {
  assert.deepEqual(core.baselineOf([200, 240, 280, 300, 300, 320, 360, 400]), { baselineMs: 300, toleranceMs: 80 });
});

test('11. 10 раундов за 2 дня: сравнения нет, пока в истории не появится третий день', () => {
  const two = calibration({ values: ten, days: 2, lastDay: day0 });
  const last = core.summarize(two).at(-1);
  assert.equal(last.summary.status, 'learning');
  assert.deepEqual(last.progress, { rounds: 10, days: 2, ready: false });
  assert.equal(core.homeView(two, day0 + 13 * HOUR).line, '10 из 10 замеров · 2 из 3 дней');

  const third = round({ start: day0 + DAY + 9 * HOUR });
  const withThird = core.summarize([...two, third]).at(-1);
  assert.equal(withThird.summary.status, 'learning'); // сам он ещё не сравнивается
  assert.equal(withThird.progress.ready, true);
  const view = core.homeView([...two, third], day0 + DAY + 9 * HOUR + MIN);
  assert.equal(`${view.title} ${view.line}`, 'Готово. Следующий замер можно будет сравнить');
  assert.deepEqual([view.gem, view.lit, view.extra], ['dots', 10, 'Медиана 300 мс']);

  const fourth = round({ start: day0 + DAY + 11 * HOUR });
  assert.equal(core.summarize([...two, third, fourth]).at(-1).summary.status, 'typical');
});

test('12. Повтор через 14:59 в базу не входит, через 15:00 входит', () => {
  const first = round({ start: day0 + 10 * HOUR });
  const end = Date.parse(first.at);
  const early = round({ start: end + 15 * MIN - 1000 });
  const onTime = round({ start: end + 15 * MIN });
  assert.equal(core.summarize([first, early])[1].progress.rounds, 1);
  assert.equal(core.summarize([first, onTime])[1].progress.rounds, 2);
});

test('12. Отсчёт идёт от последнего учтённого раунда, а не от пропущенного повтора', () => {
  const first = round({ start: day0 + 10 * HOUR });
  const end = Date.parse(first.at);
  const skipped = round({ start: end + 10 * MIN });
  const next = round({ start: end + 16 * MIN });
  assert.deepEqual(core.summarize([first, skipped, next]).map((r) => r.progress.rounds), [1, 1, 2]);
});

test('Частый повтор всё равно сравнивается, но ориентир не сдвигает', () => {
  const events = calibration({ values: ten, days: 3, lastDay: day0 });
  const a = round({ start: day0 + DAY, rt: 400 });
  const b = round({ start: Date.parse(a.at) + MIN, rt: 400 });
  const c = round({ start: Date.parse(a.at) + 2 * HOUR, rt: 300 });
  const [sa, sb, sc] = core.summarize([...events, a, b, c]).slice(-3).map((r) => r.summary);
  assert.deepEqual([sa.status, sb.status], ['slower', 'slower']);
  assert.equal(sb.baselineMs, 300); // a уже учтён: медиана одиннадцати значений
  assert.equal(sc.baselineMs, 300); // b не учтён
});

test('Раунд сравнивается только с прошлым', () => {
  const events = calibration({ values: ten, days: 3, lastDay: day0 });
  const now = round({ start: day0 + DAY, rt: 300 });
  const later = Array.from({ length: 12 }, (_, i) => round({ start: day0 + (2 + i) * DAY, rt: 600 }));
  assert.deepEqual(statusOf([...events, now], now.id), statusOf([...later, now, ...events], now.id));
});

test('Раунд, который ещё не закончился к началу текущего, в ориентир не входит', () => {
  const events = calibration({ values: ten, days: 3, lastDay: day0 });
  const last = events.at(-1);
  const overlap = round({ start: Date.parse(last.at) - 10000 }); // например, две открытые вкладки
  assert.equal(statusOf([...events, overlap], overlap.id).status, 'learning'); // учтено девять из десяти
  const later = round({ start: Date.parse(last.at) });
  assert.equal(statusOf([...events, later], later.id).status, 'typical');
});

test('Сравнение идёт до округления, на экране — целые миллисекунды', () => {
  const events = calibration({ values: ten, days: 3, lastDay: day0 });
  const now = round({ start: day0 + DAY, rt: 330.4 });
  const view = core.homeView([...events, now], Date.parse(now.at) + MIN);
  assert.equal(view.title, 'Медленнее обычного');
  assert.equal(view.line, '330 мс · обычно 300 мс');
});

test('База — последние 30 учтённых раундов', () => {
  const old = Array.from({ length: 20 }, (_, i) => round({ start: day0 + i * DAY, rt: 600 }));
  const recent = Array.from({ length: 30 }, (_, i) => round({ start: day0 + (20 + i) * DAY, rt: 300 }));
  const now = round({ start: day0 + 60 * DAY, rt: 300 });
  // В окне из 30 значений медиана меняется ровно на 15 старых и 15 новых
  for (const [count, expected] of [[14, 600], [15, 450], [16, 300], [30, 300]]) {
    assert.equal(statusOf([...old, ...recent.slice(0, count), now], now.id).baselineMs, expected);
  }
});

test('13. После калибровки касаниями у клавиатуры отдельное знакомство', () => {
  const events = calibration({ values: ten, days: 3, lastDay: day0 });
  const key = round({ start: day0 + DAY, input: 'keyboard' });
  const touch = round({ start: day0 + DAY + HOUR });
  const [k, t] = core.summarize([...events, key, touch]).slice(-2);
  assert.deepEqual([k.summary.status, k.progress.rounds, k.progress.days], ['learning', 1, 1]);
  assert.equal(t.summary.status, 'typical');
});

test('Удаление раунда пересчитывает всё, что после него', () => {
  const events = calibration({ values: ten, days: 3, lastDay: day0 });
  const now = round({ start: day0 + DAY });
  assert.equal(statusOf([...events, now], now.id).status, 'typical');
  assert.equal(statusOf([...events.slice(1), now], now.id).status, 'learning');
});

test('24. Отметка не меняет ни медиану, ни ориентир, ни качество', () => {
  const events = calibration({ values: ten, days: 3, lastDay: day0 });
  const slow = round({ start: day0 + DAY, rt: 352 });
  const before = statusOf([...events, slow], slow.id);
  const after = statusOf([...events, slow, mark(Date.parse(slow.at) + MIN)], slow.id);
  assert.deepEqual(after, before);
  assert.equal(before.status, 'slower');
});

// ---------- Экран ----------

const fresh = (rt) => {
  const events = calibration({ values: ten, days: 3, lastDay: day0 });
  const last = round({ start: day0 + DAY + 19.65 * HOUR, rt });
  return { events: [...events, last], last, end: Date.parse(last.at) };
};

test('Тексты и уровни из таблицы 3.3', () => {
  const pick = ({ gem, title, line, extra }) => [gem, title, line, extra ?? ''];
  const view = (rt) => { const { events, end } = fresh(rt); return pick(core.homeView(events, end + MIN)); };
  assert.deepEqual(view(304), ['mid', 'В твоём обычном диапазоне', '304 мс · обычно 300 мс', '']);
  assert.deepEqual(view(352), ['low', 'Медленнее обычного', '352 мс · обычно 300 мс', 'Можно сделать паузу']);
  assert.deepEqual(view(248), ['high', 'Быстрее обычного', '248 мс · обычно 300 мс', '']);
  const four = [0, 1, 1, 1].map((d, i) => round({ start: day0 + d * DAY + (9 + i) * HOUR, rt: 312 }));
  assert.deepEqual(pick(core.homeView(four, day0 + DAY + 12.6 * HOUR)), ['dots', 'Знакомимся с твоей реакцией', '4 из 10 замеров · 2 из 3 дней', 'Медиана 312 мс']);
  const missed = round({ start: day0, rts: [300, 'miss', 300, 'miss', 300, 'miss', 300, 300] });
  assert.deepEqual(pick(core.homeView([missed], day0 + MIN)), ['matte', 'Замер не удалось сравнить', 'Поймано 5 из 8 искр', '']);
  const janky = round({ start: day0, rts: [...Array(3).fill({ rt: 300, issue: true }), 300, 300, 300, 300, 300] });
  assert.equal(core.homeView([janky], day0 + MIN).line, 'Браузер задержал показ сигнала');
});

test('17. Через 2 часа уровень скрыт, старый результат датирован', () => {
  const { events, end } = fresh(304);
  assert.equal(core.homeView(events, end + 2 * HOUR - 1).gem, 'mid');
  const old = core.homeView(events, end + 2 * HOUR);
  assert.equal(old.gem, 'dim');
  assert.match(old.title, /^Последний замер (сегодня|вчера) в \d\d:\d\d$/);
  assert.equal(old.line, 'В твоём обычном диапазоне');
});

test('Отметка после раунда скрывает уровень, следующий раунд возвращает', () => {
  const { events, end } = fresh(352);
  const m = mark(end + 5 * MIN);
  const marked = core.homeView([...events, m], end + 6 * MIN);
  assert.equal(marked.gem, 'dim');
  assert.match(`${marked.title} ${marked.line}`, /^Сил больше нет( · отмечено в | Отмечено (вчера|\d+ \S+) в )\d\d:\d\d ?$/);
  const next = round({ start: end + 30 * MIN, rt: 300 });
  assert.equal(core.homeView([...events, m, next], end + 32 * MIN).gem, 'mid');
});

test('Отметка: сегодня одной строкой, раньше — с датой', () => {
  const stampAt = (...when) => ({ ...mark(0), ...core.stamp(new Date(...when).getTime()) });
  const time = new Date(2026, 11, 25, 18).getTime();
  const pick = ({ title, line }) => [title, line];
  assert.deepEqual(pick(core.homeView([stampAt(2026, 11, 25, 17, 25)], time)), ['Сил больше нет · отмечено в 17:25', '']);
  assert.deepEqual(pick(core.homeView([stampAt(2026, 11, 24, 21, 0)], time)), ['Сил больше нет', 'Отмечено вчера в 21:00']);
  assert.deepEqual(pick(core.homeView([stampAt(2026, 11, 2, 9, 5)], time)), ['Сил больше нет', 'Отмечено 2 декабря в 09:05']);
});

test('Отметка без единого раунда: пустой контур и полная инструкция', () => {
  const view = core.homeView([mark(day0 + 17 * HOUR)], day0 + 17 * HOUR + MIN);
  assert.equal(view.gem, 'empty');
  assert.equal(view.hint, 'full');
  assert.equal(view.start, 'Начать · ≈30 секунд');
  assert.equal(view.note, false);
});

test('Сегодня, вчера и дата считаются по местной дате события', () => {
  const { stamp } = core;
  const time = new Date(2026, 11, 25, 0, 30).getTime();
  const at = (ms) => ({ ...round({ start: 0 }), ...stamp(ms) });
  const title = (ms) => core.homeView([at(ms)], time).title;
  assert.equal(title(new Date(2026, 11, 24, 21, 5).getTime()), 'Последний замер вчера в 21:05');
  assert.equal(title(new Date(2026, 11, 21, 19, 40).getTime()), 'Последний замер 21 декабря в 19:40');
  assert.equal(title(new Date(2025, 10, 3, 8, 7).getTime()), 'Последний замер 3 ноября 2025 в 08:07');
  assert.equal(core.homeView([at(new Date(2026, 11, 24, 23, 50).getTime())], time).when, 'Замер вчера в 23:50');
});

test('Смена часового пояса не меняет время и дату прошлых событий', () => {
  const tokyo = round({ start: Date.UTC(2026, 11, 20, 18), offset: 540 }); // 03:00 21 декабря по Токио
  const [group] = core.historyView([tokyo], Date.UTC(2026, 11, 28));
  assert.equal(group.date, '2026-12-21');
  assert.equal(group.name, '21 декабря');
  assert.equal(group.rows[0].time, '03:00');
});

test('История: новые сверху, по датам, со всеми фактами', () => {
  const a = round({ start: day0 + 9 * HOUR, rts: [{ rt: 301, early: 1 }, 'miss', 303, 304, 305, 306, 307, 308] });
  const b = mark(day0 + 20 * HOUR);
  const c = round({ start: day0 + DAY + 9 * HOUR, rts: Array(8).fill('miss') });
  const groups = core.historyView([a, b, c], day0 + 10 * DAY);
  assert.deepEqual(groups.map((g) => g.rows.map((r) => r.id)), [[c.id], [b.id, a.id]]);
  assert.equal(groups[0].rows[0].facts, 'Нет медианы · 0 из 8 искр · фальстартов 0');
  assert.deepEqual([groups[1].rows[0].title, groups[1].rows[0].facts], ['Сил больше нет', '']);
  assert.equal(groups[1].rows[1].facts, '305 мс · 7 из 8 искр · фальстартов 1');
});

// ---------- Выгрузка ----------

test('19. JSON: порядок, сводки, null вне сравнения, без дубликатов', () => {
  const events = calibration({ values: ten, days: 3, lastDay: day0 });
  const slow = round({ start: day0 + DAY, rt: 352 });
  const bad = round({ start: day0 + DAY + HOUR, rts: Array(8).fill('miss') });
  const m = mark(day0 + DAY + 2 * HOUR);
  const all = [m, bad, slow, ...events, slow];
  const file = JSON.parse(JSON.stringify(core.buildExport(all, day0 + 2 * DAY)));
  assert.deepEqual(Object.keys(file), ['schemaVersion', 'scoringVersion', 'exportedAt', 'events', 'summaries']);
  assert.deepEqual([file.schemaVersion, file.scoringVersion], [1, 'relative-median-v1']);
  assert.equal(file.events.length, 13);
  assert.equal(file.summaries.length, 12);
  assert.deepEqual(file.events.map((e) => e.at), file.events.map((e) => e.at).sort());
  for (const s of file.summaries) {
    assert.deepEqual(Object.keys(s), ['roundId', 'validHits', 'falseStarts', 'medianMs', 'baselineMs', 'toleranceMs', 'status']);
    if (['learning', 'unreliable'].includes(s.status)) assert.deepEqual([s.baselineMs, s.toleranceMs], [null, null]);
  }
  const s = file.summaries.find((x) => x.roundId === slow.id);
  assert.deepEqual([s.status, s.medianMs, s.baselineMs, s.toleranceMs], ['slower', 352, 300, 30]);
});

test('JSON: при равном времени порядок по id', () => {
  const m1 = { ...mark(day0), id: 'b' };
  const m2 = { ...mark(day0), id: 'a' };
  assert.deepEqual(core.buildExport([m1, m2], day0).events.map((e) => e.id), ['a', 'b']);
});

test('Имя файла и местная дата события', () => {
  assert.equal(core.exportName(new Date(2026, 11, 5, 7, 9).getTime()), 'mana-keeper-2026-12-05-0709.json');
  const s = core.stamp(new Date(2026, 0, 1, 0, 5).getTime());
  assert.equal(s.localDate, '2026-01-01');
  assert.equal(s.offsetMinutes, 0 - new Date(2026, 0, 1).getTimezoneOffset());
  assert.ok(Object.is(core.stamp(Date.UTC(2026, 0, 1)).offsetMinutes, 0) || s.offsetMinutes !== 0); // не «минус ноль»
});

test('Большая история считается быстро', () => {
  const many = Array.from({ length: 5000 }, (_, i) => round({ start: day0 + i * 4 * HOUR, rt: 280 + (i % 40), id: nextId() }));
  const from = performance.now();
  core.summarize(many);
  assert.ok(performance.now() - from < 1500);
});
