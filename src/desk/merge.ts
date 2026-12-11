import {FormatError, note, sha256} from '../wire/bytes.js';
import {type InstrumentRecord} from '../wire/examination.js';
import {Checkpoint, type HoldRecord, type JournalEntry, type LedgerHoldReason} from './checkpoint.js';
import {lotPhase, type Lot} from '../lab/lots.js';
import {issueReceipt} from './receipts.js';

export type DeskRole = 'primary' | 'disaster-recovery';
export type Provenance = 'confirmed-common' | 'primary-only' | 'disaster-recovery-only';
export type VariantResolution = 'unresolved' | 'primary' | 'disaster-recovery' | 'discard';
export type ReceiptReviewReason = 'current' | 'held-under-review' | 'recheck-required';

export interface DeskInput {
  role: DeskRole;
  checkpoint: Checkpoint;
}

export interface ResolutionDecision {
  meter: number;
  serial: number;
  resolution: Exclude<VariantResolution, 'unresolved'>;
  reason?: string;
}

export interface ResolutionFile {
  schema: 1;
  decisions: ResolutionDecision[];
}

export interface VariantView {
  desk: DeskRole;
  meter: number;
  serial: number;
  digest: string;
  lot: string;
}

export interface ConflictView {
  meter: number;
  serial: number;
  resolution: VariantResolution;
  variants: VariantView[];
}

export interface ProvenanceEntry {
  meter: number;
  serial: number;
  digest: string;
  lot: string;
  provenance: Provenance;
}

export interface HoldView {
  lot: string;
  reasons: LedgerHoldReason[];
  conflicts: {meter: number; serial: number}[];
}

export interface ReceiptReview {
  lot: string;
  desk: DeskRole;
  receiptDigest: string;
  status: ReceiptReviewReason;
}

export interface MergeReport {
  primaryDigest: string;
  disasterRecoveryDigest: string;
  counts: MergeCounts;
  provenance: ProvenanceEntry[];
  conflicts: ConflictView[];
  holds: HoldView[];
  receipts: {usable: ReceiptReview[]; recheck: ReceiptReview[]};
  mergedDigest: string;
  reportDigest: string;
}

export interface MergeCounts {
  commonKeys: number;
  primaryOnlyKeys: number;
  disasterRecoveryOnlyKeys: number;
  serialConflicts: number;
  resolvedConflicts: number;
  unresolvedConflicts: number;
  suppressedResolvedDuplicates: number;
  divergentLots: number;
  heldLots: number;
  replayEntries: number;
}

export interface MergeResult {
  checkpoint: Checkpoint;
  report: MergeReport;
}

const ROLE_RANK: Record<DeskRole, number> = {primary: 0, 'disaster-recovery': 1};

function serialKey(meter: number, serial: number): string {
  return meter + ':' + serial;
}

interface Variant extends VariantView {
  record: InstrumentRecord;
}

function snapshotEntries(checkpoint: Checkpoint): JournalEntry[] {
  // The full replay journal, not only lot-attached evidence: locally rejected frames must
  // still be re-evaluated against the merged union.
  return checkpoint.journal();
}

function collect(input: DeskInput): Map<string, Variant[]> {
  const byKey = new Map<string, Variant[]>();
  for (const source of snapshotEntries(input.checkpoint)) {
    const {record} = source;
    const variant: Variant = {
      desk: input.role,
      meter: record.meter,
      serial: record.serial,
      digest: record.digest,
      lot: record.event.lot,
      record,
    };
    const bucket = byKey.get(serialKey(record.meter, record.serial)) ?? [];
    bucket.push(variant);
    byKey.set(serialKey(record.meter, record.serial), bucket);
  }
  return byKey;
}

function fingerprint(checkpoint: Checkpoint, lot: string): string {
  // Content identity only: the desk-role wrapper and merge holds must not change the fingerprint.
  const rows = checkpoint.evidenceFor(lot).map(entry => entry.record.digest);
  return sha256(JSON.stringify(rows));
}

function deskDigest(checkpoint: Checkpoint): string {
  // Hash the replay content rather than the wrapped journal, so stamping a desk identity does
  // not alter the digest used inside the merge report.
  return sha256(JSON.stringify(checkpoint.journal().map(entry => entry.record.digest)));
}

function lookupLot(checkpoint: Checkpoint, lot: string): Lot | undefined {
  try {
    return checkpoint.lot(lot);
  } catch {
    return undefined;
  }
}

function viewVariant(variant: Variant): VariantView {
  return {desk: variant.desk, meter: variant.meter, serial: variant.serial,
          digest: variant.digest, lot: variant.lot};
}

export function loadResolutions(raw: unknown): ResolutionFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FormatError('resolution', 'resolution input must be a JSON object');
  }
  const value = raw as Record<string, unknown>;
  // A prior merge report handed back unchanged never carries operator decisions.
  if ('reportDigest' in value && !('decisions' in value)) return {schema: 1, decisions: []};
  if (value.schema !== 1 || !Array.isArray(value.decisions)) {
    throw new FormatError('resolution', 'resolution file requires schema 1 and a decisions array');
  }
  const seen = new Set<string>();
  const decisions: ResolutionDecision[] = [];
  for (const item of value.decisions as unknown[]) {
    if (!item || typeof item !== 'object') throw new FormatError('resolution', 'each decision needs an object');
    const decision = item as Record<string, unknown>;
    if (!Number.isInteger(decision.meter) || (decision.meter as number) <= 0) {
      throw new FormatError('resolution', 'decision meter must be a positive integer');
    }
    if (!Number.isInteger(decision.serial) || (decision.serial as number) <= 0) {
      throw new FormatError('resolution', 'decision serial must be a positive integer');
    }
    const meter = decision.meter as number;
    const serial = decision.serial as number;
    const key = serialKey(meter, serial);
    if (seen.has(key)) throw new FormatError('resolution', 'duplicate decision for ' + key);
    seen.add(key);
    if (decision.resolution !== 'primary' && decision.resolution !== 'disaster-recovery'
        && decision.resolution !== 'discard') {
      throw new FormatError('resolution', 'resolution must be primary, disaster-recovery or discard');
    }
    let reason: string | undefined;
    if (decision.reason !== undefined) {
      if (typeof decision.reason !== 'string') throw new FormatError('resolution', 'reason must be a string');
      reason = note(decision.reason);
    }
    decisions.push({meter, serial, resolution: decision.resolution, ...(reason ? {reason} : {})});
  }
  return {schema: 1, decisions};
}

/**
 * Resolve the desk role for a frozen journal. A journal stamped with a desk identity always
 * keeps it; swapping argument positions therefore cannot swap which side is the primary desk.
 */
export function resolveDeskInput(requested: DeskRole, checkpoint: Checkpoint): DeskInput {
  const stamped = checkpoint.deskIdentity();
  return {role: stamped ?? requested, checkpoint};
}

/**
 * Merge two frozen desk journals. The result depends only on the journal content and the
 * explicit desk roles, never on which argument is read first.
 */
export function mergeDesks(primaryInput: DeskInput, disasterInput: DeskInput,
                          resolutionFile: ResolutionFile = {schema: 1, decisions: []}): MergeResult {
  const roleOf = new Map<DeskRole, DeskInput>();
  for (const input of [primaryInput, disasterInput]) {
    if (input.role !== 'primary' && input.role !== 'disaster-recovery') {
      throw new FormatError('merge-role', 'desk role must be primary or disaster-recovery');
    }
    if (roleOf.has(input.role)) throw new FormatError('merge-role', 'the two desks must use distinct roles');
    roleOf.set(input.role, input);
  }
  const primary = roleOf.get('primary')!;
  const disaster = roleOf.get('disaster-recovery')!;

  const decisionByKey = new Map<string, ResolutionDecision>();
  for (const decision of resolutionFile.decisions) {
    decisionByKey.set(serialKey(decision.meter, decision.serial), decision);
  }

  const primaryMap = collect(primary);
  const disasterMap = collect(disaster);
  const allKeys = new Set([...primaryMap.keys(), ...disasterMap.keys()]);

  const provenance: ProvenanceEntry[] = [];
  const conflicts: ConflictView[] = [];
  const cleanRecords: InstrumentRecord[] = [];
  // lot -> serial key -> how that conflict was settled (unresolved counts as still open)
  const lotConflicts = new Map<string, Map<string, VariantResolution>>();
  let commonKeys = 0;
  let primaryOnlyKeys = 0;
  let disasterOnlyKeys = 0;
  let resolvedConflicts = 0;
  let suppressedResolvedDuplicates = 0;

  for (const key of [...allKeys].sort()) {
    const left = primaryMap.get(key) ?? [];
    const right = disasterMap.get(key) ?? [];
    const variants = [...left, ...right].sort((a, b) => ROLE_RANK[a.desk] - ROLE_RANK[b.desk]);
    const distinctDigests = new Set(variants.map(variant => variant.digest));

    if (left.length && right.length) commonKeys++;
    else if (left.length) primaryOnlyKeys++;
    else disasterOnlyKeys++;

    if (distinctDigests.size === 1) {
      // Identical frame bytes: a duplicate delivery is mutually confirmed (both desks)
      // or the only copy (one desk). Either way it replays once under its original key.
      const chosen = variants[0]!;
      provenance.push({
        meter: chosen.meter, serial: chosen.serial, digest: chosen.digest, lot: chosen.lot,
        provenance: left.length && right.length ? 'confirmed-common'
          : left.length ? 'primary-only' : 'disaster-recovery-only',
      });
      cleanRecords.push(chosen.record);
      continue;
    }

    // Same meter/serial carrying different frame content: quarantine, never first-writer-wins.
    const decision = decisionByKey.get(key);
    let resolution: VariantResolution = 'unresolved';
    if (decision) {
      if (decision.resolution !== 'discard' && !variants.some(variant => variant.desk === decision.resolution)) {
        throw new FormatError('resolution', 'decision for ' + key + ' names a desk that holds no variant');
      }
      resolution = decision.resolution;
      resolvedConflicts++;
    }
    conflicts.push({meter: variants[0]!.meter, serial: variants[0]!.serial,
                    resolution, variants: variants.map(viewVariant)});
    for (const variant of variants) {
      const bucket = lotConflicts.get(variant.lot) ?? new Map<string, VariantResolution>();
      bucket.set(key, resolution);
      lotConflicts.set(variant.lot, bucket);
    }
    if (resolution === 'unresolved' || resolution === 'discard') continue;
    const winner = variants.find(variant => variant.desk === resolution);
    if (!winner) throw new FormatError('resolution', 'decision for ' + key + ' cannot be replayed');
    cleanRecords.push(winner.record);
    suppressedResolvedDuplicates += variants.length - 1;
  }

  // Deterministic replay across the union: instrument/serial order is the causal order,
  // so cross-desk opens and dependent retests replay correctly in either read order.
  cleanRecords.sort((a, b) =>
    a.meter - b.meter || a.serial - b.serial || a.digest.localeCompare(b.digest));
  const conflictKeys = new Set(conflicts.map(conflict => serialKey(conflict.meter, conflict.serial)));
  for (const key of decisionByKey.keys()) {
    if (!conflictKeys.has(key)) {
      throw new FormatError('resolution', 'decision for ' + key + ' does not reference a serial conflict');
    }
  }
  const merged = new Checkpoint();
  for (const record of cleanRecords) merged.append(record);

  const lotIDs = new Set([
    ...primary.checkpoint.lots().map(view => view.id),
    ...disaster.checkpoint.lots().map(view => view.id),
  ]);
  const holdBuilders = new Map<string, {
    reasons: Set<LedgerHoldReason>;
    conflicts: Map<string, {meter: number; serial: number}>;
  }>();
  const ensureHold = (lot: string) => {
    const builder = holdBuilders.get(lot) ?? {reasons: new Set<LedgerHoldReason>(), conflicts: new Map()};
    holdBuilders.set(lot, builder);
    return builder;
  };
  const markOf = (key: string) => {
    const [meterText, serialText] = key.split(':');
    return {meter: Number(meterText), serial: Number(serialText)};
  };
  for (const [lot, keys] of lotConflicts) {
    const open = [...keys.values()].some(status => status !== 'primary' && status !== 'disaster-recovery');
    if (open) {
      // Only fully adjudicated serial conflicts leave quarantine; unresolved and discarded
      // frames keep every implicated sample and voucher on hold.
      const builder = ensureHold(lot);
      builder.reasons.add('serial-conflict');
      for (const [key] of keys) builder.conflicts.set(key, markOf(key));
    }
  }
  for (const lot of [...lotIDs].sort()) {
    const leftLot = lookupLot(primary.checkpoint, lot);
    const rightLot = lookupLot(disaster.checkpoint, lot);
    if (!leftLot || !rightLot || fingerprint(primary.checkpoint, lot) === fingerprint(disaster.checkpoint, lot)) {
      continue;
    }
    const openConflict = [...(lotConflicts.get(lot)?.values() ?? [])]
      .some(status => status !== 'primary' && status !== 'disaster-recovery');
    // Independently diverging evidence chains stay on review. Serial conflicts that were fully
    // adjudicated remove the hold; any other divergence still requires a qualification recheck.
    if (openConflict || !lotConflicts.has(lot)) ensureHold(lot).reasons.add('divergent-evidence');
  }

  const holds: HoldRecord[] = [...holdBuilders.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([lot, builder]) => ({
      lot,
      reasons: [...builder.reasons],
      conflicts: [...builder.conflicts.values()].sort((a, b) => a.meter - b.meter || a.serial - b.serial),
    }));
  merged.markHolds(holds);
  const held = new Map(holds.map(hold => [hold.lot, hold]));

  // Original vouchers: still usable when the qualification rests on uncontested evidence;
  // any qualification touching a held sample needs recheck.
  const usable: ReceiptReview[] = [];
  const recheck: ReceiptReview[] = [];
  for (const input of [primary, disaster]) {
    for (const view of input.checkpoint.lots()) {
      const lot = lookupLot(input.checkpoint, view.id);
      if (!lot || lotPhase(lot) !== 'qualified') continue;
      const hold = held.get(view.id);
      const status: ReceiptReviewReason = !hold ? 'current'
        : hold.reasons.includes('divergent-evidence') ? 'recheck-required' : 'held-under-review';
      const review: ReceiptReview = {lot: view.id, desk: input.role,
                                     receiptDigest: issueReceipt(lot).digest, status};
      (status === 'current' ? usable : recheck).push(review);
    }
  }
  const sortReview = (reviews: ReceiptReview[]) => reviews.sort((a, b) =>
    a.lot.localeCompare(b.lot, 'en') || ROLE_RANK[a.desk] - ROLE_RANK[b.desk]);
  sortReview(usable);
  sortReview(recheck);

  provenance.sort((a, b) => a.meter - b.meter || a.serial - b.serial || a.digest.localeCompare(b.digest));
  conflicts.sort((a, b) => a.meter - b.meter || a.serial - b.serial);

  const header = {primaryDigest: deskDigest(primary.checkpoint),
                  disasterRecoveryDigest: deskDigest(disaster.checkpoint)};
  const counts: MergeCounts = {
    commonKeys,
    primaryOnlyKeys,
    disasterRecoveryOnlyKeys: disasterOnlyKeys,
    serialConflicts: conflicts.length,
    resolvedConflicts,
    unresolvedConflicts: conflicts.filter(conflict => conflict.resolution === 'unresolved').length,
    suppressedResolvedDuplicates,
    divergentLots: holds.filter(hold => hold.reasons.includes('divergent-evidence')).length,
    heldLots: holds.length,
    replayEntries: cleanRecords.length,
  };
  const mergedDigest = deskDigest(merged);
  const body = {...header, counts, provenance, conflicts, holds,
                receipts: {usable, recheck}, mergedDigest};
  return {checkpoint: merged, report: {...body, reportDigest: sha256(JSON.stringify(body))}};
}
