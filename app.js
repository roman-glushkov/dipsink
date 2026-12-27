'use strict';

const REQUIRED_COLUMNS = ['DATE', 'SKU', 'ORDERS', 'REVENUE', 'AD', 'STOCK'];
const COLUMN_ALIASES = {
  DATE: ['DATE', 'ДАТА', 'DAY'],
  SKU: ['SKU', 'АРТИКУЛ', 'ТОВАР', 'ARTICLE'],
  ORDERS: ['ORDERS', 'ЗАКАЗЫ', 'ЗАКАЗ', 'QTY_ORDERS'],
  REVENUE: ['REVENUE', 'ВЫРУЧКА', 'SALES'],
  AD: ['AD', 'РЕКЛАМА', 'РАСХОДЫ_НА_РЕКЛАМУ', 'AD_SPEND', 'ADVERTISING'],
  STOCK: ['STOCK', 'ОСТАТОК', 'ОСТАТКИ', 'WAREHOUSE_STOCK']
};
const COLORS = ['#ed824c', '#75a9d8', '#80b995', '#d2a1c7', '#e3b65e', '#8e9bd2', '#8dc7c2', '#c58e72', '#b4a1db', '#a7b86d', '#db9292', '#87a8a0'];
const RUB = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const NUMBER = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });

const uploadScreen = document.getElementById('uploadScreen');
const dashboard = document.getElementById('dashboard');
const csvInput = document.getElementById('csvInput');
const openFileBtn = document.getElementById('openFileBtn');
const replaceFileBtn = document.getElementById('replaceFileBtn');
const toast = document.getElementById('toast');
let currentAnalysis = null;
let toastTimer = null;

openFileBtn.addEventListener('click', () => csvInput.click());
replaceFileBtn.addEventListener('click', () => csvInput.click());
csvInput.addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const records = parseCsv(text);
    const analysis = analyseRecords(records);
    currentAnalysis = analysis;
    renderDashboard(analysis, file.name);
    uploadScreen.hidden = true;
    dashboard.hidden = false;
    window.scrollTo({ top: 0, behavior: 'instant' });
  } catch (error) {
    showToast(error.message || 'Не удалось прочитать CSV-файл');
    window.alert(error.message || 'Не удалось прочитать CSV-файл');
  } finally {
    csvInput.value = '';
  }
});

const telegramBtn = document.getElementById('telegramBtn');
telegramBtn.addEventListener('click', async () => {
  if (!currentAnalysis || telegramBtn.disabled) return;

  const originalButtonMarkup = telegramBtn.innerHTML;
  telegramBtn.disabled = true;
  telegramBtn.setAttribute('aria-busy', 'true');
  telegramBtn.textContent = 'Отправляем…';

  try {
    const response = await fetch('/send-summary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildSummaryPayload(currentAnalysis))
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(result.error || 'Не удалось отправить сводку. Проверьте настройки сервера.');
    }
    showToast(result.ai_used
      ? 'AI-сводка успешно отправлена в Telegram.'
      : 'Отправлена резервная сводка без AI.');
  } catch (error) {
    const message = error instanceof TypeError
      ? 'Не удалось связаться с сервером. Запустите server.py и откройте сайт через http://127.0.0.1:5000.'
      : (error.message || 'Не удалось отправить сводку.');
    showToast(message);
  } finally {
    telegramBtn.innerHTML = originalButtonMarkup;
    telegramBtn.disabled = false;
    telegramBtn.removeAttribute('aria-busy');
  }
});

function parseCsv(input) {
  const text = String(input || '').replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('Файл пустой. Добавьте CSV с данными о продажах.');
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delimiter = detectDelimiter(firstLine);
  const matrix = parseDelimitedText(text, delimiter);
  if (matrix.length < 2) throw new Error('В CSV есть заголовки, но нет строк с данными.');

  const headers = matrix[0].map(normalizeHeader);
  const indexes = {};
  for (const [canonical, aliases] of Object.entries(COLUMN_ALIASES)) {
    const found = headers.findIndex(header => aliases.includes(header));
    if (found !== -1) indexes[canonical] = found;
  }
  const missing = REQUIRED_COLUMNS.filter(column => indexes[column] === undefined);
  if (missing.length) {
    throw new Error('Не найдены обязательные колонки: ' + missing.join(', ') + '. Ожидаются DATE, SKU, ORDERS, REVENUE, AD, STOCK.');
  }

  const records = [];
  matrix.slice(1).forEach((cells, rowIndex) => {
    if (!cells.some(cell => String(cell).trim() !== '')) return;
    const rowNumber = rowIndex + 2;
    const value = (key) => String(cells[indexes[key]] ?? '').trim();
    const date = value('DATE');
    const sku = value('SKU');
    if (!date || !sku) throw new Error(`В строке ${rowNumber} не заполнена дата или SKU.`);
    const orderCount = parseNumeric(value('ORDERS'), 'заказы', rowNumber);
    const revenue = parseNumeric(value('REVENUE'), 'выручка', rowNumber);
    const ad = parseNumeric(value('AD'), 'реклама', rowNumber);
    const stock = parseNumeric(value('STOCK'), 'остаток', rowNumber);
    if ([orderCount, revenue, ad, stock].some(number => number < 0)) throw new Error(`В строке ${rowNumber} найдены отрицательные значения.`);
    records.push({ date, dateKey: dateSortKey(date), sku, orders: orderCount, revenue, ad, stock, sourceRow: rowNumber });
  });
  if (!records.length) throw new Error('Не удалось найти строки с товарами. Проверьте разделитель и заголовки CSV.');
  return records;
}

function detectDelimiter(line) {
  const candidates = [',', ';', '\t'];
  let best = ',';
  let max = -1;
  for (const delimiter of candidates) {
    let count = 0;
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '"') {
        if (quoted && line[i + 1] === '"') i++;
        else quoted = !quoted;
      } else if (line[i] === delimiter && !quoted) count++;
    }
    if (count > max) { max = count; best = delimiter; }
  }
  return best;
}

function parseDelimitedText(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (char === delimiter && !quoted) {
      row.push(field); field = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else {
      field += char;
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.map(cells => cells.map(cell => cell.trim()));
}

function normalizeHeader(value) {
  return String(value || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
}

function parseNumeric(raw, label, rowNumber) {
  const normalized = String(raw).replace(/[\s\u00a0]/g, '').replace(',', '.');
  if (!normalized) throw new Error(`В строке ${rowNumber} не заполнено поле «${label}».`);
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) throw new Error(`В строке ${rowNumber} некорректное значение в поле «${label}»: ${raw}`);
  return parsed;
}

function dateSortKey(value) {
  const text = String(value).trim();
  let match = text.match(/^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?$/);
  if (match) {
    const year = match[3] ? Number(match[3].length === 2 ? '20' + match[3] : match[3]) : 2000;
    return new Date(year, Number(match[2]) - 1, Number(match[1])).getTime();
  }
  match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (match) return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? text.toLowerCase() : parsed;
}

function analyseRecords(records) {
  const dates = [...new Set(records.map(record => record.date))].sort((a, b) => {
    const aa = dateSortKey(a); const bb = dateSortKey(b);
    return typeof aa === 'number' && typeof bb === 'number' ? aa - bb : String(aa).localeCompare(String(bb));
  });
  const latestDate = dates[dates.length - 1];
  const latestIndex = dates.indexOf(latestDate);
  const previousDate = latestIndex > 0 ? dates[latestIndex - 1] : null;
  const bySku = new Map();
  for (const record of records) {
    if (!bySku.has(record.sku)) bySku.set(record.sku, []);
    bySku.get(record.sku).push(record);
  }
  for (const list of bySku.values()) list.sort((a, b) => {
    const aa = dateSortKey(a.date); const bb = dateSortKey(b.date);
    return typeof aa === 'number' && typeof bb === 'number' ? aa - bb : String(aa).localeCompare(String(bb));
  });

  const latestBySku = [];
  const signals = [];
  for (const [sku, list] of bySku.entries()) {
    const current = [...list].reverse().find(item => item.date === latestDate);
    if (!current) continue;
    const previous = previousDate ? list.find(item => item.date === previousDate) : null;
    const lastThree = list.filter(item => dates.indexOf(item.date) <= latestIndex).slice(-3);
    const averageOrders = lastThree.length ? lastThree.reduce((sum, item) => sum + item.orders, 0) / lastThree.length : 0;
    const stockDays = averageOrders > 0 ? current.stock / averageOrders : Infinity;
    const adShare = current.revenue > 0 ? current.ad / current.revenue * 100 : null;
    const orderDrop = previous && previous.orders > 0 ? (previous.orders - current.orders) / previous.orders * 100 : null;
    const adUpRevenueDown = Boolean(previous && current.ad > previous.ad && current.revenue < previous.revenue);
    const state = { sku, current, previous, averageOrders, stockDays, adShare, orderDrop, adUpRevenueDown, flags: [] };

    if (adShare !== null && adShare > 15) {
      state.flags.push('ad');
      signals.push({ level: 'bad', kind: 'Доля рекламы выше 15%', sku, description: `Реклама — ${formatPercent(adShare)} от выручки за ${latestDate}.`, action: 'Проверьте ставки и поисковые запросы. Снизьте расходы там, где реклама не окупается.' });
    }
    if (stockDays < 7) {
      state.flags.push('stock');
      signals.push({ level: 'bad', kind: 'Мало остатков', sku, description: `Текущего запаса хватит примерно на ${formatDays(stockDays)} дн. при текущем темпе заказов.`, action: 'Проверьте доступный складской остаток и запланируйте пополнение.' });
    }
    if (orderDrop !== null && orderDrop > 30) {
      state.flags.push('orders');
      signals.push({ level: 'bad', kind: 'Резкое падение заказов', sku, description: `Заказы снизились на ${formatPercent(orderDrop)} относительно ${previousDate}.`, action: 'Проверьте цену, карточку товара, наличие и изменения в трафике.' });
    }
    if (adUpRevenueDown) {
      state.flags.push('trend');
      signals.push({ level: 'info', kind: 'Реклама растёт, выручка падает', sku, description: `Расходы на рекламу выросли, а выручка снизилась относительно ${previousDate}.`, action: 'Проверьте эффективность кампаний и отключите неэффективные запросы.' });
    }
    state.level = state.flags.some(flag => ['ad', 'stock', 'orders'].includes(flag)) ? 'bad' : state.flags.includes('trend') ? 'info' : 'good';
    latestBySku.push(state);
  }
  const daily = dates.map(date => {
    const dayRows = records.filter(record => record.date === date);
    return { date, revenue: sum(dayRows, 'revenue'), orders: sum(dayRows, 'orders'), ad: sum(dayRows, 'ad'), stock: sum(dayRows, 'stock') };
  });
  const totalRevenue = sum(records, 'revenue');
  const totalOrders = sum(records, 'orders');
  const totalAd = sum(records, 'ad');
  const latestRecords = records.filter(record => record.date === latestDate);
  const latestStockTotal = sum(latestRecords, 'stock');
  const orderedSignals = signals.sort((a, b) => (a.level === b.level ? a.sku.localeCompare(b.sku) : a.level === 'bad' ? -1 : 1));
  return { records, dates, latestDate, previousDate, bySku, latestBySku, daily, signals: orderedSignals, totalRevenue, totalOrders, totalAd, latestStockTotal, skuCount: bySku.size, latestIndex };
}

function renderDashboard(data, fileName) {
  document.getElementById('fileName').textContent = fileName;
  document.getElementById('fileName').title = fileName;
  const period = data.dates.length > 1 ? `${data.dates[0]} — ${data.dates[data.dates.length - 1]}` : data.latestDate;
  document.getElementById('periodText').textContent = `${period} · ${data.skuCount} товаров · ${data.records.length} записей`;
  document.getElementById('chartsPeriod').textContent = period;
  document.getElementById('kpiRevenue').textContent = formatMoney(data.totalRevenue);
  document.getElementById('kpiRevenueNote').textContent = `${data.daily.length} ${plural(data.daily.length, 'день', 'дня', 'дней')} · по всем товарам`;
  document.getElementById('kpiOrders').textContent = RUB.format(data.totalOrders);
  document.getElementById('kpiOrdersNote').textContent = `${data.skuCount} ${plural(data.skuCount, 'товар', 'товара', 'товаров')} в файле`;
  document.getElementById('kpiAd').textContent = formatMoney(data.totalAd);
  document.getElementById('kpiAdNote').textContent = `Доля от выручки: ${formatPercent(data.totalRevenue > 0 ? data.totalAd / data.totalRevenue * 100 : 0)}`;
  document.getElementById('kpiSignals').textContent = String(data.signals.length);
  const redCount = data.signals.filter(signal => signal.level === 'bad').length;
  const blueCount = data.signals.length - redCount;
  document.getElementById('kpiSignalsNote').textContent = `${redCount} критических · ${blueCount} информационных`;
  document.getElementById('rowCount').textContent = `${data.records.length} ${plural(data.records.length, 'строка', 'строки', 'строк')}`;
  document.getElementById('signalsCaption').textContent = `Проверяем последний день — ${data.latestDate}.`;
  document.getElementById('signalCount').textContent = String(data.signals.length);
  renderTable(data);
  renderSignals(data);
  renderRevenueChart(data);
  renderAdChart(data);
  renderStockChart(data);
}

function renderTable(data) {
  const tbody = document.getElementById('dataTableBody');
  tbody.replaceChildren();
  const previousLookup = new Map();
  for (const [sku, list] of data.bySku.entries()) {
    list.forEach((record, index) => previousLookup.set(record, index > 0 ? list[index - 1] : null));
  }
  const sorted = [...data.records].sort((a, b) => {
    const dateCompare = dateSortKey(b.date) - dateSortKey(a.date);
    return dateCompare || a.sku.localeCompare(b.sku);
  });
  for (const record of sorted) {
    const list = data.bySku.get(record.sku) || [];
    const index = list.indexOf(record);
    const history = list.slice(Math.max(0, index - 2), index + 1);
    const avg = history.length ? history.reduce((s, item) => s + item.orders, 0) / history.length : 0;
    const stockDays = avg > 0 ? record.stock / avg : Infinity;
    const adShare = record.revenue > 0 ? record.ad / record.revenue * 100 : null;
    const previous = previousLookup.get(record);
    const orderDrop = previous && previous.orders > 0 ? (previous.orders - record.orders) / previous.orders * 100 : null;
    const adRevenueTrend = Boolean(previous && record.ad > previous.ad && record.revenue < previous.revenue);
    const isLatest = record.date === data.latestDate;
    const isProblem = (adShare !== null && adShare > 15) || stockDays < 7 || (orderDrop !== null && orderDrop > 30);
    const rowLevel = isLatest ? (isProblem ? 'row-bad' : adRevenueTrend ? 'row-info' : 'row-good') : '';
    const tr = document.createElement('tr');
    tr.className = `${isLatest ? 'latest-row ' + rowLevel : ''}`.trim();
    const dateCell = makeCell(record.date, 'date-cell');
    const skuCell = makeCell(record.sku, 'sku-cell');
    const ordersCell = makeCell(RUB.format(record.orders), 'numeric');
    const revenueCell = makeCell(formatMoney(record.revenue), 'numeric');
    const adCell = makeCell(formatMoney(record.ad), 'numeric');
    const shareNode = makeMetric(adShare === null ? '—' : formatPercent(adShare), adShare === null ? 'neutral' : adShare > 15 ? 'bad' : 'good');
    const stockCell = makeCell(RUB.format(record.stock), 'numeric');
    const daysNode = makeMetric(Number.isFinite(stockDays) ? formatDays(stockDays) : '—', stockDays < 7 ? 'bad' : 'good');
    if (isLatest && adRevenueTrend && !isProblem) { ordersCell.classList.add('change-negative'); ordersCell.title = 'Реклама выросла, выручка снизилась'; }
    if (orderDrop !== null && orderDrop > 30) { ordersCell.classList.add('change-negative'); ordersCell.title = `Заказы снизились на ${formatPercent(orderDrop)}`; }
    if (isLatest && adRevenueTrend) { adCell.title = 'Реклама растёт при снижении выручки'; adCell.classList.add('change-negative'); }
    [dateCell, skuCell, ordersCell, revenueCell, adCell, makeWrappedMetricCell(shareNode), stockCell, makeWrappedMetricCell(daysNode)].forEach(cell => tr.appendChild(cell));
    tbody.appendChild(tr);
  }
}

function makeCell(value, className = '') {
  const td = document.createElement('td');
  if (className) td.className = className;
  td.textContent = value;
  return td;
}
function makeMetric(value, level) {
  const span = document.createElement('span');
  span.className = `metric-pill metric-${level}`;
  span.textContent = value;
  return span;
}
function makeWrappedMetricCell(node) {
  const td = document.createElement('td');
  td.className = 'numeric';
  td.appendChild(node);
  return td;
}

function renderSignals(data) {
  const container = document.getElementById('signalsList');
  container.replaceChildren();
  if (!data.signals.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-signals';
    empty.textContent = 'На последнюю дату проблем по заданным правилам не обнаружено.';
    container.appendChild(empty);
    return;
  }

  const bySku = new Map();
  for (const signal of data.signals) {
    if (!bySku.has(signal.sku)) {
      bySku.set(signal.sku, { sku: signal.sku, level: 'info', kinds: [] });
    }
    const item = bySku.get(signal.sku);
    if (signal.level === 'bad') item.level = 'bad';
    if (!item.kinds.includes(signal.kind)) item.kinds.push(signal.kind);
  }

  const products = [...bySku.values()];
  const groups = [
    { level: 'bad', title: 'Проблемы', products: products.filter(item => item.level === 'bad') },
    { level: 'info', title: 'Требуют внимания', products: products.filter(item => item.level === 'info') }
  ].filter(group => group.products.length);

  for (const group of groups) {
    const section = document.createElement('section');
    section.className = `signal-group signal-group-${group.level}`;
    const heading = document.createElement('div');
    heading.className = 'signal-group-heading';
    const label = document.createElement('span');
    label.textContent = group.title;
    const count = document.createElement('span');
    count.className = 'signal-group-count';
    count.textContent = String(group.products.length);
    heading.append(label, count);

    const grid = document.createElement('div');
    grid.className = 'signal-group-grid';
    for (const product of group.products) {
      const card = document.createElement('article');
      card.className = `signal-item signal-${group.level}`;
      const sku = document.createElement('span');
      sku.className = 'signal-sku';
      sku.textContent = product.sku;
      const kinds = document.createElement('div');
      kinds.className = 'signal-kinds';
      for (const kindText of product.kinds) {
        const kind = document.createElement('span');
        kind.className = 'signal-kind';
        kind.textContent = kindText;
        kinds.appendChild(kind);
      }
      card.append(sku, kinds);
      grid.appendChild(card);
    }
    section.append(heading, grid);
    container.appendChild(section);
  }
}

function renderRevenueChart(data) {
  const host = document.getElementById('revenueChart');
  const points = data.daily;
  const width = 1000;
  const plotHeight = 190;
  const chartHeight = 252;
  const top = 18;
  const bottom = 178;
  const maxValue = Math.max(1, ...points.map(point => point.revenue));
  const yMax = niceMax(maxValue);
  const y = value => bottom - (value / yMax) * (bottom - top);
  const x = index => points.length === 1 ? width / 2 : 70 + index * (width - 140) / (points.length - 1);
  const yTicks = 4;
  let grid = '';
  const axisLabels = [];
  for (let i = 0; i <= yTicks; i++) {
    const value = yMax * i / yTicks;
    const yy = top + (bottom - top) * (1 - i / yTicks);
    grid += `<line class="chart-grid-line" x1="0" y1="${yy}" x2="${width}" y2="${yy}"/>`;
    axisLabels.push(`<span class="line-y-label" style="top:${yy}px">${escapeXml(formatCompact(value))}</span>`);
  }
  const coords = points.map((point, index) => [x(index), y(point.revenue)]);
  const line = coords.map((point, index) => `${index ? 'L' : 'M'}${point[0]},${point[1]}`).join(' ');
  const area = coords.length > 1
    ? `${line} L${coords[coords.length - 1][0]},${bottom} L${coords[0][0]},${bottom} Z`
    : '';
  const dots = points.map((point, index) =>
    `<circle class="chart-point" cx="${x(index)}" cy="${y(point.revenue)}" r="5"><title>${escapeXml(point.date)}: ${escapeXml(formatMoney(point.revenue))}</title></circle>`
  ).join('');
  const valueLabels = points.map((point, index) => {
    const px = points.length === 1 ? 50 : x(index) / width * 100;
    const py = Math.max(15, y(point.revenue) - 12);
    return `<span class="line-value-label" style="left:${px}%;top:${py}px">${escapeXml(formatCompact(point.revenue))}</span>`;
  }).join('');
  const dateLabels = points.map((point, index) => {
    const px = points.length === 1 ? 50 : x(index) / width * 100;
    return `<span class="line-date-label" style="left:${px}%">${escapeXml(point.date)}</span>`;
  }).join('');

  host.style.height = `${chartHeight}px`;
  host.innerHTML = `
    <div class="line-chart-layout">
      <div class="line-y-axis">${axisLabels.join('')}</div>
      <div class="line-plot-area">
        <svg class="data-chart revenue-svg" viewBox="0 0 ${width} ${plotHeight}" preserveAspectRatio="none" role="presentation" xmlns="http://www.w3.org/2000/svg">
          <defs><linearGradient id="revenueGradient" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#f28a5a" stop-opacity=".16"/><stop offset="1" stop-color="#f28a5a" stop-opacity="0"/></linearGradient></defs>
          ${grid}
          ${area ? `<path class="chart-area" d="${area}"/>` : ''}
          <path class="chart-line" d="${line}"/>
          ${dots}
        </svg>
        <div class="line-value-layer">${valueLabels}</div>
        <div class="line-date-layer">${dateLabels}</div>
      </div>
    </div>`;
}

function renderAdChart(data) {
  const host = document.getElementById('adChart');
  const values = [...data.latestBySku].sort((a, b) => (b.adShare ?? -1) - (a.adShare ?? -1));
  document.getElementById('adChartCaption').textContent = `По каждому SKU за ${data.latestDate}`;
  const maxValue = Math.max(25, ...values.map(value => value.adShare || 0));
  const scaleMax = Math.ceil(maxValue / 5) * 5;
  const ticks = [];
  for (let value = 0; value <= scaleMax; value += 5) {
    ticks.push(`<span class="ad-axis-tick" style="left:${value / scaleMax * 100}%">${value}%</span>`);
  }
  const rows = values.map(item => {
    const value = item.adShare || 0;
    const width = Math.min(100, Math.max(0, value / scaleMax * 100));
    const fillClass = value > 15 ? 'ad-bar-fill bar-bad' : 'ad-bar-fill bar-good';
    return `
      <div class="ad-chart-row">
        <span class="ad-sku-label" title="${escapeXml(item.sku)}">${escapeXml(item.sku)}</span>
        <div class="ad-bar-track">
          <span class="ad-threshold-marker" style="left:${15 / scaleMax * 100}%"></span>
          <span class="${fillClass}" style="width:${width}%"></span>
        </div>
        <span class="ad-value-label">${escapeXml(formatPercent(value))}</span>
      </div>`;
  }).join('');
  host.style.height = 'auto';
  host.innerHTML = `
    <div class="ad-chart">
      <div class="ad-chart-axis">
        <span></span>
        <div class="ad-axis-track">${ticks.join('')}</div>
        <span></span>
      </div>
      <div class="ad-chart-rows">${rows}</div>
    </div>`;
}

function renderStockChart(data) {
  const host = document.getElementById('stockChart');
  const legend = document.getElementById('stockLegend');
  const values = [...data.latestBySku].sort((a, b) => b.current.stock - a.current.stock);
  const total = values.reduce((sum, item) => sum + item.current.stock, 0);
  const radius = 78;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  const circles = values.map((item, index) => {
    const share = total > 0 ? item.current.stock / total : 0;
    const segmentLength = Math.max(0, share * circumference - 2);
    const color = COLORS[index % COLORS.length];
    const segment = `<circle cx="110" cy="110" r="${radius}" fill="none" stroke="${color}" stroke-width="22" stroke-linecap="butt" stroke-dasharray="${segmentLength} ${circumference - segmentLength}" stroke-dashoffset="${-offset}" transform="rotate(-90 110 110)"><title>${escapeXml(item.sku)}: ${RUB.format(item.current.stock)} шт.</title></circle>`;
    offset += share * circumference;
    return segment;
  }).join('');
  host.innerHTML = `<svg class="donut-chart" viewBox="0 0 220 220" xmlns="http://www.w3.org/2000/svg" role="presentation">${circles}<circle class="donut-hole" cx="110" cy="110" r="62"/><text class="donut-total" x="110" y="108">${escapeXml(formatCompact(total))}</text><text class="donut-caption" x="110" y="128">всего, шт.</text></svg>`;
  legend.replaceChildren();
  values.forEach((item, index) => {
    const row = document.createElement('div'); row.className = 'stock-legend-item';
    const swatch = document.createElement('i'); swatch.style.background = COLORS[index % COLORS.length];
    const label = document.createElement('span'); label.textContent = item.sku; label.title = item.sku;
    const count = document.createElement('span'); count.className = 'stock-legend-count'; count.textContent = RUB.format(item.current.stock);
    row.append(swatch, label, count); legend.appendChild(row);
  });
}

function buildSummaryPayload(data) {
  return {
    date: data.latestDate,
    signals: data.signals.map(signal => ({
      level: signal.level,
      kind: signal.kind,
      sku: signal.sku,
      description: signal.description,
      action: signal.action
    })),
    good_products: data.latestBySku
      .filter(product => product.level === 'good')
      .map(product => product.sku)
  };
}

function sum(items, field) { return items.reduce((total, item) => total + Number(item[field] || 0), 0); }
function formatMoney(value) { return RUB.format(Math.round(value)) + ' ₽'; }
function formatPercent(value) { return NUMBER.format(value) + '%'; }
function formatDays(value) { return Number.isFinite(value) ? NUMBER.format(value) : '—'; }
function formatCompact(value) {
  if (value >= 1_000_000) return NUMBER.format(value / 1_000_000) + ' млн';
  if (value >= 1_000) return NUMBER.format(value / 1_000) + ' тыс.';
  return RUB.format(value);
}
function niceMax(value) { const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(1, value)))); return Math.ceil(value / magnitude * 1.15) * magnitude; }
function plural(value, one, few, many) {
  const n = Math.abs(value) % 100; const n1 = n % 10;
  if (n > 10 && n < 20) return many;
  if (n1 > 1 && n1 < 5) return few;
  if (n1 === 1) return one;
  return many;
}
function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
}
function showToast(message) {
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3200);
}
