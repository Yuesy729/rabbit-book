import type { STMessage } from '@/st/context';

type PromptMessage = STMessage & { index?: number };

/**
 * ST 1.19 先过滤隐藏楼，再展开正则、附件并浅拷贝消息，最后才运行生成拦截器。
 * 此时改原聊天不会更新本轮请求。摘要会替换 extra，所以必须在请求前建立对应关系。
 * 不按正文匹配，不重建消息，不覆盖其他扩展插入的提示。
 */
export function capturePrompt(chat: STMessage[], prompt: PromptMessage[], type?: string) {
  if (!Array.isArray(prompt) || prompt === chat) throw new Error('无法安全识别本轮消息副本。');
  const visible = chat.filter(m => !m.is_system);
  const withTools = chat.filter(m => !m.is_system || Array.isArray(m.extra?.tool_invocations));
  const byExtra = new Map(visible.filter(m => m.extra).map(m => [m.extra, m]));
  const originals = new Map<PromptMessage, STMessage>();
  const hasTools = prompt.some(m => m.is_system && Array.isArray(m.extra?.tool_invocations));
  const source = hasTools ? withTools : visible;
  const sameLayout = source.length - (type === 'swipe' ? 1 : 0) === prompt.length;
  for (const [i, copy] of prompt.entries()) {
    if (copy.is_system) continue;
    // index 是过滤后的序号，不是聊天楼号。旧版没有 index 时只接受未改变顺序的列表。
    const index = copy.index ?? (sameLayout ? i : -1);
    const original = (copy.extra && byExtra.get(copy.extra)) ?? source[index];
    if (original && original.name === copy.name && original.is_user === copy.is_user &&
        original.send_date === copy.send_date && original.swipe_id === copy.swipe_id) {
      originals.set(copy, original);
    } else if (copy.index !== undefined || sameLayout) {
      throw new Error('本轮消息与聊天记录不一致，请重新生成。');
    }
  }
  return () => {
    for (let i = prompt.length - 1; i >= 0; i--) {
      const m = originals.get(prompt[i]);
      if (m?.is_system && m.extra?.rabbit_hidden) prompt.splice(i, 1);
    }
  };
}
