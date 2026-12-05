import type { AuditResult } from './wb-audit.js'

const number = new Intl.NumberFormat('ru-RU')
const moscow = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Europe/Moscow',
})

const issueLabels: Record<string, string> = {
  emptyAmount: 'Пустой остаток',
  nonNumericAmount: 'Нечисловой остаток',
  negativeAmount: 'Отрицательный остаток',
  fractionalAmount: 'Дробный остаток',
  unsafeAmount: 'Остаток вне точно представимого диапазона',
  invalidBarcode: 'Некорректный баркод',
  wrongColumnCount: 'Неверное количество колонок',
  invalidNmId: 'Некорректный или отсутствующий nmID',
  invalidVendorCode: 'Некорректный или отсутствующий артикул продавца',
  missingSizes: 'Пустой или отсутствующий массив размеров',
  invalidChrtId: 'Некорректный или отсутствующий chrtID',
  noBarcodes: 'Размер без валидных баркодов',
  invalidBarcodes: 'Некорректные элементы массива баркодов',
  repeatedBarcodeWithinSize: 'Повтор баркода внутри размера',
}

function fmt(value: number): string {
  return number.format(value)
}

function code(value: unknown): string {
  const escaped = String(value).replace(/[\r\n]/g, ' ').replaceAll('|', '\\|').replaceAll('`', 'ʼ')
  return `${'\x60'}${escaped}${'\x60'}`
}

function examples(values: readonly unknown[], limit = 5): string {
  return values.length ? values.slice(0, limit).map(code).join(', ') : '—'
}

function labeledExample(count: number, example: string): string {
  return count ? `${fmt(count)}. Например, ${example}.` : '0.'
}

export function renderReport(result: AuditResult): string {
  const { csv, manualEvidence: manual, wb } = result
  const lines = [
    '# Read-only аудит Wildberries', '',
    `Запуск ${moscow.format(new Date(result.startedAt))} МСК. Завершение ${moscow.format(new Date(result.finishedAt))} МСК.`,
    '',
    result.status === 'complete' ? '**Статус — чтение каталога и обоих складов завершено.**'
      : `**Статус — ${result.status === 'partial' ? 'чтение WB выполнено частично' : 'чтение WB не завершено'}.** ${result.reason ?? ''}`,
    '', '## Складская выгрузка', '',
    `В ${code('stocks.csv')} строк данных — ${fmt(csv.rows)}, уникальных баркодов — ${fmt(csv.uniqueBarcodes)}. Строки по формату — ${fmt(csv.validRows)} корректных и ${fmt(csv.invalidRows)} некорректных. Нулевой остаток в ${fmt(csv.zeroRows)} корректных строках.`,
    '',
    'Счётчик корректных строк учитывает повторы. Корректная строка содержит две колонки, непустой баркод без краевых пробелов и неотрицательный целый остаток в точно представимом диапазоне. Баркоды сопоставлялись как строки с точным совпадением.', '',
    '| Аномалия | Строк | Баркод, исходное значение и номер строки |',
    '|---|---:|---|',
    ...csv.anomalies.map(({ issue, count, rows }) =>
      `| ${issueLabels[issue] ?? issue} | ${fmt(count)} | ${rows.slice(0, 10).map(row =>
        `${code(row.rawBarcode ?? 'нет поля')} → ${code(row.rawAmount === '' ? 'пусто' : row.rawAmount ?? 'нет поля')} (стр. ${row.line})`).join(', ')} |`),
    ...(csv.anomalies.length ? [] : ['| Аномалии отсутствуют | 0 | — |']),
    '',
    `Число баркодов с одинаковыми повторами — ${fmt(csv.identicalDuplicates.length)}, с конфликтующими — ${fmt(csv.conflictingDuplicates.length)}. Классификация основана на точном совпадении исходных значений.`,
    '',
    ...[...csv.identicalDuplicates, ...csv.conflictingDuplicates].slice(0, 10).map(group =>
      `- ${code(group.barcode)} — ${group.rows.map(row => `${code(row.rawAmount ?? 'нет поля')} (стр. ${row.line})`).join(', ')}.`),
    '', 'Пустые, текстовые, отрицательные и дробные значения требуют согласованной обработки. Суммирование повторов могло бы завысить доступный остаток. При конфликте итог также зависит от порядка строк, если брать первое или последнее значение.', '',
    '## Каталог WB и сопоставление', '',
  ]

  if (wb.catalog && wb.match) {
    const { catalog, match } = wb
    lines.push(
      `Страниц прочитано — ${fmt(wb.pages.length)}. Карточек в ответах — ${fmt(catalog.receivedCards)}, уникальных nmID — ${fmt(catalog.uniqueNmIds)}. Записей размеров — ${fmt(catalog.sizes)}, уникальных chrtID — ${fmt(catalog.uniqueChrtIds)}, уникальных баркодов — ${fmt(catalog.uniqueBarcodes)}.`,
      '',
      wb.catalogComplete
        ? `Размер последней страницы — ${fmt(wb.pages.at(-1)?.count ?? 0)} при лимите 100 карточек. Метод охватывает каталог без карточек в корзине. [Документация карточек WB](https://dev.wildberries.ru/docs/openapi/item-management)`
        : 'Каталог прочитан частично. Показатели относятся к полученным карточкам.',
      '',
      `- Размеров с несколькими баркодами — ${labeledExample(catalog.sizesWithMultipleBarcodes.length, catalog.sizesWithMultipleBarcodes.slice(0, 3).map(size => `${code(size.vendorCode ?? 'без артикула')} / ${code(size.techSize ?? '?')} / ${code(size.chrtId ?? '?')} (${examples(size.barcodes)})`).join(', '))}`,
      `- Баркодов, связанных с несколькими chrtID — ${labeledExample(catalog.barcodesWithMultipleChrtIds.length, catalog.barcodesWithMultipleChrtIds.slice(0, 3).map(item => `${code(item.barcode)} → ${examples(item.chrtIds)}`).join(', '))}`,
      `- Повторяющихся nmID — ${fmt(catalog.repeatedNmIds.length)}, chrtID — ${fmt(catalog.repeatedChrtIds.length)}, артикулов продавца — ${fmt(catalog.repeatedVendorCodes.length)}.`,
      '',
    )

    const anomalies = new Map<string, typeof catalog.anomalies>()
    for (const anomaly of catalog.anomalies) {
      const group = anomalies.get(anomaly.kind) ?? []
      group.push(anomaly)
      anomalies.set(anomaly.kind, group)
    }
    const relevantIssues = ['invalidNmId', 'invalidVendorCode', 'missingSizes', 'invalidChrtId', 'noBarcodes',
      'invalidBarcodes', 'repeatedBarcodeWithinSize']
    for (const kind of relevantIssues) {
      const group = anomalies.get(kind) ?? []
      const sample = group.slice(0, 3).map(entry =>
        `карточка № ${entry.card}, nmID ${code(entry.nmId ?? '?')}${entry.size ? `, размер № ${entry.size}` : ''}`)
      lines.push(`- ${issueLabels[kind]} — ${labeledExample(group.length, sample.join(' / '))}`)
    }

    lines.push(
      '',
      '| Сопоставление по баркоду | Количество | Примеры |', '|---|---:|---|',
      `| В обеих системах | ${fmt(match.both.length)} | ${examples(match.both)} |`,
      `| Только в CSV | ${match.onlyCsv ? fmt(match.onlyCsv.length) : 'не установлено'} | ${examples(match.onlyCsv ?? [])} |`,
      `| Только в WB | ${fmt(match.onlyWb.length)} | ${examples(match.onlyWb)} |`,
      `| Баркоды с неоднозначным соответствием | ${fmt(match.ambiguousBarcodes.length)} | ${examples(match.ambiguousBarcodes.map(entry => entry.barcode))} |`,
      `| Размеры, у которых несколько баркодов есть в CSV | ${fmt(match.sizesWithSeveralBarcodesInCsv.length)} | chrtID ${examples(match.sizesWithSeveralBarcodesInCsv.map(size => size.chrtId ?? '?'))} |`,
      `| Размеры, у которых только часть баркодов есть в CSV | ${fmt(match.sizesWithPartialCsvCoverage.length)} | chrtID ${examples(match.sizesWithPartialCsvCoverage.map(size => size.chrtId ?? '?'))} |`,
      '',
      'Наличие баркода в CSV учитывается независимо от корректности его остатка. Показатели по размерам могут пересекаться. Баркод с несколькими связями может направить остаток не на тот размер, а неполное покрытие баркодов оставляет неясным доступное количество по всему размеру.',
    )
  } else {
    lines.push('За текущий запуск страницы каталога не получены. Количество карточек, глобальное пересечение баркодов и неоднозначные соответствия во всём каталоге пока не установлены.')
  }

  lines.push('', '## Остатки по складам', '',
    'Единица чтения — уникальный chrtId каталога. Положительные остатки считаются по ID, для которых вернулось хотя бы одно положительное значение. Идентификатор без строки в успешном пакете имеет неизвестный остаток. Вторая категория охвата — идентификаторы, для которых отсутствует успешный ответ на пакет.',
    '',
    'Сравнение с CSV выполнено при единственной связи между размером и баркодом, одной корректной строке CSV и одной корректной записи склада для этого chrtId. Разность вычисляется как WB минус CSV. Сравнение по складам показывает расхождения, которые нужно интерпретировать после подтверждения назначения выгрузки.', '',
    '| Склад | Пакетов / ID | Возвращено строк / ID | ID с валидным / положительным остатком | Без записи / без успешного запроса | Совпало / разошлось |',
    '|---|---:|---:|---:|---:|---:|',
  )

  for (const warehouse of wb.warehouses) {
    const { stocks } = warehouse
    const name = `${warehouse.name} (${warehouse.id})`
    if (!stocks) {
      lines.push(`| ${name} | — | — | — | — | — |`)
      continue
    }
    const formatPair = (a: number, b: number) => `${fmt(a)} / ${fmt(b)}`
    lines.push(
      `| ${name} | ${formatPair(warehouse.batches, stocks.requestedIds.length)} | ${formatPair(stocks.receivedRows, stocks.uniqueReturnedIds)} | ${formatPair(stocks.uniqueIdsWithValidAmount, stocks.uniqueIdsWithPositiveAmount)} | ${formatPair(stocks.missingIds.length, stocks.unqueriedIds.length)} | ${formatPair(stocks.comparison.matches.length, stocks.comparison.differences.length)} |`,
    )
  }

  for (const warehouse of wb.warehouses) {
    const { stocks } = warehouse
    if (!stocks) continue
    lines.push('', `### ${warehouse.name} (${warehouse.id})`, '',
      `- Охват — ${warehouse.complete ? 'все идентификаторы каталога' : 'часть каталога'}. Из сравнения исключены ${fmt(stocks.comparison.excluded)} ID в прочитанных пакетах.`,
      `- ID без строки в успешном ответе — ${labeledExample(stocks.missingIds.length, examples(stocks.missingIds))}`,
      `- ID с одинаковыми повторами — ${labeledExample(new Set(stocks.identicalDuplicates.map(row => row.chrtId)).size, stocks.identicalDuplicates.slice(0, 4).map(row => `${code(row.chrtId)} → ${row.count} × ${row.amount}`).join(', '))}`,
      `- ID с конфликтующими остатками — ${labeledExample(stocks.conflicts.length, stocks.conflicts.slice(0, 4).map(row => `${code(row.chrtId)} → ${examples(row.amounts.map(amount => amount.amount))}`).join(', '))}`,
      `- Некорректные или незапрошенные строки ответа — ${labeledExample(stocks.invalidRows.length, stocks.invalidRows.slice(0, 4).map(row => `пакет ${row.batch}, строка ${row.row}, ${code(row.reason)}`).join(', '))}`,
      `- Примеры расхождений — ${stocks.comparison.differences.length ? stocks.comparison.differences.slice(0, 5).map(row => `${code(row.chrtId)} (баркод ${code(row.barcode)}, CSV ${row.csvAmount}, WB ${row.wbAmount})`).join(', ') : '—'}.`,
      '',
      'Количество строк остатков в зависимости от количества различных баркодов размера. В таблицу входят ID с одной записью размера, корректными элементами массива баркодов и без невалидных значений остатка.',
      '',
      '| Баркодов размера | Строк остатков в успешном ответе | Количество ID |',
      '|---:|---:|---:|',
      ...stocks.multiplicity.map(bin => `| ${fmt(bin.barcodes)} | ${fmt(bin.stockRows)} | ${fmt(bin.count)} |`),
      ...(stocks.multiplicity.length ? [] : ['| — | — | 0 |']),
    )
  }

  const mainWarehouse = wb.warehouses.find(warehouse => warehouse.id === 132428)
  const mytishchi = wb.warehouses.find(warehouse => warehouse.id === 358801)
  const mainStocks = mainWarehouse?.stocks
  if (mainWarehouse?.complete && mainStocks && mytishchi?.complete && mytishchi.stocks) {
    const twoBarcodes = mainStocks.multiplicity.filter(bin => bin.barcodes === 2)
    const twoRows = twoBarcodes.find(bin => bin.stockRows === 2)?.chrtIds ?? []
    const identicalIds = new Set(mainStocks.identicalDuplicates.map(row => row.chrtId))
    const identicalTwoRows = twoRows.filter(chrtId => identicalIds.has(chrtId)).length
    const oneBarcodeOneRow = mainStocks.multiplicity.find(bin => bin.barcodes === 1 && bin.stockRows === 1)?.count ?? 0
    const twoBarcodeTotal = twoBarcodes.reduce((total, bin) => total + bin.count, 0)
    const missingTwoBarcodeIds = mytishchi.stocks.multiplicity.find(bin => bin.barcodes === 2 && bin.stockRows === 0)?.count ?? 0
    if (twoBarcodeTotal > 0) lines.push('', `На основном складе у ${fmt(identicalTwoRows)} из ${fmt(twoBarcodeTotal)} размеров с двумя баркодами пришли две одинаковые строки остатков. У ${fmt(oneBarcodeOneRow)} размеров с одним баркодом пришла одна строка. В Мытищах для ${fmt(missingTwoBarcodeIds)} размеров с двумя баркодами строки отсутствовали. Суммирование одинаковых строк меняет возвращённое количество вдвое. Семантику повтора нужно подтвердить перед синхронизацией.`)
  }

  const repeated = manual.stocks.identicalDuplicates[0]
  const sampleSize = manual.catalog.sizesWithMultipleBarcodes.find(size => size.chrtId === repeated?.chrtId)
  lines.push('', '## Свидетельства ручной проверки', '',
    `В ${code(manual.source)} сохранены успешные проверки ${examples(manual.pingHostsWithHttp200)} и список складов ${examples(manual.warehouseIdsObserved)}. Две страницы ручного запроса содержат ${manual.pageCounts.join(' и ')} карточек, среди них ${manual.uniqueNmIdsAcrossPages} уникальных nmID.`,
    '',
    ...(sampleSize && repeated ? [
      `Для ${code(sampleSize.vendorCode)} (nmID ${code(sampleSize.nmId)}, размер ${code(sampleSize.techSize)}, chrtId ${code(repeated.chrtId)}) в CSV найдены ${manual.csvRowsForRequestedSizes.map(row => `${code(row.barcode)} → ${code(row.rawAmount)} (стр. ${row.line})`).join(', ')}. Основной склад вернул ${repeated.count} строки с ${code(`amount=${repeated.amount}`)} на один запрошенный ID.`,
    ] : []),
    '',
    'В постановке отдельно описан ручной запрос пяти размеров этой футболки. По нему на основном складе повторялся только XL, а склад Мытищи вернул пустой массив. Сами ответы на эти два запроса отсутствуют в приложенном Postman-файле. Наблюдение по Мытищам относится к пяти запрошенным ID.',
    '',
    '## Лимиты и выполнение', '',
    `В сохранённом ответе Marketplace ${code('X-Ratelimit-Remaining')} равен ${code(manual.stockResponseRatelimitRemaining ?? '?')}. Число попыток за текущий запуск — ${fmt(wb.requests.length)}. Ответов 429 — ${fmt(wb.requests.filter(request => request.status === 429).length)}, ответов с remaining=0 — ${fmt(wb.requests.filter(request => request.remaining === 0).length)}. Этот заголовок показывает доступный запас мгновенных запросов. Фактический лимит учебного API нагрузкой не измеряли. [Документация лимитов WB](https://dev.wildberries.ru/docs/openapi/api-information#rate-limits)`,
    '',
    ...wb.requests.filter(request => request.status === 429).slice(0, 5).map(request =>
      `Заголовки наблюдённого 429 для ${code(new URL(request.endpoint).pathname)} — ${code('X-Ratelimit-Limit')} ${request.limit ?? 'отсутствует'}, ${code('X-Ratelimit-Retry')} ${request.retrySeconds ?? 'отсутствует'}, ${code('X-Ratelimit-Reset')} ${request.resetSeconds ?? 'отсутствует'}. Значения пауз передаются в секундах.`),
    '',
    'В документации для Content указано 80 запросов в минуту, для чтения остатков Marketplace — 300 запросов в минуту. Для Sandbox указан максимум один запрос в секунду. Аудит выдерживает не менее 1,1 секунды между запросами. Использованы два метода POST для чтения карточек и остатков. [Документация методов WB](https://dev.wildberries.ru/docs/openapi/item-management)',
    '',
    '## Гипотезы для проверки', '',
    '- Повтор одного chrtId в ответе Marketplace может зависеть от количества баркодов размера. Структура ответов согласуется с этой гипотезой. Поля chrtId и amount оставляют соответствие конкретной строки баркоду неизвестным.',
    '- Расхождения CSV и WB могут объясняться задержкой выгрузки, правилами учёта резервов или распределением количества между складами. Момент формирования CSV и правила складского учёта требуют подтверждения.',
    '',
    '## Вопросы заказчику', '',
    `1. К какому складу относится ${code('stocks.csv')} — ${code(132428)}, ${code(358801)} или к общему остатку? Как подтверждать распределение между складами?`,
    '2. Что обозначают два баркода одного размера на примере TS-0496 XL? Это отдельные партии одного размера или альтернативные идентификаторы тех же единиц? Как считать доступное количество, если выгрузка содержит лишь часть баркодов?',
    '3. Как обрабатывать одинаковые и конфликтующие дубликаты в CSV? Какой источник считать авторитетным для восстановления конфликтующей позиции и что делать с её последним остатком до уточнения?',
    '4. Что делать с отрицательным, пустым, дробным или текстовым остатком? Когда выгрузку можно считать полностью записанной и как отличить пустую корректную выгрузку от сбоя обмена перед массовым обнулением?',
    '5. Как обрабатывать баркоды только в одной системе и случаи, когда баркод связан с несколькими размерами? Кто подтверждает исправление соответствий?',
    '6. Как интерпретировать отсутствие записи, идентичные повторы и конфликтующие amount по одному chrtId? Представляет ли каждый amount остаток целого размера на складе?',
    '7. За счёт какого правила выполнять требование минутной актуальности при примерно трёх тысячах позиций и лимитах WB? Допустимы ли пакеты и обновление только изменений? Какой срок повторов и какие поля диагностики нужны менеджеру?',
    '',
    `Полные списки, номера строк и сведения об охвате чтения сохранены в ${code('research/audit-results.json')}.`,
    '',
  )
  return lines.join('\n')
}
