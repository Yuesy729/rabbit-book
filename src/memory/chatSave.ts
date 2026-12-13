import { getContext, type STContext } from '@/st/context';
import { toast } from '@/st/toast';

// ST 的 saveChat 同时写消息和元数据。队列只保留“需要保存”，绝不缓存旧消息来回写。
let generation = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let writing = false;
let waitingSince: number | undefined;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function key(ctx: STContext) {
  const id = ctx.getCurrentChatId?.();
  if (!id) return;
  const owner = ctx.characters?.[Number(ctx.characterId)]?.avatar ?? ctx.characterId;
  return JSON.stringify([ctx.groupId || null, ctx.groupId ? null : owner, id]);
}

/** ST 可能原地复用 chat 数组，甚至切走再切回同名聊天。 */
export function chatGuard(ctx = getContext()) {
  const version = generation;
  const id = ctx && key(ctx);
  const chat = ctx?.chat;
  return () => {
    const live = getContext();
    return !!live && version === generation && !!id && live.chat === chat && key(live) === id;
  };
}

function cancelTimer() {
  clearTimeout(timer);
  timer = undefined;
}

export function resetChatSaves() {
  generation++;
  waitingSince = undefined;
  cancelTimer();
}

function generating() {
  return typeof document !== 'undefined' && document.body?.dataset.generating === 'true';
}

export function scheduleLeafFlush(): void {
  queueCurrentChat(true);
}

class SaveBusyError extends Error {}

function queueCurrentChat(canRetry: boolean): void {
  const ctx = getContext();
  if (!ctx?.saveChat || !key(ctx)) return;
  const current = chatGuard(ctx);
  cancelTimer();
  function run() {
    timer = undefined;
    if (!current()) return;
    // 不抢在流式回复中间保存半截正文。生成结束后先让酒馆写。
    if (generating()) {
      waitingSince = undefined;
      timer = setTimeout(run, 1500);
      return;
    }
    if (writing || hostBusy()) {
      waitingSince ??= Date.now();
      if (Date.now() - waitingSince >= 15000) {
        waitingSince = undefined;
        reportSaveError(new Error('等待酒馆保存超时'));
        return;
      }
      timer = setTimeout(run, 200);
      return;
    }
    void flushLeavesNow().catch(error => {
      // 宿主检查锁有短暂延时，期间也可能被其他保存抢先。仅这个明确的忙状态可再等一次。
      if (canRetry && current() && error instanceof SaveBusyError) queueCurrentChat(false);
      else reportSaveError(error);
    });
  }
  timer = setTimeout(run, 1500);
}

export function reportSaveError(error: unknown) {
  console.warn('[兔之书] 未确认保存', error);
  toast('未能确认保存。请先复制最新消息，核对存档后再退出。', 'warning');
}

/** 手动操作可等待；自动任务走同一入口。宿主可能吞掉写入错误，完成不等于磁盘校验。 */
export async function flushLeavesNow(): Promise<void> {
  const current = chatGuard();
  const deadline = Date.now() + 15000;
  while (current() && (writing || hostBusy() || generating())) {
    if (Date.now() >= deadline) throw new Error('酒馆仍在生成或保存，请稍后重试');
    await delay(150);
  }
  const ctx = getContext();
  if (!current() || !ctx?.saveChat) throw new Error('聊天已切换或不可用，取消保存');
  cancelTimer(); // 等待期间发生的改动也包含在这次保存中
  waitingSince = undefined;
  writing = true;
  const warn = setTimeout(() => {
    if (current()) toast('保存较慢，请先不要退出或切换聊天。', 'warning');
  }, 8000);
  try {
    await ctx.saveChat();
    if (!current()) throw new Error('保存期间聊天已切换');
    // ST 1.19.1 等待锁超时只打印警告。此处不擅自解除锁或强制覆盖。
    if (hostBusy()) throw new SaveBusyError('酒馆仍在写入，未能确认本次保存');
  } finally {
    clearTimeout(warn);
    writing = false;
  }
}

let hostBusy = () => false;
export function bindSaveGuard(ctx: STContext, enabled: () => boolean) {
  // 只读取已加载模块的实时状态，不改写宿主的保存函数、锁或网络请求。
  if (typeof document !== 'undefined') {
    const entry = Array.from(document.scripts).find(s => s.type === 'module' && s.src &&
      new URL(s.src).origin === location.origin && new URL(s.src).pathname === '/script.js');
    if (entry) {
      const url = entry.src;
      void import(/* @vite-ignore */ url).then(mod => { hostBusy = () => mod.isChatSaving === true; })
        .catch(() => { /* 旧版宿主仍使用插件自身队列 */ });
    }
  }
  const et = ctx.eventTypes;
  // 正常发送/删除由 ST 自己保存。只有与慢写入重叠的改动才需要补存最新状态。
  for (const event of new Set([et.MESSAGE_DELETED, et.MESSAGE_EDITED, et.MESSAGE_SENT, et.MESSAGE_RECEIVED, et.MESSAGE_SWIPED])) {
    if (event) ctx.eventSource.on(event, () => {
      if (timer !== undefined || ((writing || hostBusy()) && enabled())) scheduleLeafFlush();
    });
  }
}
