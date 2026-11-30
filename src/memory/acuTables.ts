import type { STMessage } from '@/st/context';

export const tableNames = ['主角信息', '重要人物表', '背包物品表', '任务与事件表', '总结表', '总体大纲'] as const;
export type TableName = typeof tableNames[number];
export type Row = Record<string, string>;
export type Tables = Map<TableName, Row[]>;
type Obj = Record<string, unknown>;
function object(value: unknown): Obj {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
}

// ACU 每张表独立保存。同一分区内，每张表只取最新快照，空表也代表一次有效更新。
export function chatTables(chat: STMessage[]): Map<string, Obj> {
  const partitions = new Map<string, Obj>();
  function gather(tag: string, input: unknown) {
    const entries = Object.entries(object(input)).filter(([key]) => key.startsWith('sheet_'));
    if (!entries.length) return;
    const sheets = partitions.get(tag) ?? {};
    for (const [key, sheet] of entries) if (!(key in sheets)) sheets[key] = sheet;
    partitions.set(tag, sheets);
  }
  for (let i = chat.length - 1; i >= 0; i--) {
    if (chat[i].is_user) continue;
    const msg = chat[i] as unknown as Obj;
    for (const [tag, data] of Object.entries(object(msg.TavernDB_ACU_IsolatedData))) {
      gather(tag, object(data).independentData);
    }
    const tag = String(msg.TavernDB_ACU_Identity || '');
    gather(tag, msg.TavernDB_ACU_IndependentData);
    gather(tag, msg.TavernDB_ACU_Data);
    gather(tag, msg.TavernDB_ACU_SummaryData);
  }
  return partitions;
}

export function readTables(source: unknown): Tables {
  const tables: Tables = new Map();
  for (const [key, value] of Object.entries(object(source))) {
    if (!key.startsWith('sheet_')) continue;
    const { name, content } = object(value);
    if (!tableNames.includes(name as TableName)) continue;
    if (!Array.isArray(content) || !Array.isArray(content[0])) throw new Error(name + '缺少表头');
    const headers = content[0].map(h => String(h ?? '').trim());
    const rows = tables.get(name as TableName) ?? [];
    for (const cells of content.slice(1)) {
      if (!Array.isArray(cells)) throw new Error(name + '含无法识别的数据行');
      const row: Row = Object.create(null);
      headers.forEach((h, i) => {
        if (h && cells[i] != null && String(cells[i]).trim()) row[h] = String(cells[i]).trim();
      });
      if (Object.keys(row).length) rows.push(row);
    }
    tables.set(name as TableName, rows);
  }
  return tables;
}
