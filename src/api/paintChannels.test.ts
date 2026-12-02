import { afterEach, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

afterEach(() => vi.unstubAllGlobals());

it('copies paint channels at startup and on edits without overwriting private configuration', async () => {
  vi.resetModules();
  const original = { id: 'common', name: '自己的渠道', model: 'test-a', key: 'fixture-local' };
  const paint = { ...original, name: '绘的渠道', model: 'test-b', key: 'fixture-paint' };
  const store = { channels: [paint], revision: 1 };
  const settings: Record<string, unknown> = {
    rabbit_book: { channels: [original], assignments: { summary: 'common' } },
    baibai_api_channels: store,
  };
  const ctx = { extensionSettings: settings, saveSettingsDebounced: vi.fn() };
  const win = Object.assign(new EventTarget(), { SillyTavern: { getContext: () => ctx } });
  vi.stubGlobal('window', win);
  const { apiSettings, hydrateSettings, importChangedPaintChannels } = await import('./settings');
  hydrateSettings();
  expect(apiSettings.channels).toHaveLength(2);
  const importedId = apiSettings.channels[1].id;
  expect(importedId).not.toBe(original.id);
  expect(apiSettings.assignments.summary).toBe(original.id);

  store.channels[0].key = 'fixture-updated';
  store.channels.push({ ...paint, id: 'added' });
  const notify = () => win.dispatchEvent(new Event('st-baibai-api-channels:changed'));
  notify();
  notify();
  expect(apiSettings.channels).toHaveLength(3);
  expect(apiSettings.channels[0]).toMatchObject(original);
  expect(apiSettings.channels[1]).toMatchObject({ id: importedId, key: 'fixture-updated' });
  apiSettings.channels[1].name = '本地自定';
  importChangedPaintChannels();
  expect(apiSettings.channels[1].name).toBe('本地自定');
  expect(settings.baibai_api_channels).toBe(store);
  expect(store.channels[0].name).toBe('绘的渠道');
  delete settings.baibai_api_channels;
  await nextTick();
  expect(settings.rabbit_book).toMatchObject({ channels: expect.arrayContaining([
    expect.objectContaining({ id: importedId, key: 'fixture-updated' }),
  ]) });
});
