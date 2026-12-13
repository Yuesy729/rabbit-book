import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import * as settings from '@/api/settings';
import * as client from '@/api/client';
import * as notices from '@/st/toast';
import { createEmptyMemory } from './types';
import { memory } from './store';
import { currentSummaryPromise, handleGenerationIntercept, maybeSummarizePrevAi, runSummary, summarizeReceivedInterval } from './engine';
import { resetChatSaves } from './chatSave';

const msg = (mes: string, user = false): STMessage => ({
  name: user ? 'U' : 'C', mes, is_user: user, is_system: false, extra: {},
});
const answer = JSON.stringify({ summary: '两人约好见面。' });
const send = vi.fn(async () => answer);
const abort = vi.fn();
const slots = new Map<string, string>();
let ctx: STContext;
let chat: STMessage[];
let id: string;
const config = { keepRecent: 0, autoSummaryEnabled: true, autoSummaryInterval: 1, summaryMaxRetries: 0 };
const initial = Object.fromEntries(Object.keys(config).map(k => [k, settings.apiSettings[k as keyof typeof config]]));
const prompt = () => chat.filter(m => !m.is_system).map((m, index) => ({ ...m, mes: '处理后' + m.mes, index }));
const intercept = (copy = prompt(), type = 'normal') => handleGenerationIntercept(type, abort, copy);

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(settings.apiSettings, config);
  Object.assign(memory, createEmptyMemory());
  slots.clear();
  send.mockReset().mockResolvedValue(answer);
  abort.mockReset();
  id = 'same-chat';
  chat = [msg('上次提问', true), msg('上一轮原文'), msg('刚发的消息', true)];
  ctx = {
    chat, name1: 'U', name2: 'C', getCurrentChatId: () => id,
    setExtensionPrompt: (k: string, text: string) => slots.set(k, text),
  } as unknown as STContext;
  vi.spyOn(context, 'getContext').mockImplementation(() => ctx);
  vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(null);
  vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
  vi.spyOn(settings, 'getChannelForTask').mockReturnValue({ name: 'summary', model: 'test' } as settings.ApiChannel);
  vi.spyOn(client, 'requestCompletion').mockImplementation(send);
  vi.spyOn(notices, 'toast').mockImplementation(() => {});
});
afterEach(async () => {
  await currentSummaryPromise();
  resetChatSaves();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.assign(settings.apiSettings, initial);
});

it('等待副 API、刷新注入并剔除本轮副本中的原文，再放行正文', async () => {
  let unlock!: (s: string) => void;
  let started!: () => void;
  const waiting = new Promise<void>(r => { started = r; });
  send.mockImplementationOnce(() => new Promise<string>(r => { unlock = r; started(); }));
  const copy = prompt();
  const main = vi.fn();
  await maybeSummarizePrevAi(false);
  await maybeSummarizePrevAi(false);
  expect(send).not.toHaveBeenCalled();
  const pass = intercept(copy).then(blocked => {
    if (!blocked) main(copy.map(m => m.mes), slots.get('rabbit_book_memory_history'));
  });
  await waiting;
  expect(main).not.toHaveBeenCalled();
  expect(chat.some(m => m.is_system)).toBe(false);
  const material = JSON.stringify(vi.mocked(client.requestCompletion).mock.calls[0][1]);
  expect(material).toContain('上次提问');
  expect(material).toContain('上一轮原文');
  expect(material).not.toContain('刚发的消息');
  unlock(answer);
  await pass;
  expect(main).toHaveBeenCalledWith(['处理后刚发的消息'], expect.stringContaining('两人约好见面。'));
  expect(chat.map(m => m.is_system)).toEqual([true, true, false]);
  expect(chat.map(m => m.mes)).toEqual(['上次提问','上一轮原文','刚发的消息']);
  expect(await intercept(prompt(), 'regenerate')).toBe(false);
  expect(send).toHaveBeenCalledOnce();
});

it.each(['', '{}', '{"summary":" "}'])('无效摘要 %j 暂停，重试不重复插入玩家楼', async raw => {
  send.mockResolvedValueOnce(raw);
  const copy = prompt();
  expect(await intercept(copy)).toBe(true);
  expect(abort).toHaveBeenCalledWith(true);
  expect(copy).toHaveLength(3);
  expect(chat.some(m => m.is_system)).toBe(false);
  expect(await intercept(prompt(), 'regenerate')).toBe(false);
  expect(chat).toHaveLength(3);
  expect(send).toHaveBeenCalledTimes(2);
});

it('保留 0 优先于分组，收文不抢摘，未满一组也先摘', async () => {
  settings.apiSettings.autoSummaryInterval = 3;
  const latest = chat.pop()!;
  await summarizeReceivedInterval(1);
  chat.push(msg('第二次提问', true), msg('第二次回答'), latest);
  await summarizeReceivedInterval(3);
  expect(send).not.toHaveBeenCalled();
  const copy = prompt();
  expect(await intercept(copy)).toBe(false);
  expect(send).toHaveBeenCalledOnce();
  expect(copy.map(m => m.mes)).toEqual(['处理后刚发的消息']);
  expect(chat[3].extra?.rabbit_leaf?.span).toBe(4);
});

it('开场白也等待，保留番外、其他插件注入和正则处理后的新消息', async () => {
  chat.splice(0, 1, msg('手动隐藏'), msg('番外'));
  chat[0].is_system = true;
  chat[1].extra = { rabbit_omit: true };
  const copy = prompt();
  const plugin = { ...msg('其他插件'), is_system: true, index: -1 };
  copy.splice(1, 0, plugin);
  expect(await intercept(copy)).toBe(false);
  expect(copy.map(m => m.mes)).toEqual(['处理后番外','其他插件','处理后刚发的消息']);
  expect(chat[0].extra?.rabbit_hidden).toBeUndefined();
  expect(chat[2].extra?.rabbit_hidden).toBe(true);
});

it.each(['switch','edit','delete','reset','setting'])('等待期间发生 %s 不放行旧请求', async what => {
  send.mockImplementationOnce(async () => {
    if (what === 'switch') id = 'other';
    if (what === 'edit') chat[1].mes += '修改';
    if (what === 'delete') chat.pop();
    if (what === 'reset') resetChatSaves();
    if (what === 'setting') settings.apiSettings.keepRecent = 1;
    return answer;
  });
  expect(await intercept()).toBe(true);
  expect(abort).toHaveBeenCalledWith(true);
  expect(chat.some(m => m.is_system)).toBe(false);
});

it('复用未完成任务，副 API 失败时本轮不自动重发', async () => {
  send.mockRejectedValueOnce(new Error('副 API 超时'));
  const pending = runSummary(1);
  expect(await intercept()).toBe(true);
  await pending;
  expect(send).toHaveBeenCalledOnce();
  expect(abort).toHaveBeenCalledWith(true);
});

it('翻页不摘要待替换的末楼', async () => {
  chat.pop();
  expect(await intercept(prompt().slice(0, -1), 'swipe')).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it.each(['continue', 'quiet', 'impersonate'])('不干预 %s', async type => {
  expect(await intercept(prompt(), type)).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it('关闭自动摘要时不拦截', async () => {
  settings.apiSettings.autoSummaryEnabled = false;
  expect(await intercept()).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it('无上一轮 AI 时直接放行', async () => {
  chat.splice(0, 2);
  expect(await intercept()).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it('严禁误删真实聊天数组', async () => {
  expect(await handleGenerationIntercept('normal', abort, chat)).toBe(true);
  expect(chat).toHaveLength(3);
  expect(send).not.toHaveBeenCalled();
});

it('无法注入或注入报错时暂停', async () => {
  ctx.setExtensionPrompt = () => { throw new Error('无法注入'); };
  expect(await intercept()).toBe(true);
  expect(abort).toHaveBeenCalledWith(true);
});

it('损坏的旧摘要不能替代上轮原文', async () => {
  chat[1].extra = { rabbit_leaf: { id: 'invalid', text: ' ', createdAt: 0, v: 1, swipe: 0, delta: {} } };
  expect(await intercept()).toBe(true);
  expect(chat.some(m => m.is_system)).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it('切换到 0 时复用已经存在的摘要并清理本轮副本', async () => {
  chat[1].extra = { rabbit_leaf: { id: 'ready', text: '旧的有效摘要', createdAt: 0, v: 1, swipe: 0, delta: {} } };
  const copy = prompt();
  expect(await intercept(copy)).toBe(false);
  expect(copy.map(m => m.mes)).toEqual(['处理后刚发的消息']);
  expect(slots.get('rabbit_book_memory_history')).toContain('旧的有效摘要');
  expect(send).not.toHaveBeenCalled();
});
