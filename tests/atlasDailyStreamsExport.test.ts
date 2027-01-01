import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT_DIR = process.cwd();
const ATLAS_DIR = path.join(ROOT_DIR, 'docs/research/atlas');
const CSV_PATH = path.join(ATLAS_DIR, 'atlas_daily_streams.csv');
const MANIFEST_PATH = path.join(ATLAS_DIR, 'atlas_manifest.json');
const TRIAL_REGISTER_PATH = path.join(ROOT_DIR, 'docs/research/trial_register.json');

const EXPECTED_COLUMNS = [
  'date',
  'era',
  'regime',
  'e1_r',
  's4b_r',
  'k13f_btc_ret',
  'k13f_gold_ret',
  'k13f_weight_btc',
  'k13f_weight_gold',
  'perp_margin_used_pct',
  'fees_r',
  'all40_bull_share',
  'e1_r_c2',
  's4b_r_c2',
  'e1_trades_closed',
  's4b_trades_closed',
  'timestop_exits',
  'k13f_btc_mom',
  'k13f_gold_mom',
  'k13f_btc_rv12w',
  'k13f_gold_rv12w',
  'k13f_is_rebalance_day',
  'k13f_turnover_pct',
  'k13f_spot_sell_event',
  'intra_dd_excursion_pct',
  'ref_v8_equity_2k_c1',
  'ref_k13f_coupled_equity_2k_c1',
] as const;

const INT_COLS = new Set([
  'e1_trades_closed',
  's4b_trades_closed',
  'timestop_exits',
  'k13f_is_rebalance_day',
  'k13f_spot_sell_event',
]);

const VALID_REGIMES = new Set(['BULL_HIGH_BREADTH', 'NEUTRAL_CHOP', 'BEAR_LOW_BREADTH']);
const VALID_ERAS = new Set(['ERA0_MED180', 'ERA1', 'ERA2']);

function parseCsv(csvText: string): { headers: string[]; rows: Array<Record<string, string>> } {
  const lines = csvText.trim().split(/\r?\n/);
  assert.ok(lines.length > 100, 'CSV must contain header and daily rows');
  const headers = lines[0].split(',');
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = lines[i].split(',');
    assert.equal(vals.length, headers.length, `Column count mismatch at line ${i + 1}`);
    const row: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      row[headers[j]] = vals[j];
    }
    rows.push(row);
  }
  return { headers, rows };
}

function calcStats(returns: number[]): { sharpe: number; closeMaxDdPct: number; maxUwDays: number } {
  const n = returns.length;
  const mean = returns.reduce((a, b) => a + b, 0) / n;
  const variance = returns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (n - 1);
  const std = Math.sqrt(variance);
  const sharpe = std > 0 ? (mean / std) * Math.sqrt(365) : 0;

  let eq = 1;
  let peak = 1;
  let maxDd = 0;
  let uw = 0;
  let maxUw = 0;
  for (const r of returns) {
    eq *= 1 + r;
    if (eq >= peak) {
      peak = eq;
      uw = 0;
    } else {
      uw += 1;
      if (uw > maxUw) maxUw = uw;
      const dd = ((peak - eq) / peak) * 100;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return { sharpe, closeMaxDdPct: maxDd, maxUwDays: maxUw };
}

test('Atlas 6Y Export: files exist, lightweight (<500 KB), exact schema & K=15 governance', () => {
  assert.ok(fs.existsSync(CSV_PATH), 'atlas_daily_streams.csv must exist');
  assert.ok(fs.existsSync(MANIFEST_PATH), 'atlas_manifest.json must exist');

  const csvSize = fs.statSync(CSV_PATH).size;
  const manifestSize = fs.statSync(MANIFEST_PATH).size;
  assert.ok(csvSize + manifestSize < 500 * 1024, `Combined export must be < 500 KB (got ${csvSize + manifestSize} B)`);

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
    schema_version: string;
    k_trials: number;
    row_count: number;
    parity_checks: { status: string; max_abs_return_drift_pp: number; max_abs_sharpe_drift: number };
  };
  const trialReg = JSON.parse(fs.readFileSync(TRIAL_REGISTER_PATH, 'utf8')) as { K: number };

  assert.equal(manifest.schema_version, '1.0');
  assert.equal(manifest.k_trials, 15);
  assert.equal(trialReg.K, 15, 'trial_register.json MUST remain strictly at K = 15');
  assert.equal(manifest.parity_checks.status, 'PASS');
  assert.ok(manifest.parity_checks.max_abs_return_drift_pp < 0.05);
  assert.ok(manifest.parity_checks.max_abs_sharpe_drift < 0.005);

  const { headers, rows } = parseCsv(fs.readFileSync(CSV_PATH, 'utf8'));
  assert.deepEqual(headers, [...EXPECTED_COLUMNS]);
  assert.equal(rows.length, manifest.row_count);
  assert.ok(rows.length >= 2161, `Expected >= 2161 daily rows, got ${rows.length}`);
});

test('Atlas 6Y Export: zero NaN/Inf, strict UTC date continuity, valid bounds & causal alignment', () => {
  const { rows } = parseCsv(fs.readFileSync(CSV_PATH, 'utf8'));
  assert.equal(rows[0].date, '2021-01-01');

  let prevMs = -1;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
    const ms = Date.parse(`${r.date}T00:00:00Z`);
    assert.ok(Number.isFinite(ms));
    if (prevMs >= 0) {
      assert.equal(ms - prevMs, 86_400_000, `Date gap or duplicate at ${r.date}`);
    }
    prevMs = ms;

    assert.ok(VALID_ERAS.has(r.era), `Invalid era ${r.era} at ${r.date}`);
    assert.ok(VALID_REGIMES.has(r.regime), `Invalid regime ${r.regime} at ${r.date}`);

    if (r.date <= '2022-11-30') assert.equal(r.era, 'ERA0_MED180');
    else if (r.date <= '2024-11-30') assert.equal(r.era, 'ERA1');
    else assert.equal(r.era, 'ERA2');

    for (const col of EXPECTED_COLUMNS) {
      if (col === 'date' || col === 'era' || col === 'regime') continue;
      const raw = r[col];
      assert.notEqual(raw, '', `Empty value in ${col} at ${r.date}`);
      assert.ok(!/nan|inf/i.test(raw), `Non-finite literal in ${col} at ${r.date}: ${raw}`);
      const num = Number(raw);
      assert.ok(Number.isFinite(num), `Non-finite number in ${col} at ${r.date}: ${raw}`);
      if (INT_COLS.has(col)) {
        assert.ok(Number.isInteger(num) && num >= 0, `Invalid integer in ${col} at ${r.date}: ${raw}`);
      }
    }

    const wBtc = Number(r.k13f_weight_btc);
    const wGold = Number(r.k13f_weight_gold);
    assert.ok(wBtc >= 0 && wBtc <= 0.3, `k13f_weight_btc out of [0,0.3] at ${r.date}: ${wBtc}`);
    assert.ok(wGold >= 0 && wGold <= 0.3, `k13f_weight_gold out of [0,0.3] at ${r.date}: ${wGold}`);
    assert.ok(wBtc + wGold <= 0.300001, `combined K13-F weight > 0.30 at ${r.date}: ${wBtc + wGold}`);

    const margin = Number(r.perp_margin_used_pct);
    assert.ok(margin >= 0 && margin <= 1, `perp_margin_used_pct out of [0,1] at ${r.date}: ${margin}`);
    assert.ok(Number(r.fees_r) >= 0, `fees_r must be >= 0 at ${r.date}`);
    const breadth = Number(r.all40_bull_share);
    assert.ok(breadth >= 0 && breadth <= 1, `all40_bull_share out of [0,1] at ${r.date}: ${breadth}`);
    assert.ok(Number(r.k13f_btc_rv12w) > 0, `k13f_btc_rv12w must be > 0 at ${r.date}`);
    assert.ok(Number(r.k13f_gold_rv12w) > 0, `k13f_gold_rv12w must be > 0 at ${r.date}`);
    assert.ok(Number(r.k13f_turnover_pct) >= 0, `k13f_turnover_pct must be >= 0 at ${r.date}`);
    assert.ok(Number(r.intra_dd_excursion_pct) <= 0, `intra_dd_excursion_pct must be <= 0 at ${r.date}`);

    const isWed = new Date(ms).getUTCDay() === 3;
    const isReb = Number(r.k13f_is_rebalance_day);
    assert.equal(isReb, isWed ? 1 : 0, `k13f_is_rebalance_day mismatch on ${r.date}`);
    if (Number(r.k13f_turnover_pct) > 0) {
      assert.equal(isReb, 1, `K13-F turnover occurred on non-rebalance day ${r.date}`);
    }
    const sellEvt = Number(r.k13f_spot_sell_event);
    assert.ok(sellEvt === 0 || sellEvt === 1);
    if (sellEvt === 1) {
      assert.ok(Number(r.k13f_turnover_pct) > 0, `Sell event without turnover on ${r.date}`);
    }

    // Causal momentum-sign alignment on rebalance days
    if (isReb === 1) {
      if (wBtc > 0.0001 && Number(r.k13f_turnover_pct) > 0 && wBtc > wGold) {
        assert.ok(
          Number(r.k13f_btc_mom) > 0 || Number(r.k13f_gold_mom) > 0,
          `Rebalance held asset without positive causal momentum on ${r.date}`
        );
      }
    }

    assert.ok(Number(r.ref_v8_equity_2k_c1) > 0);
    assert.ok(Number(r.ref_k13f_coupled_equity_2k_c1) > 0);
  }

  // Stress-date sanity checks
  const may2021 = rows.find((r) => r.date === '2021-05-19');
  const jun2023 = rows.find((r) => r.date === '2023-06-06');
  assert.ok(may2021 && Number(may2021.intra_dd_excursion_pct) < 0, '2021-05-19 must carry negative intraday excursion');
  assert.ok(jun2023 && Number(jun2023.intra_dd_excursion_pct) < 0, '2023-06-06 must carry negative intraday excursion');
});

test('Atlas 6Y Export: CSV-reconstructed curves match canonical unseal refs (<0.05 pp return, <0.005 Sharpe)', () => {
  const { rows } = parseCsv(fs.readFileSync(CSV_PATH, 'utf8'));
  const e0 = rows.filter((r) => r.era === 'ERA0_MED180');
  const m48 = rows.filter((r) => r.era === 'ERA1' || r.era === 'ERA2');

  const checkV8FromR = (subset: Array<Record<string, string>>, expRet: number, expSr: number, expDd: number, label: string) => {
    let eq = 2000;
    const rets: number[] = [];
    for (const r of subset) {
      const dr = 0.005 * (Number(r.e1_r) + Number(r.s4b_r));
      rets.push(dr);
      eq *= 1 + dr;
    }
    const retPct = (eq / 2000 - 1) * 100;
    const st = calcStats(rets);
    assert.ok(Math.abs(retPct - expRet) < 0.05, `${label} return drift too large: ${retPct.toFixed(4)} vs ${expRet}`);
    assert.ok(Math.abs(st.sharpe - expSr) < 0.005, `${label} sharpe drift too large: ${st.sharpe.toFixed(4)} vs ${expSr}`);
    assert.ok(Math.abs(st.closeMaxDdPct - expDd) < 0.05, `${label} Close-DD drift too large: ${st.closeMaxDdPct.toFixed(4)} vs ${expDd}`);
  };

  const checkRefCol = (
    subset: Array<Record<string, string>>,
    col: string,
    expRet: number,
    expSr: number,
    expDd: number,
    expUw: number,
    label: string
  ) => {
    let prev = 2000;
    const rets: number[] = [];
    for (const r of subset) {
      const eq = Number(r[col]);
      rets.push(eq / prev - 1);
      prev = eq;
    }
    const retPct = (prev / 2000 - 1) * 100;
    const st = calcStats(rets);
    assert.ok(Math.abs(retPct - expRet) < 0.05, `${label} return drift too large: ${retPct.toFixed(4)} vs ${expRet}`);
    assert.ok(Math.abs(st.sharpe - expSr) < 0.005, `${label} sharpe drift too large: ${st.sharpe.toFixed(4)} vs ${expSr}`);
    assert.ok(Math.abs(st.closeMaxDdPct - expDd) < 0.05, `${label} Close-DD drift too large: ${st.closeMaxDdPct.toFixed(4)} vs ${expDd}`);
    assert.equal(st.maxUwDays, expUw, `${label} maxUW mismatch: ${st.maxUwDays} vs ${expUw}`);
  };

  checkV8FromR(e0, 32.18, 1.207, 9.03, 'Era0 v8 from R');
  checkV8FromR(m48, 96.03, 1.167, 12.08, '48M v8 from R');
  checkRefCol(e0, 'ref_v8_equity_2k_c1', 32.18, 1.207, 9.03, 136, 'Era0 v8 ref');
  checkRefCol(m48, 'ref_v8_equity_2k_c1', 96.03, 1.167, 12.08, 307, '48M v8 ref');

  // K13-F Close-to-Close equity curve matches exact return, DD, UW; Sharpe matches manifest C2C
  // (k13_k15_lockbox_lib.py:1099 reports open-mark SOD Sharpe 1.237 / 1.642, verified in manifest)
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
    parity_checks: {
      csv_close_to_close_k13f_comparison: {
        era0_med180_k13f_c2c: { sharpe: number; close_max_dd_pct: number };
        full48m_k13f_c2c: { sharpe: number; close_max_dd_pct: number };
      };
    };
  };
  const c2c = manifest.parity_checks.csv_close_to_close_k13f_comparison;
  checkRefCol(e0, 'ref_k13f_coupled_equity_2k_c1', 35.26, c2c.era0_med180_k13f_c2c.sharpe, c2c.era0_med180_k13f_c2c.close_max_dd_pct, 163, 'Era0 K13-F ref (C2C)');
  checkRefCol(m48, 'ref_k13f_coupled_equity_2k_c1', 174.79, c2c.full48m_k13f_c2c.sharpe, c2c.full48m_k13f_c2c.close_max_dd_pct, 235, '48M K13-F ref (C2C)');
  assert.ok(Math.abs(c2c.era0_med180_k13f_c2c.sharpe - 1.237) <= 0.02, 'Era0 K13-F C2C vs SOD Sharpe delta within overnight gap');
  assert.ok(Math.abs(c2c.full48m_k13f_c2c.sharpe - 1.642) <= 0.015, '48M K13-F C2C vs SOD Sharpe delta within overnight gap');
});
