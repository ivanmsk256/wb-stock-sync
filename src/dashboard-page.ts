export const dashboardPage = String.raw`<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WB Stock Sync</title>
<style>
  :root { color-scheme: light; font-family: system-ui, sans-serif; color: #172433; background: #edf2f5; }
  * { box-sizing: border-box; }
  body { margin: 0; }
  header { background: #152b3c; color: #fff; padding: 1.6rem max(1rem, calc((100% - 1152px) / 2)); }
  h1, h2, p { margin: 0; }
  h1 { font-size: clamp(1.7rem, 3vw, 2.45rem); letter-spacing: -.025em; }
  h2 { font-size: 1.16rem; }
  header p { color: #c9d8e6; margin: .35rem 0 0; }
  main { width: min(1152px, calc(100% - 2rem)); margin: 1.3rem auto 3rem; display: grid; gap: 1rem; }
  section { min-width: 0; background: #fff; border: 1px solid #d5dfe6; border-radius: .8rem; padding: 1.15rem; }
  .heading { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: .6rem; }
  #health { padding: .3rem .6rem; background: #fff0d6; color: #663b08; border-radius: .4rem; font-weight: 650; }
  #health[data-ok="true"] { background: #def5eb; color: #145844; }
  dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: .8rem; margin: .95rem 0 0; }
  dl div { padding: .55rem .65rem; background: #f3f6f8; border-radius: .4rem; }
  dt, .muted { color: #4a5c6e; font-size: .88rem; }
  dd { margin: .2rem 0 0; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
  #counts dd { font-size: 1.45rem; font-weight: 650; }
  .controls, .pages { margin: .9rem 0; display: flex; align-items: end; gap: .6rem; flex-wrap: wrap; }
  label { display: grid; gap: .25rem; font-size: .9rem; }
  input, select, button { font: inherit; color: inherit; background: #fff; min-height: 2.25rem; max-width: 100%; padding: .35rem .65rem; border: 1px solid #7d8f9d; border-radius: .35rem; }
  button { cursor: pointer; }
  button:disabled { color: #627588; cursor: default; background: #f3f6f8; }
  :focus-visible { outline: 3px solid #005faf; outline-offset: 3px; }
  .scroll { overflow: auto; }
  table { width: 100%; border-collapse: collapse; font-size: .9rem; }
  th, td { text-align: left; vertical-align: top; padding: .55rem .6rem; border-bottom: 1px solid #d7e1e7; overflow-wrap: anywhere; }
  th { background: #eff4f7; font-weight: 650; white-space: nowrap; }
  td:nth-child(n+3):nth-child(-n+6) { font-variant-numeric: tabular-nums; }
  td:last-child { min-width: 12rem; }
  summary { cursor: pointer; min-height: 1.5rem; }
  #run { overflow-wrap: anywhere; }
</style>
</head>
<body>
<header><h1>WB Stock Sync</h1><p>Учебный FBS-склад 132428</p></header>
<main>
  <section aria-labelledby="sync-title">
    <div class="heading"><h2 id="sync-title">Синхронизация</h2><p id="health" role="status">Загрузка</p></div>
    <dl id="overview"></dl>
  </section>
  <section aria-labelledby="counts-title">
    <h2 id="counts-title">Результаты прохода</h2>
    <dl id="counts"></dl>
  </section>
  <section aria-labelledby="positions-title">
    <div class="heading"><h2 id="positions-title">Диагностика позиций</h2><p id="run" class="muted"></p></div>
    <div class="controls">
      <label>Артикул, баркод или chrtID<input id="search" type="search"></label>
      <label>Позиции<select id="filter"><option value="all">Все</option><option value="issues">С замечаниями</option></select></label>
    </div>
    <div class="scroll" tabindex="0" role="region" aria-label="Таблица позиций">
      <table>
        <thead><tr><th scope="col">chrtID</th><th scope="col">Артикул / баркоды</th><th scope="col">Цель</th>
          <th scope="col">До записи</th><th scope="col">Контрольный POST</th>
          <th scope="col">Пакет</th><th scope="col">Состояние и CSV</th></tr></thead>
        <tbody id="positions"></tbody>
      </table>
    </div>
    <div class="pages"><button id="prev" type="button">Назад</button><button id="next" type="button">Далее</button><span id="range"></span></div>
  </section>
</main>
<script>
  const el = (id) => document.getElementById(id);
  const dash = '—';
  const labels = {
    ok: 'В норме', partial: 'Частичный результат', blocked: 'Заблокирован', failed: 'Ошибка',
    no_success: 'Ожидание успешного прохода', stale: 'CSV устарел', stopping: 'Остановка',
    deadline: 'Срок прохода превышен', success_expired: 'Давно не было успешного прохода',
    missing: 'CSV отсутствует', unreadable: 'CSV недоступен', empty: 'CSV пуст', changed: 'CSV изменился',
    invalid_csv: 'Ошибка структуры CSV', invalid_encoding: 'Неверная кодировка CSV',
    invalid_header: 'Неверный заголовок CSV', not_a_file: 'Путь CSV не является файлом',
    snapshot: 'Проверка CSV', progress: 'Локальный прогресс', warehouse: 'Проверка склада',
    catalog: 'Загрузка каталога', targets: 'Расчёт целей', compare: 'Сравнение с WB',
    write: 'Запись в WB', verify: 'Контрольное чтение', recover: 'Восстановление',
    already_done: 'Завершено ранее', matched: 'Совпало', planned: 'Запланировано',
    confirmed: 'Подтверждено', unknown: 'Факт неизвестен', read_failed: 'Ошибка чтения',
    unverified: 'Исход не подтверждён', rejected: 'Отклонено', deferred: 'Отложено', skipped: 'Пропущено',
    wrong_column_count: 'Число столбцов', invalid_barcode: 'Невалидный баркод',
    invalid_amount: 'Невалидное количество', duplicate_barcode: 'Повтор баркода',
    unknown_barcode: 'Баркод отсутствует в WB', ambiguous_barcode: 'Неоднозначный баркод',
    partial_target: 'Частичная сумма', amount_out_of_range: 'Количество вне диапазона',
    unsafe_sum: 'Потеря точности суммы', stock_conflicting_amounts: 'WB вернул разные количества',
    stock_missing: 'WB не вернул остаток', stock_invalid_amount: 'WB вернул невалидный остаток',
    verification_mismatch: 'Контрольный остаток отличается от цели',
    verification_unavailable: 'Контрольный остаток неизвестен',
    no_target: 'Нет пригодного вклада', state_load: 'Файл прогресса недоступен или повреждён',
    state_mode: 'Файл прогресса от другого режима', state_save: 'Ошибка сохранения прогресса',
    access_denied: 'Доступ к WB отклонён', network: 'Ошибка сети', timeout: 'Тайм-аут WB'
  };
  const label = (value) => Object.hasOwn(labels, value) ? labels[value] : value ?? dash;
  const reasonLabel = (reason) => {
    const match = /^(.*): (missing|invalid|duplicate|ambiguous)$/.exec(reason);
    if (!match) return label(reason);
    const missing = { missing: 'нет строки', invalid: 'ошибка строки', duplicate: 'повтор', ambiguous: 'неоднозначный баркод' };
    return match[1] + ' · ' + missing[match[2]];
  };
  const date = (value) => value == null ? dash : new Date(value).toLocaleString('ru-RU');
  const seconds = (value) => value == null ? dash : (value / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' с';
  const countLabels = {
    rows: 'Строк в CSV', processedRows: 'Строк в расчёте', skippedRows: 'Строк пропущено',
    uniqueIds: 'Уникальных ID', unchanged: 'Без изменений', planned: 'Запланировано',
    sent: 'Отправлено', accepted: 'Принято по HTTP', confirmed: 'Подтверждено',
    skipped: 'Позиций пропущено', errors: 'Позиций с ошибкой', uncertain: 'Исход неопределён'
  };
  let diagnostics = [];
  let page = 0;
  const pageSize = 25;

  function definitionList(id, entries) {
    el(id).replaceChildren(...entries.map(([key, value]) => {
      const box = document.createElement('div');
      const name = document.createElement('dt');
      const data = document.createElement('dd');
      name.textContent = key;
      data.textContent = value ?? dash;
      box.append(name, data);
      return box;
    }));
  }

  function renderRows() {
    const query = el('search').value.trim().toLowerCase();
    const issues = el('filter').value === 'issues';
    const rows = diagnostics.filter((item) => (!issues || item.reasons.length > 0) &&
      [item.chrtId, item.vendorCode, ...item.barcodes].some((value) => String(value ?? '').toLowerCase().includes(query)));
    page = Math.min(page, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
    const start = page * pageSize;
    const data = rows.slice(start, start + pageSize).map((item) => {
      const row = document.createElement('tr');
      const article = [item.vendorCode, ...item.barcodes].filter(Boolean).join(' / ');
      for (const value of [item.chrtId, article || null, item.expected,
        item.previousAmount, item.verificationAmount, item.position?.batch]) {
        row.insertCell().textContent = value ?? dash;
      }
      const cell = row.insertCell();
      cell.textContent = [label(item.status), ...item.reasons.map(reasonLabel)].join(' · ');
      if (item.rows.length) {
        const detail = document.createElement('details');
        const summary = document.createElement('summary');
        const list = document.createElement('ul');
        summary.textContent = 'Строки CSV (' + item.rows.length + ')';
        for (const input of item.rows) {
          const entry = document.createElement('li');
          entry.textContent = input.line + ': ' + (input.rawBarcode ?? dash) + ' · ' + (input.rawAmount ?? dash);
          list.append(entry);
        }
        detail.append(summary, list);
        cell.append(detail);
      }
      return row;
    });
    el('positions').replaceChildren(...data);
    el('prev').disabled = start === 0;
    el('next').disabled = start + pageSize >= rows.length;
    el('range').textContent = rows.length ? (start + 1) + '–' + Math.min(start + pageSize, rows.length) + ' из ' + rows.length : 'Позиций нет';
  }

  function setHealth(ok, text) {
    el('health').dataset.ok = ok;
    if (el('health').textContent !== text) el('health').textContent = text;
  }

  let lastRun;
  async function refresh() {
    try {
      const response = await fetch('/api/status', { signal: AbortSignal.timeout(4500) });
      if (!response.ok) throw new Error('status');
      const state = await response.json();
      const report = state.report;
      setHealth(state.health.ok, label(state.health.reason));
      definitionList('overview', [
        ['Режим', [state.mode.once ? 'Один проход' : 'Периодический', state.mode.dryRun ? 'dry-run' : null,
          state.mode.control ? 'контроль' : null].filter(Boolean).join(' · ')],
        ['Этап', state.active ? label(state.active.stage) : 'Ожидание'],
        ['Последняя попытка', date(state.lastAttemptAt)],
        [state.mode.dryRun ? 'Последний успешный план' : 'Последний успех', date(state.mode.dryRun ? state.lastPlanAt : state.lastSuccessAt)],
        ['Длительность', seconds(state.active?.durationMs ?? state.lastDurationMs)],
        ['Следующий тик', date(state.nextTickAt)],
        ['CSV изменён', date(state.csv.mtime)], ['Возраст CSV', seconds(state.csv.ageMs)],
        ['Проблема CSV', label(state.csv.problem)], ['Ошибка прохода', label(report?.error?.code)]
      ]);
      if (lastRun !== report?.runId || el('counts').childElementCount === 0) {
        lastRun = report?.runId;
        definitionList('counts', Object.entries(countLabels).map(([key, title]) => [title, report?.counts[key]]));
        diagnostics = report?.diagnostics ?? [];
        el('run').textContent = lastRun ? 'runId ' + lastRun : '';
        renderRows();
      }
    } catch {
      setHealth(false, 'Связь с сервисом потеряна');
    }
  }
  el('search').addEventListener('input', () => { page = 0; renderRows(); });
  el('filter').addEventListener('change', () => { page = 0; renderRows(); });
  el('prev').addEventListener('click', () => { page--; renderRows(); });
  el('next').addEventListener('click', () => { page++; renderRows(); });
  refresh();
  setInterval(refresh, 5000);
</script>
</body>
</html>`
