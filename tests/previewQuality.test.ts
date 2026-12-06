/** "Auto" preview quality: the project's export quality unless the preview setting says otherwise. */

import { afterEach, describe, expect, it } from 'vitest';
import { autoPreviewHeight } from '../shared/preview.js';
import { autoPreviewHeight as serverAuto } from '../server/services/videos.js';
import { getSettings, saveSettings } from '../server/services/settings.js';

describe('auto preview height', () => {
  it('matches the export quality by default', () => {
    expect(autoPreviewHeight([2160, 1440, 1080, 720, 480, 360], { quality: '1080', preference: 'match' })).toBe(1080);
    expect(autoPreviewHeight([2160, 1080, 480], { quality: '720', preference: undefined })).toBe(480);
    expect(autoPreviewHeight([360, 1080, 720], { quality: 'best', preference: 'match' })).toBe(1080);
  });

  it('lets the preview setting override it', () => {
    expect(autoPreviewHeight([2160, 1080, 480], { quality: '2160', preference: '480' })).toBe(480);
    expect(autoPreviewHeight([2160, 1080, 480], { quality: '480', preference: 'best' })).toBe(2160);
  });

  it('never upscales and never returns nothing when there is something', () => {
    expect(autoPreviewHeight([1080, 720], { quality: '360', preference: 'match' })).toBe(720);
    expect(autoPreviewHeight([], { quality: '1080', preference: 'match' })).toBeNull();
  });

  describe('server fallback without a project', () => {
    const original = { defaultQuality: getSettings().defaultQuality, defaultPreviewQuality: getSettings().defaultPreviewQuality };
    afterEach(() => {
      saveSettings(original);
    });

    it('uses the export default when the preview setting matches it', () => {
      saveSettings({ defaultQuality: '720', defaultPreviewQuality: 'match' });
      expect(serverAuto([2160, 1080, 720, 360])).toBe(720);
      saveSettings({ defaultQuality: '2160', defaultPreviewQuality: '480' });
      expect(serverAuto([2160, 1080, 480])).toBe(480);
    });
  });
});
