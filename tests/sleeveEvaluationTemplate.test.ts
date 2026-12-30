import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SCRIPT_PATH = path.resolve(
  process.cwd(),
  'scripts/research/sleeve_evaluation_template.py'
);

test('Flaw #4b Harness: sleeve_evaluation_template.py v2 --self-test passes all INV_03, Slot, SameDir, and SAFE-04 unit assertions', () => {
  const out = execFileSync('python3', [SCRIPT_PATH, '--self-test'], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.match(out, /\[PASS\] Test 1: INV_03 one-way symbol lock/);
  assert.match(out, /\[PASS\] Test 2: maxOpenSlots=5 cap & BULL_SLOT_6/);
  assert.match(out, /\[PASS\] Test 3: maxSameDir=3 directional cap/);
  assert.match(out, /\[PASS\] Test 4: Shared SAFE-04 -4\.0R rolling-24h cap/);
  assert.match(out, /\[PASS\] Test 5: Shared SAFE-04 25% equity DD permanent hard-halt/);
  assert.match(out, /ALL SELF-TESTS PASSED!/);
});

test('Flaw #4b Harness: CLI produces valid JSON comparison across SUBORDINATE_5, FCFS_5, BULL_SLOT_6, and UNCOUPLED modes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-s3-eval-'));
  try {
    const baseDailyPath = path.join(tmpDir, 'base_daily.csv');
    const baseTradesPath = path.join(tmpDir, 'base_trades.csv');
    const candTradesPath = path.join(tmpDir, 'cand_trades.csv');
    const jsonOutPath = path.join(tmpDir, 'report.json');

    const startDay = Date.UTC(2025, 0, 1);
    const dailyLines = [
      'date_utc,era,equity_usd,peak_equity_usd,drawdown_pct,daily_pnl_usd,daily_return_pct,daily_port_r,e1_port_r,s4b_port_r,trades_closed,e1_closed,s4b_closed,open_slots_eod,e1_open_eod,s4b_open_eod,all40_bull_share,btc_close,btc_ret_1d_pct,btc_ret_7d_pct,btc_ret_30d_pct,regime_bucket',
    ];
    let eq = 2000;
    for (let i = 0; i < 45; i++) {
      const d = new Date(startDay + i * 86_400_000).toISOString().slice(0, 10);
      const pnl = i === 5 ? 10 : 0;
      const retPct = (pnl / eq) * 100;
      const pr = pnl / (eq * 0.005);
      eq += pnl;
      const bull = i >= 15 ? 0.72 : 0.35;
      const reg = bull > 0.55 ? 'BULL_HIGH_BREADTH' : 'BEAR_LOW_BREADTH';
      dailyLines.push(
        `${d},ERA2_2024_2026,${eq.toFixed(4)},${eq.toFixed(4)},0.0000,${pnl.toFixed(4)},${retPct.toFixed(6)},${pr.toFixed(4)},${pr.toFixed(4)},0,0,0,0,0,0,0,${bull},100000,0,0,0,${reg}`
      );
    }
    fs.writeFileSync(baseDailyPath, `${dailyLines.join('\n')}\n`, 'utf8');

    const t0 = startDay + 4 * 86_400_000;
    const t1 = startDay + 5 * 86_400_000;
    fs.writeFileSync(
      baseTradesPath,
      [
        'trade_id,sleeve,symbol,side,opened_at_ms,closed_at_ms,realised_pnl_usd,portfolio_r',
        `b1,E1_PURE,SOLUSDT,LONG,${t0},${t1},10.0,1.0`,
      ].join('\n') + '\n',
      'utf8'
    );

    const t2 = startDay + 20 * 86_400_000;
    const t3 = startDay + 21 * 86_400_000;
    fs.writeFileSync(
      candTradesPath,
      [
        'trade_id,sleeve,symbol,side,opened_at_ms,closed_at_ms,net_r,risk_pct',
        // Overlaps b1 on SOLUSDT -> must be rejected by INV_03!
        `c1_collide,SLEEVE_3,SOLUSDT,LONG,${t0 + 3_600_000},${t1 - 3_600_000},2.0,0.5`,
        // Clean bull-regime trade -> must be accepted!
        `c2_clean,SLEEVE_3,BTCUSDT,LONG,${t2},${t3},1.8,0.5`,
      ].join('\n') + '\n',
      'utf8'
    );

    execFileSync(
      'python3',
      [
        SCRIPT_PATH,
        '--base-daily',
        baseDailyPath,
        '--base-trades',
        baseTradesPath,
        '--cand-trades',
        candTradesPath,
        '--boot-iters',
        '200',
        '--trial-k',
        '8',
        '--json-out',
        jsonOutPath,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );

    const parsed = JSON.parse(fs.readFileSync(jsonOutPath, 'utf8'));
    assert.equal(parsed.coupled.SUBORDINATE_5.accepted_s3_trades, 1);
    assert.equal(parsed.coupled.SUBORDINATE_5.rejected_inv03_symbol, 1);
    assert.equal(parsed.coupled.SUBORDINATE_5.base_displaced_total, 0);
    assert.equal(parsed.coupled.SUBORDINATE_5.s3_accepted_net_r, 1.8);
    assert.ok(parsed.coupled.FCFS_5);
    assert.ok(parsed.coupled.BULL_SLOT_6);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
