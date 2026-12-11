import {FormatError, sha256} from '../wire/bytes.js';
import {type InstrumentRecord} from '../wire/examination.js';
import {Registry, type RegisterResult} from '../lab/registry.js';
import type {DeskRole} from './merge.js';

const MAX_ENTRIES = 50_000;

export interface JournalEntry {
  record: InstrumentRecord;
  result: RegisterResult;
}

export type LedgerHoldReason = 'serial-conflict' | 'divergent-evidence';

export interface HoldConflict {
  meter: number;
  serial: number;
}

export interface HoldRecord {
  lot: string;
  reasons: LedgerHoldReason[];
  conflicts: HoldConflict[];
}

export interface JournalBody {
  version: 1 | 2;
  entries: JournalEntry[];
  holds?: HoldRecord[];
  desk?: DeskRole;
}

function validRecord(value: InstrumentRecord): boolean {
  return value && Number.isInteger(value.meter) && value.meter > 0
    && Number.isInteger(value.serial) && value.serial > 0
    && typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest)
    && typeof value.event === 'object' && value.event !== null;
}

export class Checkpoint {
  private readonly registry = new Registry();
  private readonly entries: JournalEntry[] = [];
  private readonly sourceRows = new Map<string, JournalEntry[]>();
  private holds: HoldRecord[] = [];
  private desk: DeskRole | undefined;

  private static validHold(value: unknown): value is HoldRecord {
    if (!value || typeof value !== 'object') return false;
    const hold = value as Record<string, unknown>;
    if (typeof hold.lot !== 'string' || !Array.isArray(hold.reasons) || !Array.isArray(hold.conflicts)) return false;
    const reasons = hold.reasons as unknown[];
    if (!reasons.length || !reasons.every(reason => reason === 'serial-conflict' || reason === 'divergent-evidence')) {
      return false;
    }
    return (hold.conflicts as unknown[]).every(conflict => {
      if (!conflict || typeof conflict !== 'object') return false;
      const mark = conflict as Record<string, unknown>;
      return Number.isInteger(mark.meter) && (mark.meter as number) > 0
        && Number.isInteger(mark.serial) && (mark.serial as number) > 0;
    });
  }

  markHolds(holds: readonly HoldRecord[]): void {
    this.holds = holds.map(hold => structuredClone(hold));
  }

  markDesk(role: DeskRole): void {
    this.desk = role;
  }

  deskIdentity(): DeskRole | undefined {
    return this.desk;
  }

  hold(lot: string): HoldRecord | undefined {
    return this.holds.find(hold => hold.lot === lot);
  }

  holdList(): HoldRecord[] {
    return structuredClone(this.holds);
  }

  append(record: InstrumentRecord): RegisterResult {
    if (!validRecord(record)) throw new FormatError('checkpoint-record', 'invalid evidence record');
    if (this.entries.length >= MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'intake ledger reached its evidence capacity');
    }
    const result = this.registry.admit(record);
    const entry = {record: structuredClone(record), result: structuredClone(result)};
    this.entries.push(entry);
    const rows = this.sourceRows.get(record.event.lot) ?? [];
    rows.push(entry);
    this.sourceRows.set(record.event.lot, rows);
    return result;
  }

  lot(id: string) {
    return this.registry.lot(id);
  }

  serial(meter: number, serial: number) {
    return this.registry.serial(meter, serial);
  }

  lots() {
    return this.registry.summaries();
  }

  totals() {
    return this.registry.totals();
  }

  evidenceFor(lot: string) {
    return structuredClone(this.sourceRows.get(lot) || []);
  }

  /** Every journal entry in replay order, including locally rejected frames. */
  journal(): JournalEntry[] {
    return structuredClone(this.entries);
  }

  get size(): number {
    return this.entries.length;
  }

  serialize(): string {
    const body: JournalBody = {
      version: this.holds.length || this.desk ? 2 : 1,
      entries: this.entries,
      ...(this.holds.length ? {holds: this.holds} : {}),
      ...(this.desk ? {desk: this.desk} : {}),
    };
    return JSON.stringify({body, digest: sha256(JSON.stringify(body))});
  }

  static parse(raw: string): Checkpoint {
    let journal;
    try {
      journal = JSON.parse(raw) as {body: JournalBody; digest: string};
    } catch {
      throw new FormatError('journal-json', 'the intake ledger is not valid JSON');
    }
    if ((journal?.body?.version !== 1 && journal?.body?.version !== 2) || !Array.isArray(journal.body.entries)) {
      throw new FormatError('journal-version', 'the intake ledger has an unsupported format');
    }
    if (journal.body.entries.length > MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'the stored intake ledger is over capacity');
    }
    if (sha256(JSON.stringify(journal.body)) !== journal.digest) {
      throw new FormatError('journal-digest', 'the intake ledger does not match its stored digest');
    }
    const holds = journal.body.version === 2 ? journal.body.holds ?? [] : [];
    if (!Array.isArray(holds) || !holds.every(Checkpoint.validHold)) {
      throw new FormatError('journal-holds', 'the stored merge holds are malformed');
    }
    const desk = journal.body.desk;
    if (desk !== undefined && desk !== 'primary' && desk !== 'disaster-recovery') {
      throw new FormatError('journal-desk', 'the stored desk identity is invalid');
    }
    const checkpoint = new Checkpoint();
    for (const entry of journal.body.entries) {
      if (!entry || JSON.stringify(checkpoint.append(entry.record)) !== JSON.stringify(entry.result)) {
        throw new FormatError('journal-replay', 'stored outcome differs from replay');
      }
    }
    checkpoint.markHolds(holds);
    if (desk) checkpoint.markDesk(desk);
    return checkpoint;
  }
}
