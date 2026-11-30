import { afterEach, expect, it, vi } from 'vitest';
import { chatTables, readTables } from './acuTables';
import { importTables } from './acuImport';
import { loadMemory, memory } from './store';
import { deriveMemory, pruneBrokenComps, appendOpToLatestLeaf } from './apply';
import { selectHistoryNodesBefore, selectInjectionNodes } from './inject';
import type { STContext, STMessage } from '@/st/context';

afterEach(() => vi.unstubAllGlobals());

const sheet = (name: string, headers: string[], ...rows: string[][]) =>
  ({ name, content: [[null, ...headers], ...rows.map(r => [null, ...r])] });
const sheets = {
  sheet_1: sheet('主角信息', ['人物名称','性别/年龄','外貌特征','职业/身份','过往经历','性格特点'], ['小玉','女/24岁','黑发','医生','留学','谨慎']),
  sheet_2: sheet('重要人物表', ['姓名','性别/年龄','外貌特征','持有的重要物品','是否离场','过往经历'], ['陈方','男 / 30','眼镜','徽章','是','曾经离职']),
  sheet_3: sheet('背包物品表', ['物品名称','数量','描述/效果','类别'], ['信笺','2封','署名','线索']),
  sheet_4: sheet('任务与事件表', ['任务名称','当前进度','任务时限','奖励'], ['送信','已完成','今晚','钥匙']),
  sheet_5: sheet('总结表', ['时间跨度','地点','纪要','重要对话','编码索引'], ['第一晚','北门','已经交接','明天见','AM01']),
  sheet_6: sheet('总体大纲', ['时间跨度','大纲','编码索引'], ['第一晚','一封信送达','AM01'], ['周五','另一个事件','AM05']),
  sheet_7: sheet('主角技能表', ['技能名称'], ['忽略这条']),
};
const message = (data = {}) => ({ is_user: false, is_system: false, name: '角色', mes: '聊天正文', ...data });
function setup() {
  const ctx = { chat: [message(),message()], chatMetadata: {}, getCurrentChatId: () => '故事', saveChat: vi.fn(async () => {}) } as unknown as STContext;
  vi.stubGlobal('window', { SillyTavern: { getContext: () => ctx } });
  loadMemory();
  return ctx;
}
it('recovers the latest snapshot of each sheet without mixing isolation labels or reviving empty tables', () => {
  const chat = [message({ TavernDB_ACU_Data: sheets, TavernDB_ACU_SummaryData: {sheet_5:sheets.sheet_5} }),
    message({ TavernDB_ACU_IsolatedData: JSON.stringify({ other: { independentData: {sheet_1:sheets.sheet_1} } }),
      TavernDB_ACU_IndependentData: {sheet_3:sheet('背包物品表',['物品名称','数量'])} })];
  const partitions = chatTables(chat);
  const current = readTables(partitions.get(''));
  expect(current.size).toBe(6);
  expect(current.get('背包物品表')).toEqual([]);
  expect([...readTables(partitions.get('other')).keys()]).toEqual(['主角信息']);
});
it('restores six native destinations after restart, resolves tasks, keeps ownership and AM links, and never hides chat floors', async () => {
  const ctx = setup();
  await importTables(ctx, readTables(sheets), '');
  ctx.chat = JSON.parse(JSON.stringify(ctx.chat));
  ctx.chatMetadata = JSON.parse(JSON.stringify(ctx.chatMetadata));
  loadMemory();
  expect(memory.protagonist).toMatchObject({ gender:'女',age:'24岁',identity:'医生',appearance:'黑发' });
  expect(memory.npcs[0]).toMatchObject({name:'陈方',age:'30',desc:'眼镜',important:true});
  expect(memory.lifeDetails).toEqual(expect.arrayContaining([expect.objectContaining({subject:'陈方',text:'持有的重要物品：徽章'}),
    expect.objectContaining({subject:'user',text:'过往经历：留学'})]));
  expect(memory.items).toHaveLength(1);
  expect(memory.items[0]).toMatchObject({name:'信笺',qty:2});
  expect(memory.plans[0]).toMatchObject({status:'resolved',outcome:'done',targetTime:'今晚'});
  expect(deriveMemory(ctx.chat, 1).items).toEqual([]);
  expect(memory.summaries).toHaveLength(3);
  expect(memory.summaries.find(x=>x.id==='acu_log:AM01')?.text).toContain('明天见');
  expect(memory.summaries.find(x=>x.id==='acu_outline:AM01')?.childIds).toEqual(['acu_log:AM01']);
  expect(selectInjectionNodes(memory.summaries,ctx.chat).map(x=>x.id)).toEqual(['acu_outline:AM01','acu_outline:AM05']);
  expect(selectHistoryNodesBefore(memory.summaries,ctx.chat,1)).toEqual([]);
  expect(ctx.chat.every(m=>!m.is_system && !m.extra?.rabbit_leaf)).toBe(true);
  expect((await importTables(ctx,readTables(sheets))).added).toEqual([]);
  expect(memory.items[0].qty).toBe(2);
  expect(pruneBrokenComps()).toBe(false);
  expect(appendOpToLatestLeaf({items:{update:[{name:'信笺',qty:1}]}})).toBe(true);
  loadMemory();
  expect(memory.items[0].qty).toBe(1);
  expect(memory.summaries).toHaveLength(3);
  expect(JSON.stringify(ctx)).not.toContain('忽略这条');
});
it('links a summary arriving in a later file and leaves hand edits intact', async () => {
  const ctx = setup();
  await importTables(ctx,readTables({sheet_6:sheets.sheet_6}));
  memory.summaries[0].text = '手动修改';
  await importTables(ctx,readTables({sheet_5:sheets.sheet_5}));
  expect(memory.summaries[0]).toMatchObject({text:'手动修改',childIds:['acu_log:AM01']});
});
it('can retry after a failed save without duplicating inventory', async () => {
  const ctx = setup();
  vi.mocked(ctx.saveChat).mockRejectedValueOnce(new Error('offline'));
  await expect(importTables(ctx,readTables(sheets))).rejects.toThrow('保存失败');
  expect(ctx.chatMetadata).toEqual({});
  expect((ctx.chat[1] as STMessage).rabbit_acu_batches).toBeUndefined();
  await importTables(ctx,readTables(sheets));
  expect(memory.items[0].qty).toBe(2);
});
