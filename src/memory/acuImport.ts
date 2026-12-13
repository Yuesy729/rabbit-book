import { flushLeavesNow } from './chatSave';
import { getContext, type STContext } from '@/st/context';
import { itemId, npcId, planId, deriveMemory } from './apply';
import { loadMemory, memory } from './store';
import { refreshInjection } from './inject';
import { MEMORY_KEY, MEMORY_VERSION, type StoredDelta, type MemSummary } from './types';
import { type Row, type Tables } from './acuTables';

type State = ReturnType<typeof deriveMemory>;
export interface AcuBatch { id: string; floor: number; createdAt: number; delta: StoredDelta }
interface Journal { keys: string[]; partition?: string }
export const ACU_KEY = 'rabbit_acu_import_v1';
function lines(row: Row, omit: string[]): string {
  return Object.entries(row).filter(([k]) => !omit.includes(k)).map(([k, v]) => k + '：' + v).join('\n');
}

export function planTables(tables: Tables, state: State, keys: string[], existing: MemSummary[], floor: number) {
  const known = new Set(keys);
  const delta: StoredDelta = {};
  const summaries: MemSummary[] = [];
  const warnings: string[] = [];
  const timestamp = Date.now();
  const id = 'acu_' + timestamp.toString(36) + '_' + Math.random().toString(36).slice(2, 9);
  const added: string[] = [];
  let skipped = 0;
  function note(subject: string, topic: string, value?: string) {
    if (value) ((delta.lifeDetails ??= {}).add ??= []).push({ subject, topics: [topic], text: topic + '：' + value });
  }
  function claim(table: string, identity: string) {
    const key = JSON.stringify([table, identity]);
    if (known.has(key)) { skipped++; return false; }
    known.add(key); added.push(key); return true;
  }
  for (const [table, rows] of tables) {
    if (table === '总结表' || table === '总体大纲') continue;
    for (const row of rows) {
      if (table === '主角信息' || table === '重要人物表') {
        const protagonist = table === '主角信息';
        const name = row['人物名称'] || row['姓名'] || row['角色名'];
        if (!name) { warnings.push(table + '有一行缺少姓名'); continue; }
        if (!claim(table, name)) continue;
        const ga = row['性别/年龄'] || '';
        const parts = ga.match(/^(男(?:性)?|女(?:性)?|非二元|未知)\s*[／/、，,|·\s]*\s*(.*)$/);
        const gender = row['性别'] || parts?.[1];
        const age = row['年龄'] || parts?.[2] || undefined;
        const excluded = ['姓名','角色名','人物名称','性别','年龄','外貌特征','职业/身份'];
        if (parts) excluded.push('性别/年龄');
        if (protagonist) {
          delta.protagonist = { gender, age, identity: row['职业/身份'], appearance: row['外貌特征'] };
          for (const field of Object.keys(delta.protagonist) as (keyof typeof delta.protagonist)[]) {
            if (state.protagonist[field as keyof State['protagonist']]) delete delta.protagonist[field];
          }
          note('user', '姓名', name);
        } else {
          const old = state.npcs.find(n => n.id === npcId(name));
          ((delta.npcs ??= {}).add ??= []).push({ name, gender, age, desc: row['外貌特征'], title: row['职业/身份'],
            personality: row['性格特点'], important: old ? undefined : true });
          excluded.push('性格特点');
        }
        for (const [k,v] of Object.entries(row)) if (!excluded.includes(k)) note(protagonist ? 'user' : name, k, v);
      } else if (table === '背包物品表') {
        const name = row['物品名称'];
        if (!name) { warnings.push('背包有一行缺少物品名称'); continue; }
        const raw = row['数量']?.normalize('NFKC') ?? '';
        const count = raw.match(/^(\d+)(?:\s*[^\d\s.+-]+)?$/);
        if (!count || !Number.isSafeInteger(Number(count[1]))) { warnings.push(name + '的数量无法识别：' + (raw || '空')); continue; }
        if (state.items.some(it => it.id === itemId(name))) { skipped++; continue; }
        if (Number(count[1]) === 0) { skipped++; continue; }
        if (!claim(table, name)) continue;
        ((delta.items ??= {}).add ??= []).push({
          name, qty: Number(count[1]), carried: true, desc: lines(row, raw === count[1] ? ['物品名称','数量'] : ['物品名称']),
        });
      } else if (table === '任务与事件表') {
        const name = row['任务名称'];
        if (!name) { warnings.push('任务有一行缺少名称'); continue; }
        if (state.plans.some(p => p.content.split('\n')[0] === name)) { skipped++; continue; }
        if (!claim(table, name)) continue;
        const plans = delta.plans ??= {};
        const items = plans.add ??= [];
        const progress = row['当前进度'] ?? '';
        const outcome = /^(已完成|完成|100[%％])$/.test(progress) ? 'done' : /^(已失败|失败)$/.test(progress) ? 'failed' :
          /^(已取消|已放弃|取消)$/.test(progress) ? 'cancelled' : undefined;
        if (outcome) (plans.resolve ??= []).push({ id: planId(id, items.length), outcome, reason: progress });
        items.push({ kind: 'plan', content: [name, lines(row, ['任务名称','任务时限'])].filter(Boolean).join('\n'), targetTime: row['任务时限'] });
      }
    }
  }
  // 编码只关联概述与明细，不把 AM 序号当作聊天楼号。
  const nodes = new Map(existing.map(n => [n.id, n]));
  const links: { parent: string; child: string }[] = [];
  for (const table of ['总结表','总体大纲'] as const) {
    const seen = new Set<string>();
    for (const row of tables.get(table) ?? []) {
      const outline = table === '总体大纲';
      const story = row[outline ? '大纲' : '纪要'];
      if (!story) { warnings.push(table + '有一行缺少正文'); continue; }
      const code = row['编码索引']?.trim().toUpperCase();
      const identity = code || JSON.stringify([row['时间跨度'] ?? '', story]);
      if (seen.has(identity)) { warnings.push(table + '存在重复条目 ' + (code || '无编码')); continue; }
      seen.add(identity);
      const nodeId = (outline ? 'acu_outline:' : 'acu_log:') + identity;
      if (claim(table, identity)) {
        const node: MemSummary = { id: nodeId, level: outline ? 2 : 1, auto: false, createdAt: timestamp,
          text: [code, story, lines(row, [outline ? '大纲' : '纪要','时间跨度','编码索引'])].filter(Boolean).join('\n'),
          timeLabel: row['时间跨度'], childIds: [], acuFloor: floor };
        summaries.push(node);
        nodes.set(nodeId, node);
      }
      if (code && nodes.has('acu_outline:' + code) && nodes.has('acu_log:' + code)) {
        links.push({ parent: 'acu_outline:' + code, child: 'acu_log:' + code });
      }
    }
  }
  return { batch: { id, floor, createdAt: timestamp, delta }, summaries, links, added, skipped, warnings };
}

export async function importTables(ctx: STContext, tables: Tables, partition?: string) {
  const id = ctx.getCurrentChatId();
  if (!id || !ctx.chat?.length || getContext()?.chat !== ctx.chat) throw new Error('请先打开目标聊天');
  const meta = ctx.chatMetadata;
  const journal = meta[ACU_KEY] as Journal | undefined;
  if (partition !== undefined && journal?.partition !== undefined && partition !== journal.partition) {
    throw new Error('本聊天已导入另一数据库分区，请分别导入对应的聊天。');
  }
  const plan = planTables(tables, deriveMemory(ctx.chat), journal?.keys ?? [], memory.summaries, ctx.chat.length - 1);
  if (!plan.added.length) return plan;
  const children = new Map(plan.links.map(l => [l.parent, l.child]));
  const forest = [...memory.summaries, ...plan.summaries].map(n => {
    const child = children.get(n.id);
    return child && !n.childIds.length ? { ...n, childIds: [child] } : n;
  });
  const before = meta[MEMORY_KEY];
  const anchor = ctx.chat[plan.batch.floor];
  const previousBatches = anchor.rabbit_acu_batches;
  if (Object.keys(plan.batch.delta).length) anchor.rabbit_acu_batches = [...(previousBatches ?? []), plan.batch];
  meta[ACU_KEY] = { partition: partition ?? journal?.partition, keys: [...(journal?.keys ?? []), ...plan.added] };
  meta[MEMORY_KEY] = { ...(before as object), version: MEMORY_VERSION, summaries: JSON.parse(JSON.stringify(forest)),
    varsTemplate: JSON.parse(JSON.stringify(memory.varTemplates.chat)) };
  try {
    await flushLeavesNow();
  } catch {
    if (previousBatches) anchor.rabbit_acu_batches = previousBatches; else delete anchor.rabbit_acu_batches;
    if (before === undefined) delete meta[MEMORY_KEY]; else meta[MEMORY_KEY] = before;
    if (journal === undefined) delete meta[ACU_KEY]; else meta[ACU_KEY] = journal;
    throw new Error('酒馆保存失败，请重试');
  }
  if (getContext()?.getCurrentChatId() === id && getContext()?.chat === ctx.chat) { loadMemory(); refreshInjection(); }
  return plan;
}
