<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import { getContext, type STContext } from '@/st/context';
import { chatTables, readTables, type Tables } from '@/memory/acuTables';
import { importTables } from '@/memory/acuImport';
import Collapsible from './Collapsible.vue';

const partitions = shallowRef(new Map<string, unknown>());
const tag = ref<string | null>(null);
const message = ref('');
const errors = ref<string[]>([]);
const busy = ref(false);
let fromFile = false;
const input = ref<HTMLInputElement | null>(null);
let target: { key: string; chat: STContext['chat'] } | null = null;
let request = 0;
function key(ctx: STContext) {
  return JSON.stringify([ctx.groupId, ctx.characters?.[Number(ctx.characterId)]?.avatar, ctx.getCurrentChatId()]);
}
function begin() {
  request++;
  fromFile = false;
  target = null;
  partitions.value = new Map();
  tag.value = null;
  message.value = '';
  errors.value = [];
  const ctx = getContext();
  if (!ctx?.getCurrentChatId?.() || !ctx.chat?.length) throw new Error('请先打开要存入的聊天');
  target = { key: key(ctx), chat: ctx.chat };
  return ctx;
}
const preview = computed(() => {
  let tables: Tables = new Map();
  let error = '';
  try { if (tag.value !== null) tables = readTables(partitions.value.get(tag.value)); }
  catch (e) { error = (e as Error).message; }
  return { tables, error, count: [...tables.values()].reduce((n, rows) => n + rows.length, 0) };
});
function scan() {
  try {
    const ctx = begin();
    partitions.value = chatTables(ctx.chat);
    if (partitions.value.size === 1) tag.value = partitions.value.keys().next().value!;
    message.value = partitions.value.size ? '目标聊天：' + ctx.getCurrentChatId() : '当前聊天没有数据库快照，可选择旧脚本导出的表格 JSON。';
  } catch (e) { message.value = (e as Error).message; }
}
async function fileChanged(event: Event) {
  const el = event.target as HTMLInputElement;
  const file = el.files?.[0];
  el.value = '';
  if (!file) return;
  try {
    const ctx = begin();
    const seq = request;
    const content = await file.text();
    if (seq !== request) return;
    let source;
    try { source = JSON.parse(content.replace(/^\uFEFF/, '')); } catch { throw new Error('无法读取表格 JSON'); }
    if (!readTables(source).size) throw new Error('文件中没有六张目标表，请选旧脚本导出的 TavernDB_data 文件。');
    fromFile = true;
    partitions.value = new Map([['', source]]);
    tag.value = '';
    message.value = file.name + ' → ' + ctx.getCurrentChatId();
  } catch (e) { message.value = (e as Error).message; }
}
async function apply() {
  if (busy.value || !preview.value.count) return;
  busy.value = true;
  try {
    const ctx = getContext();
    if (!ctx || target?.key !== key(ctx) || ctx.chat !== target.chat) throw new Error('聊天已切换，请重新选择数据。');
    const plan = await importTables(ctx, preview.value.tables, fromFile ? undefined : tag.value ?? undefined);
    message.value = '新增 ' + plan.added.length + ' 行，跳过已有 ' + plan.skipped + ' 行。';
    errors.value = plan.warnings;
  } catch (e) { message.value = (e as Error).message; }
  finally { busy.value = false; }
}
</script>

<template>
  <Collapsible title="蚀心入魔数据库导入" :open="false">
    <p class="bbs-field-hint">把六张表导入当前聊天。优先保留兔之书已有的记录；已有同名物品跳过，数量不会累加。</p>
    <button type="button" class="bbs-btn bbs-btn-sm" :disabled="busy" @click="scan">读取当前聊天</button>
    <button type="button" class="bbs-btn bbs-btn-sm" :disabled="busy" @click="input?.click()">选择表格 JSON</button>
    <input ref="input" type="file" accept=".json,application/json" hidden @change="fileChanged">
    <label v-if="partitions.size > 1" class="bbs-field">选择旧数据库分区
      <select v-model="tag" class="bbs-input" :disabled="busy">
        <option :value="null" disabled>请选择</option>
        <option v-for="k in partitions.keys()" :key="k" :value="k">{{ k || '无标签' }}</option>
      </select>
    </label>
    <p v-if="message" role="status" class="bbs-field-hint">{{ message }}</p>
    <p v-if="preview.error" class="bbs-field-hint">{{ preview.error }}</p>
    <p v-else-if="tag !== null" class="bbs-field-hint">
      {{ [...preview.tables].map(([name, rows]) => name + ' ' + rows.length + ' 行').join(' · ') || '没有找到指定的表' }}
    </p>
    <button v-if="preview.count" type="button" class="bbs-btn bbs-btn-sm bbs-btn-primary" :disabled="busy" @click="apply">{{ busy ? '保存中…' : '导入当前聊天' }}</button>
    <div v-for="(err, index) in errors" :key="index" class="bbs-field-hint">{{ err }}</div>
  </Collapsible>
</template>
