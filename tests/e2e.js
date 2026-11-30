// 家計簿アプリの自動テスト（ブラウザで実際に操作して確認する）
// 実行方法：リポジトリのルートで  node tests/e2e.js
// 必要なもの：Node.js と Playwright（Chromium）。データはテスト用ブラウザ内だけで作られ、本番には影響しない。
const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kakeibo-test-'));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json',
};

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed++;
}

async function newPage(browser, opts = {}) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true, ...opts,
  });
  await ctx.addInitScript(() => document.addEventListener('securitypolicyviolation',
    (e) => { (window.__csp ??= []).push(`${e.violatedDirective} ${e.blockedURI}`); }));
  await ctx.route('http://app.test/**', (r) => {
    const u = new URL(r.request().url());
    const fp = path.join(ROOT, u.pathname === '/' ? 'index.html' : u.pathname);
    if (!fp.startsWith(ROOT) || !fs.existsSync(fp)) return r.fulfill({ status: 404 });
    return r.fulfill({ body: fs.readFileSync(fp), contentType: TYPES[path.extname(fp)] ?? 'application/octet-stream' });
  });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto('http://app.test/');
  await page.waitForSelector('#app:not([hidden])');
  return page;
}
const go = async (p, view) => { await p.click(`.nav-item[data-view=${view}]`); await p.waitForTimeout(400); };
const toast = (p) => p.textContent('#toast');
const exportAll = (p) => p.evaluate(async () => (await import('/db.js')).db.exportAll());
const replaceAll = (p, data) => p.evaluate(async (d) => (await import('/db.js')).db.replaceAll(d), data);

async function download(p, selector, name) {
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click(selector)]);
  const fp = path.join(TMP, name);
  await dl.saveAs(fp);
  return fp;
}

(async () => {
  const browser = await chromium.launch();

  // ---------- 基本操作 ----------
  {
    const p = await newPage(browser);
    check('起動時に初期カテゴリが入る', (await p.locator('#input-form [data-cat]').count()) >= 10);

    await p.fill('#input-form input[name=amount]', '１，２３４');
    check('全角数字・カンマ付きの金額を整形', (await p.inputValue('#input-form input[name=amount]')) === '1,234');
    await p.fill('#input-form input[name=memo]', 'テスト');
    await p.click('#input-form [data-cat]');
    await p.click('#input-form [data-quick="-1"]');
    await p.click('#input-form button[type=submit]');
    await p.waitForTimeout(300);
    check('支出を記録できる', (await toast(p)).includes('¥1,234'));
    await p.reload(); await p.waitForSelector('#app:not([hidden])');
    check('再読み込み後も記録が残る', (await p.textContent('#recent-list')).includes('テスト'));

    // カテゴリを入力画面から追加 → 選択状態・金額が保持される
    await p.fill('#input-form input[name=amount]', '880');
    await p.click('#input-form [data-add-cat-inline=waste]');
    await p.fill('#modal input[name=name]', 'コンビニ');
    await p.click('#modal [data-emoji]');
    await p.click('#modal button[type=submit]');
    await p.waitForTimeout(300);
    check('入力画面からカテゴリ追加（金額は保持）', (await p.inputValue('#input-form input[name=amount]')) === '880'
      && (await p.textContent('#input-form [data-cat][aria-pressed=true]')).includes('コンビニ'));

    // 履歴・カレンダー
    await go(p, 'history');
    await p.click('[data-month-nav] [data-step="-1"]'); await p.waitForTimeout(300);
    await p.click('[data-month-nav] [data-step="1"]'); await p.waitForTimeout(300);
    const day = await p.$eval('[data-day]', (e) => e.dataset.day);
    await p.click(`[data-day="${day}"]`); await p.waitForTimeout(300);
    check('カレンダーの日付から入力フォームが開く（日付が入る）', (await p.inputValue('#modal input[name=date]')) === day);
    await p.fill('#modal input[name=amount]', '2500');
    await p.click('#modal [data-cat]');
    await p.click('#modal button[type=submit]'); await p.waitForTimeout(400);
    check('その日の合計が出る', (await p.textContent('#modal .day-total')).includes('2,500'));
    await p.click('[data-close]'); await p.waitForTimeout(300);

    // グラフ（ライブラリは遅延読み込み）
    check('グラフ部品は起動時に読み込まない', !(await p.evaluate(() => !!window.Chart)));
    await go(p, 'charts'); await p.waitForTimeout(500);
    check('グラフ画面で部品を読み込み描画', await p.evaluate(() => !!window.Chart));
    await p.click('#chart-period [data-period=year]'); await p.waitForTimeout(400);

    // 設定：固定費（折りたたみ）
    await go(p, 'settings');
    check('固定費欄は最初は閉じている', !(await p.isVisible('[data-add-rec]')));
    await p.click('[data-toggle-rec]');
    await p.click('[data-add-rec]'); await p.waitForTimeout(200);
    check('固定費の日付の初期値は1日', (await p.$eval('#modal select[name=day]', (s) => s.value)) === '1');
    await p.click('#modal [data-atype=variable]');
    await p.selectOption('#modal select[name=interval]', '2');
    await p.selectOption('#modal select[name=category]', { index: 1 });
    await p.fill('#modal input[name=amount]', '6000');
    await p.click('#modal button[type=submit]'); await p.waitForTimeout(400);
    // 今月1日は過ぎている（または今日）ので、今月分が「確認待ち」で1件できる
    const pending = await p.evaluate(async () => (await (await import('/db.js')).db.listPending()).length);
    check('変動の固定費は確認待ちとして記録', pending === 1, `確認待ち${pending}件`);

    // 並べ替え（ドラッグ）
    const before = await p.$$eval('[data-sort-list] .row .title', (e) => e.map((x) => x.textContent).join());
    const h = await p.locator('[data-drag]').first().boundingBox();
    await p.mouse.move(h.x + 20, h.y + 20); await p.mouse.down();
    for (let i = 1; i <= 12; i++) await p.mouse.move(h.x + 20, h.y + 20 + i * 8);
    await p.mouse.up(); await p.waitForTimeout(300);
    const after = await p.$$eval('[data-sort-list] .row .title', (e) => e.map((x) => x.textContent).join());
    check('カテゴリをドラッグで並べ替え', before !== after);

    // バックアップ → 全消去 → 復元
    const snapshot = await exportAll(p);
    const fp = await download(p, '[data-backup=download]', 'backup.csv');
    const csv = fs.readFileSync(fp, 'utf8');
    check('CSVはBOM付き（Excelで文字化けしない）', csv.charCodeAt(0) === 0xfeff);
    await replaceAll(p, { categories: [], transactions: [], recurring: [] });
    await p.setInputFiles('[data-restore-file]', fp); await p.waitForTimeout(800);
    const restored = await exportAll(p);
    check('バックアップから完全に復元', restored.transactions.length === snapshot.transactions.length
      && restored.categories.length === snapshot.categories.length && restored.recurring.length === snapshot.recurring.length,
      `記録${restored.transactions.length} カテゴリ${restored.categories.length} 固定費${restored.recurring.length}`);

    check('CSP違反なし', (await p.evaluate(() => window.__csp ?? [])).length === 0, JSON.stringify(await p.evaluate(() => window.__csp ?? [])));
    check('ページエラーなし', p.errors.length === 0, p.errors.join(' / '));
    await p.context().close();
  }

  // ---------- 金額欄の四則計算 ----------
  {
    const p = await newPage(browser);
    const A = '#input-form input[name=amount]';
    const calc = '#input-form .calc';
    check('計算ボタンは普段は隠れている', await p.isHidden(calc));
    await p.click(A);
    check('金額欄を押すと計算ボタンが出る', await p.isVisible(calc));
    await p.fill(A, '1200');
    await p.click(`${calc} [data-op="+"]`);
    await p.type(A, '340');
    check('式を見やすく表示', (await p.inputValue(A)) === '1,200+340', await p.inputValue(A));
    check('計算結果を表示', (await p.textContent(`${calc} [data-calc-result]`)) === '= ¥1,540');
    check('ボタンを押してもフォーカスが外れない', await p.evaluate((s) => document.activeElement === document.querySelector(s), A));
    await p.click(`${calc} [data-eq]`);
    check('＝で計算結果に置き換え', (await p.inputValue(A)) === '1,540');

    // 電卓キーパッドで入力（スマホのキーボードは出さない）
    check('金額欄はスマホのキーボードを出さない', (await p.getAttribute(A, 'inputmode')) === 'none');
    const tap = async (...ks) => { for (const k of ks) await p.click(`${calc} ${k}`); };
    await tap('[data-clear]', '[data-num="1"]', '[data-num="2"]', '[data-num="00"]', '[data-op="*"]', '[data-num="3"]', '[data-num="9"]');
    check('キーパッドで式を入力', (await p.inputValue(A)) === '1,200×39', await p.inputValue(A));
    await tap('[data-back]');
    check('⌫で1文字消す', (await p.inputValue(A)) === '1,200×3');
    await tap('[data-eq]');
    check('＝で計算（キーパッド）', (await p.inputValue(A)) === '3,600' && await p.isVisible(calc));
    await tap('[data-eq]');
    check('もう一度＝でキーパッドを閉じる', await p.isHidden(calc));
    await p.click(A);
    await tap('[data-clear]');
    check('Cで全部消す', (await p.inputValue(A)) === '');

    const cases = [
      ['980*3', '2,940'], ['１０００－２５０', '750'], ['1980×1.1', '2,178'], ['100+200*3', '700'],
      ['1000÷3', '333'], ['500/2-50', '200'], ['1,200+', '1,200'],
    ];
    for (const [input, want] of cases) {
      await p.fill(A, input);
      await p.click('#input-form input[name=memo]'); await p.waitForTimeout(250);
      const got = await p.inputValue(A);
      check(`計算：${input} → ${want}`, got === want, got);
    }
    check('欄を離れると計算ボタンが隠れる', await p.isHidden(calc));

    // 計算できない式は記録しない
    await p.fill(A, '100÷0');
    await p.click('#input-form [data-cat]');
    await p.click('#input-form button[type=submit]'); await p.waitForTimeout(300);
    check('0で割る式は記録しない', (await toast(p)).includes('計算式を確認'));
    await p.fill(A, '100-300');
    await p.click('#input-form button[type=submit]'); await p.waitForTimeout(300);
    check('マイナスになる式は記録しない', (await toast(p)).includes('計算式を確認'));

    // 式のまま記録しても計算結果で保存
    await p.fill(A, '1200+340');
    await p.click('#input-form button[type=submit]'); await p.waitForTimeout(300);
    check('式のまま記録すると計算結果で保存', (await toast(p)).includes('¥1,540'));
    check('記録後は金額欄が空に戻る', (await p.inputValue(A)) === '');

    // 固定費の金額欄でも計算できる
    await go(p, 'settings');
    await p.click('[data-toggle-rec]'); await p.waitForTimeout(200);
    await p.click('[data-add-rec]'); await p.waitForTimeout(200);
    await p.click('#modal input[name=amount]');
    check('固定費の金額欄にも計算ボタン', await p.isVisible('#modal .calc'));
    await p.fill('#modal input[name=amount]', '3000*2');
    check('固定費の金額欄で計算結果を表示', (await p.textContent('#modal [data-calc-result]')) === '= ¥6,000');

    await p.fill('#modal input[name=amount]', 'alert(1)+2');
    check('数字・演算子以外の文字は捨てる', (await p.inputValue('#modal input[name=amount]')) === '1+2');
    check('ページエラーなし（計算）', p.errors.length === 0, p.errors.join(' / '));
    await p.context().close();
  }

  // ---------- セキュリティ ----------
  {
    const p = await newPage(browser);
    const evil = 'x"><img src=x onerror="window.__pwned=1">';
    const q = (v) => `"${v.replace(/"/g, '""')}"`;
    const head = 'データ種別,日付,区分,大分類,カテゴリ,アイコン,金額,メモ,状態,名前,金額タイプ,頻度(か月),支払日,次回日,有効,並び順,非表示,ID,カテゴリID,固定費ID,作成日時';
    const evilCsv = path.join(TMP, 'evil.csv');
    fs.writeFileSync(evilCsv, `﻿${head}\r\nカテゴリ,,支出,消費,食費,🍙,,,,,,,,,,5,いいえ,${q(evil)},,,2026-01-01\r\n`);
    await go(p, 'settings');
    await p.setInputFiles('[data-restore-file]', evilCsv); await p.waitForTimeout(500);
    check('細工したCSVは復元を拒否', (await toast(p)).includes('形式が正しくありません'));

    // 検証をすり抜けた不正データが入っていても、表示で実行されない
    await replaceAll(p, {
      categories: [{ id: evil, kind: 'expense', major: 'consumption', name: '<b>x</b>', icon: '<img src=x onerror=window.__pwned=1>', sort_order: 5, archived: false, created_at: 'a' }],
      transactions: [{ id: `${evil}t`, category_id: evil, amount: 1, date: '2026-01-01', memo: '<img src=x onerror=window.__pwned=1>', status: 'confirmed', recurring_id: null, created_at: 'b' }],
      recurring: [{ id: `${evil}r`, category_id: evil, name: '<script>window.__pwned=1</script>', amount: 1, amount_type: 'fixed', interval_months: 1, day_of_month: 1, next_date: '2099-01-01', active: true, created_at: 'c' }],
    });
    await p.reload(); await p.waitForSelector('#app:not([hidden])');
    for (const v of ['input', 'history', 'charts', 'settings']) await go(p, v);
    await p.click('[data-toggle-rec]'); await p.waitForTimeout(200);
    check('不正データを表示してもスクリプトは動かない', !(await p.evaluate(() => window.__pwned))
      && (await p.evaluate(() => document.querySelectorAll('img').length)) === 0);

    // Excel 数式対策（出力で ' を付け、復元で戻す）
    await replaceAll(p, {
      categories: [{ id: 'c1', kind: 'expense', major: 'consumption', name: '=食費', icon: '🍙', sort_order: 5, archived: false, created_at: 'a' }],
      transactions: [{ id: 't1', category_id: 'c1', amount: 1, date: '2026-01-01', memo: '=1+1', status: 'confirmed', recurring_id: null, created_at: 'b' }],
      recurring: [],
    });
    await go(p, 'input'); await go(p, 'settings');
    const fp = await download(p, '[data-backup=download]', 'formula.csv');
    check('CSVで数式になる文字を無効化', fs.readFileSync(fp, 'utf8').includes("'=1+1"));
    await p.setInputFiles('[data-restore-file]', fp); await p.waitForTimeout(500);
    const d = await exportAll(p);
    check('復元するとメモは元に戻る', d.transactions[0].memo === '=1+1' && d.categories[0].name === '=食費');
    check('ページエラーなし（セキュリティ）', p.errors.length === 0, p.errors.join(' / '));
    await p.context().close();
  }

  await browser.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? `\n${failed}件 失敗` : '\nすべて成功');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
