import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {encode, type Examination} from '../src/wire/examination.js';
import {Checkpoint, type HoldRecord} from '../src/desk/checkpoint.js';
import {IntakeService} from '../src/desk/service.js';
import {loadResolutions, mergeDesks, resolveDeskInput, type DeskInput, type MergeReport} from '../src/desk/merge.js';
import {issueReceipt} from '../src/desk/receipts.js';
import {run} from '../src/desk/cli.js';

function frames(events: Examination[], start: number, meter: number): Buffer[] {
  return events.map((event, index) => encode(event, meter, start + index));
}

async function checkpointOf(events: Examination[], meter: number, start = 1): Promise<Checkpoint> {
  const service = new IntakeService();
  await service.ingest(frames(events, start, meter));
  return Checkpoint.parse(service.serialize());
}

function qualifiedEvents(lot: string, moisture: number): Examination[] {
  return [
    {action: 'open', lot, crop: 'wheat', grams: 600},
    {action: 'reading', lot, round: 1, metric: 'moisture', basisPoints: moisture},
    {action: 'reading', lot, round: 1, metric: 'foreignMatter', basisPoints: 80},
    {action: 'reading', lot, round: 1, metric: 'damaged', basisPoints: 400},
    {action: 'close', lot, round: 1},
  ];
}

function pair(p: Checkpoint, d: Checkpoint): [DeskInput, DeskInput] {
  // Fresh, independently stamped copies so calling pair() twice cannot mutate shared state.
  const primaryCopy = Checkpoint.parse(p.serialize());
  const drCopy = Checkpoint.parse(d.serialize());
  primaryCopy.markDesk('primary');
  drCopy.markDesk('disaster-recovery');
  return [
    resolveDeskInput('primary', primaryCopy),
    resolveDeskInput('disaster-recovery', drCopy),
  ];
}

// Same frozen inputs and desk identities, only the argument (read) order is reversed.
function swappedPair(p: Checkpoint, d: Checkpoint): [DeskInput, DeskInput] {
  const [primaryInput, drInput] = pair(p, d);
  return [drInput, primaryInput];
}

test('duplicate deliveries merge once while desk-only events keep their provenance', async () => {
  const shared = qualifiedEvents('COMMON-1', 1200);
  const onlyPrimary = qualifiedEvents('PRIMARY-1', 1200);
  const onlyDr = qualifiedEvents('DR-1', 1200);
  const primaryService = new IntakeService();
  await primaryService.ingest(frames(shared, 1, 10));
  await primaryService.ingest(frames(onlyPrimary, 6, 10));
  const drService = new IntakeService();
  await drService.ingest(frames(shared, 1, 10));
  await drService.ingest(frames(onlyDr, 1, 11));
  const left = Checkpoint.parse(primaryService.serialize());
  const right = Checkpoint.parse(drService.serialize());

  const merged = mergeDesks(...pair(left, right));
  const report = merged.report;
  assert.equal(report.counts.commonKeys, 5);
  assert.equal(report.counts.primaryOnlyKeys, 5);
  assert.equal(report.counts.disasterRecoveryOnlyKeys, 5);
  assert.equal(report.counts.serialConflicts, 0);
  assert.equal(report.counts.replayEntries, 15);
  const origins = new Map(report.provenance.map(entry => [entry.lot + '@' + entry.serial, entry.provenance]));
  assert.equal(origins.get('COMMON-1@1'), 'confirmed-common');
  assert.equal(origins.get('PRIMARY-1@6'), 'primary-only');
  assert.equal(origins.get('DR-1@1'), 'disaster-recovery-only');
  // Original frame coordinates still resolve in the merged ledger.
  for (const serial of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    assert.ok(merged.checkpoint.serial(10, serial), 'primary serial ' + serial + ' must remain addressable');
  }
  for (const serial of [1, 2, 3, 4, 5]) {
    assert.ok(merged.checkpoint.serial(11, serial), 'DR serial ' + serial + ' must remain addressable');
  }
  assert.deepEqual(merged.checkpoint.lots().map(view => view.id).sort(),
                   ['COMMON-1', 'DR-1', 'PRIMARY-1']);
});

test('same serial with different content quarantines the implicated sample regardless of read order', async () => {
  const lot = 'SPLIT-1';
  const leftEvents: Examination[] = [
    {action: 'open', lot, crop: 'wheat', grams: 600},
    {action: 'reading', lot, round: 1, metric: 'moisture', basisPoints: 1200},
  ];
  const rightEvents: Examination[] = [
    {action: 'open', lot, crop: 'wheat', grams: 650},
    {action: 'reading', lot, round: 1, metric: 'moisture', basisPoints: 1390},
  ];
  const left = await checkpointOf(leftEvents, 30);
  const right = await checkpointOf(rightEvents, 30);

  const firstRead = mergeDesks(...pair(left, right));
  const swapped = mergeDesks(...swappedPair(left, right));
  assert.equal(firstRead.report.reportDigest, swapped.report.reportDigest);
  assert.equal(firstRead.checkpoint.serialize(), swapped.checkpoint.serialize());

  const report = firstRead.report;
  assert.equal(report.counts.serialConflicts, 2);
  assert.equal(report.counts.unresolvedConflicts, 2);
  assert.deepEqual(report.conflicts.map(conflict => conflict.serial), [1, 2]);
  const conflict = report.conflicts[0]!;
  assert.deepEqual(conflict.variants.map(variant => variant.desk), ['primary', 'disaster-recovery']);
  assert.equal(conflict.variants[0]!.digest !== conflict.variants[1]!.digest, true);
  // Both variants keep their original meter/serial coordinates and frame digests.
  assert.deepEqual(conflict.variants.map(variant => [variant.meter, variant.serial]), [[30, 1], [30, 1]]);
  assert.deepEqual(report.holds.map(hold => hold.lot), [lot]);
  assert.deepEqual(report.holds[0]!.reasons.sort(), ['divergent-evidence', 'serial-conflict']);
  assert.deepEqual(report.holds[0]!.conflicts.map(mark => mark.serial), [1, 2]);
});

test('cross-desk open and dependent retest replay causally and qualify the same sample', async () => {
  const lot = 'CHAIN-1';
  const primaryEvents: Examination[] = [
    {action: 'open', lot, crop: 'wheat', grams: 600},
    {action: 'reading', lot, round: 1, metric: 'moisture', basisPoints: 1500},
    {action: 'reading', lot, round: 1, metric: 'foreignMatter', basisPoints: 80},
    {action: 'reading', lot, round: 1, metric: 'damaged', basisPoints: 400},
    {action: 'close', lot, round: 1},
    {action: 'retest', lot, round: 1, reason: '主台初检失败后复验'},
  ];
  const drEvents: Examination[] = [
    {action: 'reading', lot, round: 2, metric: 'moisture', basisPoints: 1200},
    {action: 'reading', lot, round: 2, metric: 'foreignMatter', basisPoints: 80},
    {action: 'reading', lot, round: 2, metric: 'damaged', basisPoints: 400},
    {action: 'close', lot, round: 2},
  ];
  const left = await checkpointOf(primaryEvents, 40, 1);
  const right = await checkpointOf(drEvents, 40, 7);
  const merged = mergeDesks(...pair(left, right));
  assert.equal(merged.report.counts.serialConflicts, 0);
  assert.equal(merged.report.holds.length, 0);
  const view = merged.checkpoint.lots().find(entry => entry.id === lot)!;
  assert.equal(view.phase, 'qualified');
  assert.equal(view.round, 2);
  // The DR round-2 readings are replayable even though the DR desk never saw the open frame.
  assert.equal(merged.checkpoint.serial(40, 10)!.outcome.state, 'accepted');
});

test('independently divergent evidence for one sample forces a recheck hold on both receipts', async () => {
  const lot = 'DIVERGE-1';
  const left = await checkpointOf(qualifiedEvents(lot, 1200), 50, 1);
  const right = await checkpointOf(qualifiedEvents(lot, 1240), 50, 1);
  // Same keys, same serials, but reading digest differs: serial conflict plus divergent evidence.
  const merged = mergeDesks(...pair(left, right));
  const hold = merged.report.holds.find(entry => entry.lot === lot)!;
  assert.ok(hold.reasons.includes('divergent-evidence'));
  assert.ok(hold.reasons.includes('serial-conflict'));
  const recheck = merged.report.receipts.recheck;
  assert.deepEqual(recheck.map(entry => entry.desk), ['primary', 'disaster-recovery']);
  assert.ok(recheck.every(entry => entry.status === 'recheck-required'));
  assert.equal(merged.report.receipts.usable.length, 0);
  // Held qualifications cannot issue new receipts.
  const service = new IntakeService(Checkpoint.parse(merged.checkpoint.serialize()));
  assert.throws(() => service.receipt(lot), {code: 'held-under-review'});
  // Each desk's original voucher digest is listed for recheck and is no longer current.
  for (const desk of [left, right]) {
    const receipt = issueReceipt(desk.lot(lot));
    assert.ok(recheck.some(entry => entry.receiptDigest === receipt.digest));
    assert.notEqual(service.verify(receipt), 'current');
  }
});

test('a receipt on a held but still-qualified lot verifies as under-review', async () => {
  // Both desks qualified the same sample on the same instrument/serial coordinates, but their
  // measured values (and thus evidence chains) differ: no serial-key conflict, yet the merged
  // desk cannot silently prefer one qualification, so it holds the lot for recheck.
  const lot = 'HOLD-Q-1';
  const left = await checkpointOf(qualifiedEvents(lot, 1200), 77, 1);
  const right = await checkpointOf(qualifiedEvents(lot, 1230), 78, 1);
  const merged = mergeDesks(...pair(left, right));
  const hold = merged.checkpoint.hold(lot)!;
  assert.deepEqual(hold.reasons, ['divergent-evidence']);
  assert.equal(merged.report.counts.serialConflicts, 0);
  assert.equal(merged.checkpoint.lot(lot).id, lot);
  const service = new IntakeService(merged.checkpoint);
  assert.throws(() => service.receipt(lot), {code: 'held-under-review'});
  // The primary's qualification content survives into the merged lot, so its original voucher
  // is held under review (not current). The DR voucher references a different instrument and no
  // longer matches the merged content, therefore reporting as changed.
  assert.equal(service.verify(issueReceipt(left.lot(lot))), 'under-review');
  assert.equal(service.verify(issueReceipt(right.lot(lot))), 'changed');
});

test('uncontested qualifications remain usable and survive an order swap', async () => {
  const left = await checkpointOf(qualifiedEvents('PASS-P', 1200), 60, 1);
  const right = await checkpointOf(qualifiedEvents('PASS-D', 1200), 61, 1);
  const a = mergeDesks(...pair(left, right));
  const b = mergeDesks(...swappedPair(left, right));
  assert.equal(a.report.reportDigest, b.report.reportDigest);
  assert.deepEqual(a.report.receipts.usable.map(entry => entry.lot).sort(), ['PASS-D', 'PASS-P']);
  assert.equal(a.report.receipts.recheck.length, 0);
  const service = new IntakeService(a.checkpoint);
  assert.equal(service.verify(service.receipt('PASS-P')), 'current');
});

test('an operator resolution replays deterministically and duplicate resolved frames stay settled', async () => {
  const lot = 'RESOLVE-1';
  const leftEvents: Examination[] = [
    {action: 'open', lot, crop: 'wheat', grams: 600},
    {action: 'reading', lot, round: 1, metric: 'moisture', basisPoints: 1200},
    {action: 'reading', lot, round: 1, metric: 'foreignMatter', basisPoints: 80},
    {action: 'reading', lot, round: 1, metric: 'damaged', basisPoints: 400},
    {action: 'close', lot, round: 1},
  ];
  const rightEvents: Examination[] = [
    {action: 'open', lot, crop: 'wheat', grams: 620},
    {action: 'reading', lot, round: 1, metric: 'moisture', basisPoints: 1380},
    {action: 'reading', lot, round: 1, metric: 'foreignMatter', basisPoints: 90},
    {action: 'reading', lot, round: 1, metric: 'damaged', basisPoints: 410},
    {action: 'close', lot, round: 1},
  ];
  const left = await checkpointOf(leftEvents, 70, 1);
  const right = await checkpointOf(rightEvents, 70, 1);
  const decisions = [1, 2, 3, 4].map(serial => ({
    meter: 70, serial, resolution: 'primary' as const, reason: '采信主台留样复核',
  }));
  const resolution = loadResolutions({schema: 1, decisions});
  const once = mergeDesks(...pair(left, right), resolution);
  // The close frame (serial 5) is byte-identical on both desks, so four frames conflict.
  assert.equal(once.report.counts.resolvedConflicts, 4);
  assert.equal(once.report.counts.unresolvedConflicts, 0);
  assert.equal(once.report.counts.suppressedResolvedDuplicates, 4);
  // Every conflict was adjudicated with a winning desk, so the sample leaves quarantine.
  assert.deepEqual(once.report.holds, []);
  // Replaying the same frozen inputs with the same resolution is idempotent.
  const again = mergeDesks(...pair(left, right), loadResolutions({schema: 1, decisions}));
  assert.equal(again.report.reportDigest, once.report.reportDigest);
  assert.equal(again.checkpoint.serialize(), once.checkpoint.serialize());
  // The winner content is the primary's moisture reading.
  const moisture = again.checkpoint.lot(lot).history[0]!.readings.moisture!;
  assert.equal(moisture.basisPoints, 1200);
  assert.equal(moisture.serial, 2);
  // A settled qualification is usable again and does not resurface as a dispute.
  assert.equal(again.report.receipts.recheck.length, 0);
  assert.deepEqual([...new Set(again.report.receipts.usable.map(entry => entry.lot))], [lot]);
  assert.ok(again.report.receipts.usable.every(entry => entry.status === 'current'));
});

test('discard resolution removes every variant and keeps the dispute out of the replay journal', async () => {
  const lot = 'DISCARD-1';
  const left = await checkpointOf(qualifiedEvents(lot, 1200), 80, 1);
  const right = await checkpointOf(qualifiedEvents(lot, 1210), 80, 1);
  const resolution = loadResolutions({schema: 1, decisions: [
    {meter: 80, serial: 2, resolution: 'discard', reason: '两版测值均作废'},
  ]});
  const merged = mergeDesks(...pair(left, right), resolution);
  assert.equal(merged.report.conflicts.find(c => c.serial === 2)!.resolution, 'discard');
  assert.equal(merged.checkpoint.serial(80, 2), undefined);
  assert.ok(merged.checkpoint.hold(lot));
});

test('resolutions naming an absent desk or an unknown key are rejected', async () => {
  // Genuine same-meter/serial conflict on serial 2 (the moisture reading differs).
  const lot = 'X-CONF';
  const left = await checkpointOf(qualifiedEvents(lot, 1200), 90, 1);
  const right = await checkpointOf(qualifiedEvents(lot, 1290), 90, 1);
  const inputs = pair(left, right);
  // A decision that does not reference any observed serial conflict is rejected,
  // including keys that only exist on one desk.
  const primaryOnly = await checkpointOf(qualifiedEvents('X-ONLY', 1200), 93, 1);
  const emptyDr = Checkpoint.parse(new IntakeService().serialize());
  assert.throws(
    () => mergeDesks(...pair(primaryOnly, emptyDr), loadResolutions({schema: 1, decisions: [
      {meter: 93, serial: 2, resolution: 'disaster-recovery'},
    ]})),
    {code: 'resolution'},
  );
  assert.throws(
    () => mergeDesks(...inputs, loadResolutions({schema: 1, decisions: [
      {meter: 90, serial: 999, resolution: 'discard'},
    ]})),
    {code: 'resolution'},
  );
  assert.throws(() => loadResolutions({schema: 1, decisions: [{meter: 1, serial: 1, resolution: 'nope'}]}),
                {code: 'resolution'});
  assert.throws(() => loadResolutions({schema: 1, decisions: [
    {meter: 1, serial: 1, resolution: 'discard'},
    {meter: 1, serial: 1, resolution: 'discard'},
  ]}), {code: 'resolution'});
  // Handing back a prior report is accepted and resolves nothing.
  const report = mergeDesks(...inputs).report;
  assert.deepEqual(loadResolutions(report).decisions, []);
});

test('rejected local decisions are re-derived against the merged union', async () => {
  // The DR desk saw a reading before any open frame: locally rejected, but after merge the
  // primary desk's open frame exists, so the union replay admits the dependent event.
  const lot = 'UNION-1';
  const primaryEvents: Examination[] = [{action: 'open', lot, crop: 'wheat', grams: 600}];
  const drEvents: Examination[] = [
    {action: 'reading', lot, round: 1, metric: 'moisture', basisPoints: 1200},
  ];
  const left = await checkpointOf(primaryEvents, 12, 1);
  const right = await checkpointOf(drEvents, 12, 2);
  assert.equal(right.serial(12, 2)!.outcome.state, 'rejected');
  const merged = mergeDesks(...pair(left, right));
  assert.equal(merged.checkpoint.serial(12, 2)!.outcome.state, 'accepted');
});

test('merge holds persist through serialization and surface in handoff and receipt verification', async () => {
  const lot = 'PERSIST-1';
  const left = await checkpointOf(qualifiedEvents(lot, 1200), 95, 1);
  const right = await checkpointOf(qualifiedEvents(lot, 1290), 95, 1);
  const merged = mergeDesks(...pair(left, right));
  const restored = Checkpoint.parse(merged.checkpoint.serialize());
  const hold: HoldRecord | undefined = restored.hold(lot);
  assert.ok(hold);
  assert.deepEqual(hold!.reasons.sort(), ['divergent-evidence', 'serial-conflict']);
  const service = new IntakeService(restored);
  assert.deepEqual(service.holds().map(entry => entry.lot), [lot]);
  const handoff = service.handoff({name: 'BATCH-9', lots: [lot], includeReceipts: false}) as
    ReturnType<IntakeService['handoff']> & {qualified: number; holds: {reason: string}[]};
  assert.equal(handoff.qualified, 0);
  assert.equal(handoff.holds[0]!.reason, 'under-review');
});

test('CLI merge is order independent, writes a new ledger and reports usable versus recheck vouchers', async () => {
  const path = await mkdtemp(join(tmpdir(), 'grain-merge-'));
  try {
    const makeLedger = async (name: string, events: Examination[], meter: number) => {
      const service = new IntakeService();
      await service.ingest(frames(events, 1, meter));
      const file = join(path, name);
      await writeFile(file, service.serialize());
      return file;
    };
    const primaryLedger = await makeLedger('primary.json', qualifiedEvents('SHARED-1', 1200), 22);
    const drEvents: Examination[] = [
      {action: 'open', lot: 'SHARED-1', crop: 'wheat', grams: 600},
      {action: 'reading', lot: 'SHARED-1', round: 1, metric: 'moisture', basisPoints: 1288},
      {action: 'reading', lot: 'SHARED-1', round: 1, metric: 'foreignMatter', basisPoints: 95},
      {action: 'reading', lot: 'SHARED-1', round: 1, metric: 'damaged', basisPoints: 410},
      {action: 'close', lot: 'SHARED-1', round: 1},
    ];
    const drLedger = await makeLedger('dr.json', drEvents, 22);
    // Frozen inputs carry their own desk identity, so argument order cannot change the result.
    await run(['stamp', primaryLedger, 'primary']);
    await run(['stamp', drLedger, 'disaster-recovery']);
    const outputA = join(path, 'merged-a.json');
    const outputB = join(path, 'merged-b.json');
    const reportA = await run(['merge', primaryLedger, drLedger, outputA]) as MergeReport;
    const reportB = await run(['merge', drLedger, primaryLedger, outputB]) as MergeReport;
    assert.equal(reportA.reportDigest, reportB.reportDigest);
    assert.equal(await readFile(outputA, 'utf8'), await readFile(outputB, 'utf8'));
    assert.equal(reportA.counts.serialConflicts, 3);
    assert.ok(reportA.receipts.recheck.some(entry => entry.lot === 'SHARED-1'));
    const conflicts = await run(['conflicts', primaryLedger, drLedger]);
    assert.ok(Array.isArray(conflicts) && (conflicts as unknown[]).length === 3);
    const holds = await run(['holds', outputA]);
    assert.deepEqual((holds as {lot: string}[]).map(entry => entry.lot), ['SHARED-1']);
  } finally {
    await rm(path, {recursive: true, force: true});
  }
});
