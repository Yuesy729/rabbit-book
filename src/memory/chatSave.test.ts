import { beforeEach, afterEach, it, vi, expect } from 'vitest';
import * as context from '@/st/context';
import * as settings from '@/api/settings';
import * as notices from '@/st/toast';
import { bindChatLifecycle, memory, saveMemory } from './store';
import { resetChatSaves, scheduleLeafFlush, flushLeavesNow } from './chatSave';
import { syncHiddenNow } from './engine';
import { createEmptyMemory } from './types';
import type { STContext, STMessage } from '@/st/context';

const ai = (mes: string, covered = false): STMessage => ({
  name: 'AI', mes, is_user: false, is_system: false,
  extra: covered ? { rabbit_leaf: { id: mes, text: '摘要', delta: {}, createdAt: 1, swipe: 0, v: 1 } } : {},
});
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
let ctx: STContext;
let id: string;
let events: Record<string, () => void>;
const initial = { keepRecent: settings.apiSettings.keepRecent, autoSummaryInterval: settings.apiSettings.autoSummaryInterval };
beforeEach(() => {
  vi.useFakeTimers();
  id = '故事';
  events = {};
  ctx = {
    chat: [ai('开场'), ai('旧剧情')], chatMetadata: {}, getCurrentChatId: () => id,
    characterId: 0, characters: [{ avatar: 'a.png' }, { avatar: 'b.png' }],
    saveChat: vi.fn(async () => {}), saveMetadataDebounced: vi.fn(), swipe: { refresh: vi.fn() },
    executeSlashCommandsWithOptions: vi.fn(), reloadCurrentChat: vi.fn(),
    eventTypes: { CHAT_CHANGED: 'change', MESSAGE_DELETED: 'del', MESSAGE_SENT: 'send', MESSAGE_RECEIVED: 'receive' },
    eventSource: { on: (e: string, fn: () => void) => { events[e] = fn; } },
  } as unknown as STContext;
  vi.spyOn(context, 'getContext').mockImplementation(() => ctx);
  vi.spyOn(notices, 'toast').mockImplementation(() => {});
  vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
  Object.assign(settings.apiSettings, { keepRecent: 0, autoSummaryInterval: 1 });
  Object.assign(memory, createEmptyMemory());
  bindChatLifecycle();
});
afterEach(() => {
  resetChatSaves();
  vi.unstubAllGlobals();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.assign(settings.apiSettings, initial);
});

it('0 层只隐藏已覆盖段，不碰手动隐藏，不重载；切回 2 层恢复原文', async () => {
  ctx.chat = [ai('A', true), { ...ai('手动隐藏'), is_system: true }, ai('B', true), ai('还没摘')];
  const original = ctx.chat.map(m => m.mes);
  const setAttribute = vi.fn();
  vi.stubGlobal('document', { getElementById: () => ({ querySelector: () => ({ setAttribute }) }) });
  await syncHiddenNow(true);
  expect(ctx.chat.map(m => !!m.extra?.rabbit_hidden)).toEqual([true, false, true, false]);
  expect(ctx.chat.map(m => m.is_system)).toEqual([true, true, true, false]);
  expect(setAttribute).toHaveBeenCalledTimes(2);
  expect(ctx.swipe?.refresh).toHaveBeenCalledOnce();
  saveMemory();
  scheduleLeafFlush();
  await vi.advanceTimersByTimeAsync(1600);
  expect(ctx.saveChat).toHaveBeenCalledOnce();
  expect(ctx.saveMetadataDebounced).not.toHaveBeenCalled();
  expect(ctx.executeSlashCommandsWithOptions).not.toHaveBeenCalled();
  expect(ctx.reloadCurrentChat).not.toHaveBeenCalled();
  settings.apiSettings.keepRecent = 2;
  await syncHiddenNow(true);
  expect(ctx.chat.map(m => m.is_system)).toEqual([true, true, false, false]);
  expect(ctx.chat.map(m => m.mes)).toEqual(original);
});

it.each(['chat', 'owner', 'reopen'])('切换聊天时不回写旧任务，即使复用同一数组 %s', async kind => {
  scheduleLeafFlush();
  if (kind === 'chat') id = '新聊天';
  if (kind === 'owner') ctx.characterId = 1;
  if (kind === 'reopen') events.change();
  ctx.chat.splice(1, 1, ai('新聊天正文'));
  await vi.advanceTimersByTimeAsync(3000);
  expect(ctx.saveChat).not.toHaveBeenCalled();
});

it('保存耗时 2.5 秒期间删楼重聊，同楼数也只补存一次最新正文', async () => {
  const writes: string[][] = [];
  vi.mocked(ctx.saveChat).mockImplementation(async () => {
    const data = ctx.chat.map(m => m.mes);
    await sleep(2500);
    writes.push(data);
  });
  const pending = flushLeavesNow();
  ctx.chat.pop();
  events.del();
  ctx.chat.push(ai('新剧情'));
  events.receive();
  await vi.advanceTimersByTimeAsync(2400);
  expect(ctx.saveChat).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(3300);
  await pending;
  expect(writes).toEqual([['开场', '旧剧情'], ['开场', '新剧情']]);
});

it('正常对话不加写，流式输出结束后再处理待保存数据', async () => {
  events.send();
  events.receive();
  events.del();
  await vi.advanceTimersByTimeAsync(3000);
  expect(ctx.saveChat).not.toHaveBeenCalled();
  const dataset = { generating: 'true' };
  vi.stubGlobal('document', { body: { dataset } });
  scheduleLeafFlush();
  await vi.advanceTimersByTimeAsync(21000);
  expect(ctx.saveChat).not.toHaveBeenCalled();
  dataset.generating = '';
  await vi.advanceTimersByTimeAsync(1500);
  expect(ctx.saveChat).toHaveBeenCalledOnce();
});

it('已发出的慢保存结束后，不把旧任务补写到新聊天', async () => {
  vi.mocked(ctx.saveChat).mockImplementation(() => sleep(2500));
  const pending = expect(flushLeavesNow()).rejects.toThrow('已切换');
  events.del();
  await vi.advanceTimersByTimeAsync(1800);
  id = '另一段';
  events.change();
  await vi.advanceTimersByTimeAsync(3000);
  await pending;
  expect(ctx.saveChat).toHaveBeenCalledOnce();
});

it('等待时聊天发生变化，主动保存也必须放弃', async () => {
  const dataset = { generating: 'true' };
  vi.stubGlobal('document', { body: { dataset } });
  const pending = expect(flushLeavesNow()).rejects.toThrow('已切换');
  events.change();
  dataset.generating = '';
  await vi.advanceTimersByTimeAsync(500);
  await pending;
  expect(ctx.saveChat).not.toHaveBeenCalled();
});

it('保存请求明确失败时只提示，不循环重写', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(ctx.saveChat).mockRejectedValueOnce(new Error('offline'));
  scheduleLeafFlush();
  await vi.advanceTimersByTimeAsync(50000);
  expect(notices.toast).toHaveBeenCalledWith(expect.stringContaining('复制最新消息'), 'warning');
  expect(ctx.saveChat).toHaveBeenCalledOnce();
});
