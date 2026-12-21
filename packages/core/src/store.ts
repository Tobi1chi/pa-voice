import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ConfirmedTurn, DelegationTask, DelegationUpdate, DeliveryResult, Role, TaskView, UndeliveredResult, UserDelivery } from "./types.ts";

export interface VoiceTurn {
  role: Role;
  text: string;
  heardText: string;
  interrupted: boolean;
  at: string;
}

export interface StoredTurn extends VoiceTurn {
  id: number;
}

export interface StoredItem {
  update: DelegationUpdate;
  cuts: number;
  order: number;
  fromDelivery?: boolean;
  supplement?: boolean;
}

export interface StoredTask {
  task: DelegationTask;
  view: TaskView;
  delegationIds: string[];
  requestTurn: number;
  startedMs: number;
  terminal?: DelegationUpdate;
  latestResultId?: string;
  cancellingResult?: string;
  locallyCancelled?: boolean;
  pending: StoredItem[];
}

export interface VoiceConversation {
  id: string;
  startedAt: string;
  endedAt: string | null;
  reason: string | null;
}

export function openVoiceStore(path: string): VoiceStore {
  return new VoiceStore(path);
}

export class VoiceStore {
  #db: DatabaseSync;
  #closed = false;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
      closeSync(openSync(path, "a", 0o600));
    }
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, startedAt TEXT NOT NULL, endedAt TEXT, reason TEXT
      );
      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY, conversationId TEXT NOT NULL, role TEXT NOT NULL,
        text TEXT NOT NULL, heardText TEXT NOT NULL, interrupted INTEGER NOT NULL, at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turns_conversation ON turns(conversationId, id);
      CREATE TABLE IF NOT EXISTS confirmed_turns (
        turnId INTEGER PRIMARY KEY REFERENCES turns(id), text TEXT NOT NULL, delivered INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS tasks (
        conversationId TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(conversationId, id)
      );
      CREATE TABLE IF NOT EXISTS updates (
        conversationId TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(conversationId, id)
      );
      CREATE TABLE IF NOT EXISTS spoken (
        scope TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(scope, id)
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        conversationId TEXT NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL, result TEXT,
        PRIMARY KEY(conversationId, key)
      );
    `);
  }

  get closed(): boolean {
    return this.#closed;
  }

  close(): void {
    if (this.#closed) return;
    this.#db.close();
    this.#closed = true;
  }

  startConversation(id: string, at: string): string {
    this.#db.prepare(`
      INSERT INTO conversations(id, startedAt) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET endedAt = NULL, reason = NULL
    `).run(id, at);
    return (this.#db.prepare("SELECT startedAt FROM conversations WHERE id = ?").get(id) as { startedAt: string }).startedAt;
  }

  endConversation(id: string, at: string, reason: string): void {
    this.#db.prepare("UPDATE conversations SET endedAt = ?, reason = ? WHERE id = ?").run(at, reason, id);
  }

  listConversations(): VoiceConversation[] {
    const rows = this.#db.prepare("SELECT id, startedAt, endedAt, reason FROM conversations ORDER BY rowid").all();
    return (rows as unknown as VoiceConversation[]).map((row) => ({ ...row }));
  }

  readTurns(conversationId: string): StoredTurn[] {
    const rows = this.#db.prepare("SELECT id, role, text, heardText, interrupted, at FROM turns WHERE conversationId = ? ORDER BY id").all(conversationId);
    return (rows as unknown as StoredTurn[]).map((row) => ({ ...row, interrupted: Boolean(row.interrupted) }));
  }

  getTurns(conversationId: string): VoiceTurn[] {
    return this.readTurns(conversationId).map(({ id, ...turn }) => turn);
  }

  addTurn(conversationId: string, turn: VoiceTurn): number {
    return Number(this.#db.prepare(`
      INSERT INTO turns(conversationId, role, text, heardText, interrupted, at) VALUES (?, ?, ?, ?, ?, ?)
    `).run(conversationId, turn.role, turn.text, turn.heardText, Number(turn.interrupted), turn.at).lastInsertRowid);
  }

  saveTurn(turn: StoredTurn): void {
    this.#db.prepare("UPDATE turns SET text = ?, heardText = ?, interrupted = ? WHERE id = ?")
      .run(turn.text, turn.heardText, Number(turn.interrupted), turn.id);
  }

  confirmTurn(id: number, text: string): boolean {
    return !!this.#db.prepare("INSERT OR IGNORE INTO confirmed_turns(turnId,text) VALUES(?,?)").run(id, text).changes;
  }

  deliveredTurn(id: number): void {
    if (!this.#closed) this.#db.prepare("UPDATE confirmed_turns SET delivered=1 WHERE turnId=?").run(id);
  }

  confirmedTurns(conversationId: string, pendingOnly = false): ConfirmedTurn[] {
    return this.#db.prepare(`SELECT t.id, t.role, c.text, t.at FROM turns t JOIN confirmed_turns c ON c.turnId=t.id
      WHERE t.conversationId=? AND (?=0 OR c.delivered=0) ORDER BY t.id`)
      .all(conversationId, +pendingOnly) as unknown as ConfirmedTurn[];
  }

  readTasks(conversationId: string): StoredTask[] {
    return this.#db.prepare("SELECT data FROM tasks WHERE conversationId = ? ORDER BY rowid").all(conversationId)
      .map(({ data }) => JSON.parse(String(data)) as StoredTask);
  }

  listTasks(conversationId: string): TaskView[] {
    return this.readTasks(conversationId).map(({ view }) => view);
  }

  takeUnspoken(conversationId: string, reason: string): UndeliveredResult[] {
    const results: UndeliveredResult[] = [];
    for (const task of this.readTasks(conversationId)) {
      if (!task.pending.length) continue;
      for (const { update, fromDelivery } of task.pending) {
        const spoken = this.isSpoken(conversationId, update.updateId) || this.isSpoken(null, update.updateId);
        if ((task.latestResultId ?? task.terminal?.updateId) === update.updateId) task.view.state = spoken ? "heard" : "undelivered";
        else if (!task.terminal) task.view.state = "question";
        if (!spoken && !fromDelivery && !task.locallyCancelled) {
          results.push({
            taskId: task.task.id, key: update.updateId, conversationId,
            request: task.task.request, text: update.text, reason,
          });
        }
      }
      task.pending = [];
      this.saveTask(task);
    }
    return results;
  }

  saveTask(task: StoredTask, update?: DelegationUpdate): void {
    const { conversationId, id } = task.task;
    const save = () => this.#db.prepare(`
      INSERT INTO tasks(conversationId, id, data) VALUES (?, ?, ?)
      ON CONFLICT(conversationId, id) DO UPDATE SET data = excluded.data
    `).run(conversationId, id, JSON.stringify(task));
    if (!update) {
      save();
      return;
    }
    this.#db.exec("BEGIN");
    try {
      this.recordUpdate(conversationId, update);
      save();
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  hasUpdate(conversationId: string, id: string): boolean {
    return this.#db.prepare("SELECT 1 FROM updates WHERE conversationId = ? AND id = ?").get(conversationId, id) !== undefined;
  }

  recordUpdate(conversationId: string, update: DelegationUpdate): void {
    this.#db.prepare("INSERT OR IGNORE INTO updates VALUES (?, ?, ?)").run(conversationId, update.updateId, JSON.stringify(update));
  }

  isSpoken(conversationId: string | null, id: string): boolean {
    return this.#db.prepare("SELECT 1 FROM spoken WHERE scope = ? AND id = ?").get(conversationId === null ? "delivery" : `task:${conversationId}`, id) !== undefined;
  }

  markSpoken(conversationId: string | null, id: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO spoken VALUES (?, ?)").run(conversationId === null ? "delivery" : `task:${conversationId}`, id);
  }

  recordDelivery(conversationId: string, delivery: UserDelivery): void {
    this.#db.prepare(`
      INSERT INTO deliveries(conversationId, key, text) VALUES (?, ?, ?)
      ON CONFLICT(conversationId, key) DO UPDATE SET text = excluded.text, result = NULL
    `).run(conversationId, delivery.key, delivery.text);
  }

  settleDelivery(conversationId: string, key: string, result: DeliveryResult): void {
    this.#db.prepare("UPDATE deliveries SET result = ? WHERE conversationId = ? AND key = ?")
      .run(JSON.stringify(result), conversationId, key);
  }
}
