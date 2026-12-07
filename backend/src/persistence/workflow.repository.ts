import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import type { TaskData, TaskKind, TaskState, WorkflowTask } from '../model/workflow';

type Row = { payload: string };

function parse(row: Row): WorkflowTask {
  return JSON.parse(row.payload) as WorkflowTask;
}

function mutationKey(task: WorkflowTask): string | null {
  const intent = task.data.intent;
  if (!intent) return null;
  const target = intent.type === 'media' ? ['media', intent.instance, intent.target.id]
    : ['torrent', intent.instance, intent.type === 'remove' ? intent.hash : task.data.hash];
  return createHash('sha256').update(JSON.stringify(target)).digest('hex');
}

@Injectable()
export class WorkflowRepository {
  constructor(private readonly db: DataSource) {}

  async enqueue(kind: TaskKind, title: string, data: TaskData, key?: string, permanent = false): Promise<WorkflowTask> {
    const stamp = new Date().toISOString();
    const task: WorkflowTask = {
      id: randomUUID(), kind, title, state: 'queued', stage: '等待执行',
      createdAt: stamp, updatedAt: stamp, availableAt: Date.now(), data, items: [], candidates: [], result: {},
    };
    const queueKey = key ? createHash('sha256').update(key).digest('hex') : null;
    return this.db.transaction(async (manager) => {
      await manager.query(`
        INSERT INTO workflow_tasks (id, kind, state, available_at, queue_key, permanent_key, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = id
      `, [task.id, kind, task.state, task.availableAt, queueKey, permanent, JSON.stringify(task)]);
      if (!queueKey) return task;
      const [row] = await manager.query('SELECT CAST(payload AS CHAR CHARACTER SET utf8mb4) AS payload FROM workflow_tasks WHERE queue_key = ?', [queueKey]) as Row[];
      if (!row) throw new Error('无法读取已登记的工作流任务');
      return parse(row);
    });
  }

  async list(page: number, kind?: TaskKind, state?: TaskState): Promise<{ items: WorkflowTask[]; total: number }> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (kind) { clauses.push('kind = ?'); params.push(kind); }
    if (state) { clauses.push('state = ?'); params.push(state); }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const [count] = await this.db.query('SELECT COUNT(*) AS total FROM workflow_tasks' + where, params) as { total: number | string }[];
    const items = await this.db.query(`
      SELECT CAST(payload AS CHAR CHARACTER SET utf8mb4) AS payload FROM workflow_tasks
      ${where} ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET ?
    `, [...params, (page - 1) * 20]) as Row[];
    return { items: items.map(parse), total: Number(count.total) };
  }

  async get(id: string): Promise<WorkflowTask | undefined> {
    return this.read(this.db.manager, id);
  }

  async claim(): Promise<WorkflowTask | undefined> {
    return this.db.transaction(async (manager) => {
      const [row] = await manager.query(`
        SELECT CAST(payload AS CHAR CHARACTER SET utf8mb4) AS payload FROM workflow_tasks
        WHERE state IN ('running', 'queued') AND available_at <= ?
        ORDER BY CASE WHEN state = 'running' THEN 0 ELSE 1 END, available_at, id LIMIT 1 FOR UPDATE
      `, [Date.now()]) as Row[];
      if (!row) return;
      const task = parse(row);
      task.state = 'running';
      await this.write(manager, task);
      return task;
    });
  }

  async change(id: string, mutate: (task: WorkflowTask) => void): Promise<WorkflowTask | undefined> {
    return this.db.transaction(async (manager) => {
      const task = await this.read(manager, id, true);
      if (!task) return;
      mutate(task);
      await this.write(manager, task);
      return task;
    });
  }

  async confirmed(instance: string): Promise<Set<string>> {
    const items = await this.db.query('SELECT media_id AS id FROM workflow_media_progress WHERE instance_id = ?', [instance]) as { id: string }[];
    return new Set(items.map((item) => item.id));
  }

  async confirmMedia(instance: string, id: string): Promise<void> {
    await this.db.query(`
      INSERT INTO workflow_media_progress (instance_id, media_id)
      VALUES (?, ?) ON DUPLICATE KEY UPDATE confirmed_at = CURRENT_TIMESTAMP(6)
    `, [instance, id]);
  }

  private async read(manager: EntityManager, id: string, lock = false): Promise<WorkflowTask | undefined> {
    const [row] = await manager.query(`
      SELECT CAST(payload AS CHAR CHARACTER SET utf8mb4) AS payload FROM workflow_tasks WHERE id = ?
      ${lock ? 'FOR UPDATE' : ''}
    `, [id]) as Row[];
    return row ? parse(row) : undefined;
  }

  private async write(manager: EntityManager, task: WorkflowTask): Promise<void> {
    task.updatedAt = new Date().toISOString();
    const mutation = mutationKey(task);
    try {
      await manager.query(`
        UPDATE workflow_tasks
        SET state = ?, available_at = ?, payload = ?, mutation_key = ?,
            queue_key = CASE WHEN ? IN ('completed', 'failed') AND permanent_key = 0 AND ? IS NULL THEN NULL ELSE queue_key END
        WHERE id = ?
      `, [task.state, task.availableAt, JSON.stringify(task), mutation, task.state, mutation, task.id]);
    } catch {
      throw new Error('保存工作流任务失败');
    }
  }
}
