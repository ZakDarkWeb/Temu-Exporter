/* Made by Basit · © Basit */
/**
 * Temu Order Exporter - XLSX & ZIP Writer (v5.6.2)
 * Dependency-free generator producing Excel workbooks (.xlsx) with styled tables.
 */
(() => {
  'use strict';

  const C = window.TEMU_CONSTANTS;
  const { ALL_COLUMNS, MAIN_COLUMNS, ERROR_COLUMNS, dateOnly, summarizeProducts } = C;
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

  function xmlEscape(value) {
    return String(value ?? '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function colLetter(index) {
    let result = '';
    let value = index + 1;
    while (value > 0) {
      const remainder = (value - 1) % 26;
      result = LETTERS[remainder] + result;
      value = Math.floor((value - 1) / 26);
    }
    return result;
  }

  function asNumber(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const cleaned = String(value ?? '').replace(/[^0-9.-]/g, '');
    if (!cleaned || cleaned === '-' || cleaned === '.') return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /** Excel serial date (days since 1899-12-30) for a parseable date string; null otherwise. */
  function excelSerial(value) {
    const text = dateOnly(value);
    if (!text) return null;
    const parsed = new Date(text);
    if (Number.isNaN(parsed.getTime())) return null;
    const utcDay = Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
    return Math.round((utcDay - Date.UTC(1899, 11, 30)) / 86400000);
  }

  // Styles (index into cellXfs): 0=text, 1=header, 2=money 0.00, 3=integer, 4=date
  const STYLE = { TEXT: 0, HEADER: 1, MONEY: 2, INTEGER: 3, DATE: 4 };

  function cellXml(rowNumber, columnIndex, value, kind = 'text', style = STYLE.TEXT) {
    const reference = `${colLetter(columnIndex)}${rowNumber}`;
    if (value === null || value === undefined || String(value).trim() === '') return `<c r="${reference}" s="${style}"/>`;
    if (kind === 'date') {
      const serial = excelSerial(value);
      if (serial !== null) return `<c r="${reference}" s="${style}" t="n"><v>${serial}</v></c>`;
      return `<c r="${reference}" s="${STYLE.TEXT}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(dateOnly(value))}</t></is></c>`;
    }
    if (kind === 'number') {
      // Non-dollar currencies stay as text so the symbol is not silently lost.
      const number = /[€£]/.test(String(value)) ? null : asNumber(value);
      if (number !== null) return `<c r="${reference}" s="${style}" t="n"><v>${number}</v></c>`;
    }
    return `<c r="${reference}" s="${STYLE.TEXT}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`;
  }

  // Columns that contain numeric/money values (by column name)
  const NUMERIC_COLUMNS = new Set(['Qty (No)', 'Est. Revenue', 'Shipping Cost']);
  // Columns that should be treated as dates
  const DATE_COLUMNS = new Set(['Shipping Date', 'Order Date']);
  // Column widths in character units
  const COLUMN_WIDTHS = {
    'Shipping Date': 22, 'Order Date': 22, 'Tracking Number': 25,
    'Order No': 25, 'Customer Name': 22, 'Product Details': 58,
    'Qty (No)': 12, 'Est. Revenue': 16, 'Shipping Cost': 16,
    'Carrier': 22, 'SKU ID': 20, 'Goods ID': 22, 'Shipping From': 48
  };

  // Columns to merge vertically when consecutive rows belong to the same order / tracking
  const MERGE_COLUMNS = new Set([
    'Shipping Date', 'Order Date', 'Tracking Number', 'Order No',
    'Customer Name', 'Carrier', 'Shipping Cost', 'Est. Revenue', 'Shipping From'
  ]);

  function recordsMatch(a, b) {
    if (!a || !b) return false;
    const tA = String(a['Tracking Number'] || '').trim();
    const tB = String(b['Tracking Number'] || '').trim();
    const oA = String(a['Order No'] || '').trim();
    const oB = String(b['Order No'] || '').trim();
    if (oA && oB && oA !== oB) return false;
    if (tA && tB && tA !== tB) return false;
    if (tA && tB && tA === tB) return true;
    if (oA && oB && oA === oB) return true;
    return false;
  }

  function makeSheetXml(records, columns = MAIN_COLUMNS, enableMerge = true) {
    const rows = [];

    // ── Step 1: Group consecutive records belonging to the same order / tracking number ──
    const groups = [];
    records.forEach((record, i) => {
      const lastGroup = groups.length ? groups[groups.length - 1] : null;
      const groupLeader = lastGroup ? records[lastGroup.startIdx] : null;
      if (lastGroup && (recordsMatch(records[i - 1], record) || recordsMatch(groupLeader, record))) {
        lastGroup.count += 1;
      } else {
        groups.push({ startIdx: i, count: 1 });
      }
    });

    // ── Step 2: Ensure top record in each group has non-empty values for merged columns ──
    groups.forEach(group => {
      if (group.count < 2) return;
      const topRecord = records[group.startIdx];
      for (let offset = 1; offset < group.count; offset++) {
        const r = records[group.startIdx + offset];
        MERGE_COLUMNS.forEach(col => {
          const topVal = String(topRecord[col] ?? '').trim();
          const rowVal = String(r[col] ?? '').trim();
          if (!topVal && rowVal) {
            topRecord[col] = r[col];
          }
        });
      }
    });

    // ── Step 3: Build set of continuation cells to keep blank in sheetData (if enableMerge) ──
    const emptyMergedCell = new Set(); // key = `${rowNumber},${colIndex}`
    if (enableMerge) {
      groups.forEach(group => {
        if (group.count < 2) return;
        columns.forEach((col, colIdx) => {
          if (!MERGE_COLUMNS.has(col)) return;
          for (let offset = 1; offset < group.count; offset++) {
            const rowNum = group.startIdx + offset + 2; // +2: header row + 1-indexed
            emptyMergedCell.add(`${rowNum},${colIdx}`);
          }
        });
      });
    }

    // ── Step 4: Emit header row ────────────────────────────────────
    rows.push(`<row r="1">${columns.map((col, index) => cellXml(1, index, col, 'text', col ? STYLE.HEADER : STYLE.TEXT)).join('')}</row>`);

    // ── Step 5: Emit data rows ─────────────────────────────────────
    records.forEach((record, recordIndex) => {
      const rowNumber = recordIndex + 2;
      const cells = columns.map((col, index) => {
        // Continuation cell in a merged block → write blank so Excel/Sheets merges cleanly
        if (emptyMergedCell.has(`${rowNumber},${index}`)) {
          return cellXml(rowNumber, index, '', 'text', STYLE.TEXT);
        }
        if (!col) return cellXml(rowNumber, index, '', 'text', STYLE.TEXT); // spacer column
        const rawValue = record[col];
        if (DATE_COLUMNS.has(col)) return cellXml(rowNumber, index, rawValue, 'date', STYLE.DATE);
        if (col === 'Qty (No)') return cellXml(rowNumber, index, rawValue, 'number', STYLE.INTEGER);
        if (NUMERIC_COLUMNS.has(col)) return cellXml(rowNumber, index, rawValue, 'number', STYLE.MONEY);
        return cellXml(rowNumber, index, rawValue, 'text', STYLE.TEXT);
      });
      rows.push(`<row r="${rowNumber}">${cells.join('')}</row>`);
    });

    // ── Step 6: Build mergeCells XML (placed AFTER autoFilter per OpenXML spec) ──
    const merges = [];
    if (enableMerge) {
      groups.forEach(group => {
        if (group.count < 2) return;
        columns.forEach((col, colIdx) => {
          if (!MERGE_COLUMNS.has(col)) return;
          const topRow    = group.startIdx + 2;
          const bottomRow = group.startIdx + group.count + 1;
          const letter    = colLetter(colIdx);
          merges.push(`<mergeCell ref="${letter}${topRow}:${letter}${bottomRow}"/>`);
        });
      });
    }
    const mergeCellsXml = merges.length
      ? `<mergeCells count="${merges.length}">${merges.join('')}</mergeCells>`
      : '';

    const lastRow = Math.max(records.length + 1, 1);
    const colCount = columns.length;
    const lastColLetter = colLetter(colCount - 1);
    const colDefs = columns.map((col, i) => `<col min="${i+1}" max="${i+1}" width="${col ? (COLUMN_WIDTHS[col] || 18) : 10}" customWidth="1"/>`);
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <dimension ref="A1:${lastColLetter}${lastRow}"/>
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="18"/>
  <cols>${colDefs.join('')}</cols>
  <sheetData>${rows.join('')}</sheetData>
  <autoFilter ref="A1:${lastColLetter}${lastRow}"/>
  ${mergeCellsXml}
</worksheet>`;
  }


  function makeErrorsSheetXml(errors) {
    const rows = [];
    rows.push(`<row r="1">${ERROR_COLUMNS.map((column, index) => cellXml(1, index, column, 'text', STYLE.HEADER)).join('')}</row>`);
    if (!errors.length) {
      rows.push(`<row r="2">${cellXml(2, 0, 'Completed without extraction errors')}</row>`);
    } else {
      errors.forEach((error, index) => {
        const rowNumber = index + 2;
        const values = [error.at || new Date().toISOString(), error.orderNo || '', error.packageId || '', error.attempts || '', error.message || ''];
        rows.push(`<row r="${rowNumber}">${values.map((value, column) => column === 3 ? cellXml(rowNumber, column, value, 'number', STYLE.INTEGER) : cellXml(rowNumber, column, value)).join('')}</row>`);
      });
    }
    const lastRow = Math.max(errors.length + 1, 2);
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <dimension ref="A1:E${lastRow}"/>
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="18"/>
  <cols><col min="1" max="1" width="28" customWidth="1"/><col min="2" max="2" width="25" customWidth="1"/><col min="3" max="3" width="28" customWidth="1"/><col min="4" max="4" width="12" customWidth="1"/><col min="5" max="5" width="70" customWidth="1"/></cols>
  <sheetData>${rows.join('')}</sheetData>
  <autoFilter ref="A1:E${lastRow}"/>
</worksheet>`;
  }


  /* "Product Summary" sheet: how many orders / units per product, which
     warehouses they ship from, and the order numbers (for buying labels). */
  const SUMMARY_COLUMNS = ['Product', 'Goods ID', 'SKU ID(s)', 'Orders', 'Total Qty', 'Shipping From', 'Order Nos'];
  const SUMMARY_WIDTHS  = [58, 22, 24, 10, 11, 48, 60];

  function makeSummarySheetXml(records) {
    const groups = summarizeProducts(records || [], 'product');
    const rows = [`<row r="1">${SUMMARY_COLUMNS.map((col, i) => cellXml(1, i, col, 'text', STYLE.HEADER)).join('')}</row>`];
    groups.forEach((group, index) => {
      const r = index + 2;
      const values = [
        [group.product, 'text'], [group.goodsIds.join(', '), 'text'], [group.skuIds.join(', '), 'text'],
        [group.orders, 'int'], [group.qty, 'int'], [group.warehouses.join(' | '), 'text'], [group.orderNos.join(', '), 'text']
      ];
      rows.push(`<row r="${r}">${values.map(([v, kind], i) => kind === 'int' ? cellXml(r, i, v, 'number', STYLE.INTEGER) : cellXml(r, i, v)).join('')}</row>`);
    });
    const totalRow = groups.length + 2;
    if (groups.length) {
      const orders = new Set((records || []).map(rec => String(rec?.['Order No'] || '').trim()).filter(Boolean)).size;
      const qty = groups.reduce((sum, g) => sum + g.qty, 0);
      rows.push(`<row r="${totalRow}">${[
        cellXml(totalRow, 0, `TOTAL (${groups.length} products)`, 'text', STYLE.HEADER),
        cellXml(totalRow, 3, orders, 'number', STYLE.INTEGER),
        cellXml(totalRow, 4, qty, 'number', STYLE.INTEGER)
      ].join('')}</row>`);
    }
    const lastDataRow = Math.max(groups.length + 1, 1);
    const lastCol = colLetter(SUMMARY_COLUMNS.length - 1);
    const cols = SUMMARY_WIDTHS.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <dimension ref="A1:${lastCol}${groups.length ? totalRow : 1}"/>
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="18"/>
  <cols>${cols}</cols>
  <sheetData>${rows.join('')}</sheetData>
  <autoFilter ref="A1:${lastCol}${lastDataRow}"/>
</worksheet>`;
  }

  function makeStylesXml() {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2"><numFmt numFmtId="164" formatCode="0.00"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd"/></numFmts>
  <fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>
  <fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF00B050"/><bgColor indexed="64"/></patternFill></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" applyFont="1" applyFill="1" xfId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" applyNumberFormat="1" xfId="0"/><xf numFmtId="1" fontId="0" fillId="0" borderId="0" applyNumberFormat="1" xfId="0"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" applyNumberFormat="1" xfId="0"/></cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
  }

  function u16(value) { return [value & 255, (value >>> 8) & 255]; }
  function u32(value) { return [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255]; }
  function concat(parts) {
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    const output = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) { output.set(part, offset); offset += part.length; }
    return output;
  }

  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function zipStore(files) {
    const encoder = new TextEncoder();
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const file of files) {
      const name = encoder.encode(file.name);
      const data = encoder.encode(file.content);
      const crc = crc32(data);
      const localHeader = new Uint8Array([
        ...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
        ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0)
      ]);
      localParts.push(localHeader, name, data);
      const centralHeader = new Uint8Array([
        ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
        ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset)
      ]);
      centralParts.push(centralHeader, name);
      offset += localHeader.length + name.length + data.length;
    }
    const centralDirectory = concat(centralParts);
    const localDirectory = concat(localParts);
    const end = new Uint8Array([
      ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length),
      ...u32(centralDirectory.length), ...u32(localDirectory.length), ...u16(0)
    ]);
    return concat([localDirectory, centralDirectory, end]);
  }

  function buildWorkbook(records, errors, columns = MAIN_COLUMNS, enableMerge = true) {
    const files = [
      { name: '[Content_Types].xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>` },
      { name: '_rels/.rels', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>` },
      { name: 'docProps/core.xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Basit</dc:creator><cp:lastModifiedBy>Temu Order Exporter</cp:lastModifiedBy><dc:title>Temu Order Export</dc:title></cp:coreProperties>` },
      { name: 'docProps/app.xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Temu Order Exporter</Application><Company>Basit</Company></Properties>` },
      { name: 'xl/workbook.xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/><sheet name="Product Summary" sheetId="3" r:id="rId4"/><sheet name="Extraction Status" sheetId="2" r:id="rId2"/></sheets></workbook>` },
      { name: 'xl/_rels/workbook.xml.rels', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/></Relationships>` },
      { name: 'xl/worksheets/sheet1.xml', content: makeSheetXml(records, columns, enableMerge) },
      { name: 'xl/worksheets/sheet2.xml', content: makeErrorsSheetXml(errors) },
      { name: 'xl/worksheets/sheet3.xml', content: makeSummarySheetXml(records) },
      { name: 'xl/styles.xml', content: makeStylesXml() }
    ];
    return zipStore(files);
  }

  // The ship-from address always goes in column Q; the columns between the
  // last other column and Q are left blank ('' = spacer column).
  const SHIPPING_FROM_INDEX = 16; // Q
  function placeShippingFrom(columns) {
    if (!columns.includes('Shipping From')) return columns;
    const others = columns.filter(col => col !== 'Shipping From');
    if (others.length > SHIPPING_FROM_INDEX) return [...others, 'Shipping From'];
    while (others.length < SHIPPING_FROM_INDEX) others.push('');
    return [...others, 'Shipping From'];
  }

  function downloadWorkbook(records, errors, columns, enableMerge = true, fileSuffix = '') {
    // Only known columns, in canonical order — protects against stale storage values.
    const requested = Array.isArray(columns) && columns.length ? columns : MAIN_COLUMNS;
    let activeCols = ALL_COLUMNS.filter(col => requested.includes(col));
    if (!activeCols.length) activeCols.push(...MAIN_COLUMNS);
    activeCols = placeShippingFrom(activeCols);
    const bytes = buildWorkbook(records || [], errors || [], activeCols, enableMerge);
    const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const suffix = String(fileSuffix || '').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    link.download = `temu-orders-${new Date().toISOString().slice(0, 10)}${suffix ? `-${suffix}` : ''}.xlsx`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  window.TemuXlsx = { ALL_COLUMNS, MAIN_COLUMNS, ERROR_COLUMNS, buildWorkbook, downloadWorkbook };
})();
