// Общие помощники тестов. Тестовые данные живут только здесь, в index.html их нет.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

export const INDEX = fileURLToPath(new URL('../index.html', import.meta.url));

/** Берёт блок расчётов прямо из index.html, чтобы проверять тот же код, который работает на странице. */
export function loadCore() {
  const html = readFileSync(INDEX, 'utf8');
  const [, code] = html.match(/<script id="mk-core">([\s\S]*?)<\/script>/);
  new Function(code)();
  return globalThis.ManaCore;
}

/** Локальный сервер: постоянный адрес нужен, чтобы IndexedDB вела себя как на хостинге. */
export async function serve() {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(readFileSync(INDEX));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://localhost:${server.address().port}/`, hits, close: () => server.close() };
}

let serial = 0;
export const nextId = () => {
  serial += 1;
  return `00000000-0000-4000-8000-${String(serial).padStart(12, '0')}`;
};

const MIN = 60 * 1000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** Дата и смещение в поясе с фиксированным сдвигом, чтобы тесты не зависели от пояса машины. */
export function at(time, offsetMinutes = 120) {
  return {
    at: new Date(time).toISOString(),
    localDate: new Date(time + offsetMinutes * MIN).toISOString().slice(0, 10),
    offsetMinutes,
  };
}

/**
 * Раунд для истории. rts — 8 значений: число (hit), 'miss' или { rt, issue, early, premature }.
 * Короткая запись rt: 300 означает восемь ответов по 300 мс.
 */
export function round({ start, rt = 300, rts = Array(8).fill(rt), input = 'touch', id = nextId(), length = 30150, offset = 120 }) {
  const trials = rts.map((value, i) => {
    const v = typeof value === 'object' ? value : { rt: value };
    const miss = v.rt === 'miss';
    return {
      index: i + 1,
      waitMs: 3250,
      shownAtMs: 700 + 3250 + i * 3700,
      earlyTaps: v.early ?? 0,
      result: miss ? 'miss' : v.premature ? 'premature' : 'hit',
      rtMs: miss ? null : v.rt,
      clock: miss ? null : 'event',
      timingIssue: v.issue ?? false,
    };
  });
  return {
    id, kind: 'round', ...at(start + length, offset), protocol: 'spark-8-v1',
    startedAt: new Date(start).toISOString(), durationMs: length, input, trials,
  };
}

export const mark = (time, offset = 120) => ({ id: nextId(), kind: 'depleted', ...at(time, offset) });

/** count пригодных раундов, по perDay в день с шагом в час, последний день — lastDay. */
export function calibration({ values, days, lastDay, input = 'touch', hour = 8 }) {
  const perDay = Math.ceil(values.length / days);
  return values.map((rt, i) => {
    const day = Math.floor(i / perDay);
    return round({ start: lastDay - (days - 1 - day) * DAY + (hour + (i % perDay)) * HOUR, rt, input });
  });
}

/** Полночь сегодняшнего дня по местному времени машины. */
export const localMidnight = (time = Date.now()) => new Date(time).setHours(0, 0, 0, 0);

/** Управляемые часы и покадровый прогон одного раунда без реального ожидания. */
export function rig(core, { waits = Array(8).fill(3250), id = 'r', wall = Date.UTC(2026, 11, 25, 10), step = 1 } = {}) {
  const log = { signal: false, signals: [], waits: [], ticks: 0, done: [] };
  let t = 5000;
  const t0 = t;
  const game = core.createRound({
    id, waits,
    now: () => t,
    wall: () => wall + (t - t0),
    onWait: (n) => log.waits.push(n),
    onSignal: (on) => { log.signal = on; if (on) log.signals.push(t - t0); },
    onTrial: (n) => { log.ticks = n; },
    onDone: (event) => log.done.push(event),
  });
  return {
    game, log,
    get t() { return t; },
    /** Идёт кадрами по step мс. */
    run(duration) { for (const end = t + duration; t < end;) { t = Math.min(end, t + step); game.frame(); } },
    /** Время идёт, а кадров нет. */
    freeze(duration) { t += duration; },
    toState(state) { let guard = 0; while (game.state !== state) { this.run(step); guard += 1; if (guard > 1e6) throw new Error(`не дождались ${state}`); } },
    tap(kind = 'touch', stampAt = t) { game.press(kind, stampAt); },
    /** Дождаться искры и ответить через rt мс. */
    answer(rt, kind = 'touch') { this.toState('signal'); this.run(rt); this.tap(kind); },
    miss() { this.toState('signal'); this.run(1500); },
  };
}
