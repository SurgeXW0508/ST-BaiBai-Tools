import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bookUpdatePromptOpen,
  canEditChannels,
  channels,
  initializeSharedChannels,
  resetSharedChannelsForTest,
  resetSharedChannelsStateForTests,
  saveSharedChannel,
  sharingState,
  teardownSharedChannels,
} from '@pen/api/sharedChannels';

type EventHandler = (...args: unknown[]) => void;

class MockEventTarget {
  readonly listeners = new Map<string, Set<EventHandler>>();

  addEventListener(type: string, handler: EventHandler): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(handler);
  }

  removeEventListener(type: string, handler: EventHandler): void {
    this.listeners.get(type)?.delete(handler);
  }

  dispatchEvent(event: { type: string; detail?: unknown }): boolean {
    const handlers = [...(this.listeners.get(event.type) ?? [])];
    for (const handler of handlers) handler(event);
    return true;
  }
}

class MockEventSource {
  readonly listeners = new Map<unknown, Set<EventHandler>>();

  on(event: unknown, handler: EventHandler): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler);
  }

  off(event: unknown, handler: EventHandler): void {
    this.listeners.get(event)?.delete(handler);
  }

  emit(event: unknown): void {
    for (const handler of [...(this.listeners.get(event) ?? [])]) handler();
  }
}

function makeResponse(ok: boolean, body: unknown): Response {
  return {
    ok,
    status: ok ? 200 : 404,
    statusText: ok ? 'OK' : 'Not Found',
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

describe('sharedChannels consumer-mode hydration, migration, and teardown', () => {
  let fakeWindow: MockEventTarget & {
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };

  function installHost(extensionSettings: Record<string, unknown>) {
    const saveSettingsDebounced = vi.fn();
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('SillyTavern', {
      getContext: () => ({
        extensionSettings,
        saveSettingsDebounced,
        getRequestHeaders: () => ({}),
      }),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify([]), { status: 200 })),
    );
    return { saveSettingsDebounced };
  }

  beforeEach(() => {
    resetSharedChannelsStateForTests();
    delete (globalThis as Record<string, unknown>).STBaiBaiBook;
    fakeWindow = Object.assign(new MockEventTarget(), {
      setTimeout,
      clearTimeout,
    });
  });

  afterEach(() => {
    resetSharedChannelsStateForTests();
    vi.unstubAllGlobals();
  });

  it('does not write an empty baibai_api_channels store when no legacy channels exist', async () => {
    const extensionSettings: Record<string, unknown> = {};
    const { saveSettingsDebounced } = installHost(extensionSettings);

    await initializeSharedChannels();

    expect(channels).toEqual([]);
    expect('baibai_api_channels' in extensionSettings).toBe(false);
    expect(saveSettingsDebounced).not.toHaveBeenCalled();

    saveSharedChannel({
      id: 'ch_first',
      name: '首个副渠道',
      url: 'https://api.example.com/v1',
      key: 'sk-test',
      model: 'gpt-4o-mini',
      temperature: 0.8,
      maxTokens: 4096,
      timeoutSec: 60,
      stream: false,
      prefill: true,
      excludeParams: ['temperature', 'custom_include_headers'],
      reasoningEffort: '',
    });

    expect(extensionSettings.baibai_api_channels).toMatchObject({
      schemaVersion: 1,
      revision: 1,
      channels: [
        expect.objectContaining({
          id: 'ch_first',
          excludeParams: ['temperature'],
        }),
      ],
    });
  });

  it('seeds shared store from both baibai_book and baibai_image channels deduplicated by id', async () => {
    const extensionSettings: Record<string, unknown> = {
      baibai_book: {
        channels: [
          { id: 'ch_book', name: '书渠道', url: 'https://book.example.com/v1', key: 'k1', model: 'm1' },
          { id: 'ch_dup', name: '书优先', url: 'https://book2.example.com/v1', key: 'k2', model: 'm2' },
        ],
      },
      baibai_image: {
        channels: [
          { id: 'ch_dup', name: '绘重名', url: 'https://img.example.com/v1', key: 'k3', model: 'm3' },
          { id: 'ch_image', name: '绘渠道', url: 'https://img2.example.com/v1', key: 'k4', model: 'm4' },
        ],
      },
    };
    installHost(extensionSettings);

    await initializeSharedChannels();

    expect(channels.map(item => `${item.id}:${item.name}`)).toEqual([
      'ch_book:书渠道',
      'ch_dup:书优先',
      'ch_image:绘渠道',
    ]);
    expect(extensionSettings.baibai_api_channels).toMatchObject({
      schemaVersion: 1,
      revision: 1,
    });
  });

  it('self-heals an empty revision<=1 placeholder store from baibai_image while respecting revision>=2 user deletion', async () => {
    const extensionSettings: Record<string, unknown> = {
      baibai_api_channels: {
        schemaVersion: 1,
        revision: 1,
        channels: [],
      },
      baibai_image: {
        channels: [
          { id: 'ch_img', name: '柏宝绘存量渠道', url: 'https://img.example.com/v1', key: 'k', model: 'm' },
        ],
      },
    };
    installHost(extensionSettings);

    await initializeSharedChannels();
    expect(channels).toHaveLength(1);
    expect(channels[0]?.id).toBe('ch_img');
    expect((extensionSettings.baibai_api_channels as { revision: number }).revision).toBe(2);

    // 用户主动新增后再删空（revision = 2）不应被旧配置反向复活
    resetSharedChannelsStateForTests();
    const deletedSettings: Record<string, unknown> = {
      baibai_api_channels: {
        schemaVersion: 1,
        revision: 2,
        channels: [],
      },
      baibai_image: {
        channels: [
          { id: 'ch_img', name: '旧残余', url: 'https://img.example.com/v1', key: 'k', model: 'm' },
        ],
      },
    };
    installHost(deletedSettings);

    await initializeSharedChannels();
    expect(channels).toEqual([]);
  });

  it('sanitizes legacy disallowed excludeParams in shared store and unbinds/rebinds listeners cleanly', async () => {
    const extensionSettings: Record<string, unknown> = {
      baibai_api_channels: {
        schemaVersion: 1,
        revision: 3,
        channels: [
          {
            id: 'ch_dirty',
            name: '旧污染渠道',
            url: 'https://api.example.com/v1',
            key: 'k',
            model: 'm',
            excludeParams: ['custom_include_headers', 'reverse_proxy', 'top_p'],
          },
        ],
      },
    };
    installHost(extensionSettings);

    await initializeSharedChannels();
    expect(channels[0]?.excludeParams).toEqual(['top_p']);
    expect(
      (extensionSettings.baibai_api_channels as { channels: Array<{ excludeParams: string[] }> })
        .channels[0]?.excludeParams,
    ).toEqual(['top_p']);
    expect(fakeWindow.listeners.get('st-baibai-api-channels:changed')?.size).toBe(1);
    expect(fakeWindow.listeners.get('st-baibai-book:ready')?.size).toBe(1);

    teardownSharedChannels();
    expect(fakeWindow.listeners.get('st-baibai-api-channels:changed')?.size ?? 0).toBe(0);
    expect(fakeWindow.listeners.get('st-baibai-book:ready')?.size ?? 0).toBe(0);

    // 停用期间外部插件写入新渠道，重新启用时应重新绑定并同步
    extensionSettings.baibai_api_channels = {
      schemaVersion: 1,
      revision: 5,
      channels: [
        {
          id: 'ch_external',
          name: '外部新增渠道',
          url: 'https://ext.example.com/v1',
          key: 'k2',
          model: 'm2',
          excludeParams: [],
        },
      ],
    };
    await initializeSharedChannels();
    expect(fakeWindow.listeners.get('st-baibai-api-channels:changed')?.size).toBe(1);
    expect(fakeWindow.listeners.get('st-baibai-book:ready')?.size).toBe(1);
    expect(channels.map(item => item.id)).toEqual(['ch_external']);
  });

  it('maintains monotonic revision against external store bumps and clears waitTimer on teardown', async () => {
    const extensionSettings: Record<string, unknown> = {
      baibai_api_channels: {
        schemaVersion: 1,
        revision: 2,
        channels: [],
      },
    };
    installHost(extensionSettings);

    await initializeSharedChannels();

    // 模拟另一插件直接把底层存储 revision 升到了 10 但尚未派发事件
    extensionSettings.baibai_api_channels = {
      schemaVersion: 1,
      revision: 10,
      channels: [],
    };

    saveSharedChannel({
      id: 'ch_mono',
      name: '单调递增测试',
      url: 'https://api.example.com/v1',
      key: 'k',
      model: 'm',
      temperature: 1,
      maxTokens: 1024,
      timeoutSec: 30,
      stream: false,
      prefill: true,
      excludeParams: [],
      reasoningEffort: '',
    });

    expect((extensionSettings.baibai_api_channels as { revision: number }).revision).toBe(11);

    // 验证等待 extensionSettings 期间调用 teardownSharedChannels 立即清理定时器
    resetSharedChannelsStateForTests();
    const clearSpy = vi.fn(clearTimeout);
    vi.stubGlobal(
      'window',
      Object.assign(new MockEventTarget(), {
        setTimeout,
        clearTimeout: clearSpy,
      }),
    );
    vi.stubGlobal('SillyTavern', {
      getContext: () => ({}),
    });
    const waitInit = initializeSharedChannels();
    teardownSharedChannels();
    await waitInit;
    expect(clearSpy).toHaveBeenCalled();
  });
});

describe('sharedChannels：柏宝书兼容检测、启动顺序与中途卸载竞态', () => {
  let mockWindow: MockEventTarget & {
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };
  let mockEventSource: MockEventSource;
  let extensionSettings: Record<string, unknown>;
  let manifestByName: Record<string, { version?: string }>;
  let saveSettingsDebounced: ReturnType<typeof vi.fn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetSharedChannelsForTest();
    mockEventSource = new MockEventSource();
    extensionSettings = {};
    manifestByName = {};
    saveSettingsDebounced = vi.fn();

    mockWindow = Object.assign(new MockEventTarget(), {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });

    const storage = new Map<string, string>();
    vi.stubGlobal('window', mockWindow);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal(
      'CustomEvent',
      class {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
    );
    delete (globalThis as Record<string, unknown>).STBaiBaiBook;

    vi.stubGlobal('SillyTavern', {
      getContext: () => ({
        extensionSettings,
        saveSettingsDebounced,
        getRequestHeaders: () => ({}),
        getExtensionManifest: (name: string) => manifestByName[name] ?? null,
        eventSource: mockEventSource,
        eventTypes: {
          EXTENSION_SETTINGS_LOADED: 'EXTENSION_SETTINGS_LOADED',
          APP_READY: 'APP_READY',
        },
      }),
    });

    fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/extensions/discover') {
        return makeResponse(true, [{ name: 'third-party/ST-BaiBai-Book', type: 'local' }]);
      }
      return makeResponse(false, 'Not Found');
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    resetSharedChannelsForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('柏宝书 manifest >= 1.1.3 且尚未挂载 STBaiBaiBook 时，立即识别为 shared 而非旧版', async () => {
    manifestByName['third-party/ST-BaiBai-Book'] = { version: '1.3.5' };
    extensionSettings.baibai_api_channels = {
      schemaVersion: 1,
      revision: 2,
      channels: [{ id: 'ch_1', name: '主力副API', url: 'https://api.example.com', model: 'gpt-5' }],
    };

    await initializeSharedChannels();

    expect(sharingState.ready).toBe(true);
    expect(sharingState.mode).toBe('shared');
    expect(sharingState.bookInstalled).toBe(true);
    expect(sharingState.bookVersion).toBe('1.3.5');
    expect(bookUpdatePromptOpen.value).toBe(false);
    expect(canEditChannels()).toBe(true);
    expect(channels.map(c => c.id)).toEqual(['ch_1']);
  });

  it('ST 尚无 getExtensionManifest 时，回退读取柏宝书 manifest.json 同样识别为 shared', async () => {
    vi.stubGlobal('SillyTavern', {
      getContext: () => ({
        extensionSettings,
        saveSettingsDebounced,
        getRequestHeaders: () => ({}),
        eventSource: mockEventSource,
        eventTypes: {
          EXTENSION_SETTINGS_LOADED: 'EXTENSION_SETTINGS_LOADED',
          APP_READY: 'APP_READY',
        },
      }),
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/extensions/discover') {
        return makeResponse(true, [{ name: 'third-party/ST-BaiBai-Book', type: 'local' }]);
      }
      if (url === '/scripts/extensions/third-party/ST-BaiBai-Book/manifest.json') {
        return makeResponse(true, { version: '1.3.5' });
      }
      return makeResponse(false, 'Not Found');
    });
    extensionSettings.baibai_book = {
      channels: [{ id: 'ch_legacy', name: '旧渠道', url: 'https://api.example.com', model: 'm' }],
    };

    await initializeSharedChannels();

    expect(sharingState.mode).toBe('shared');
    expect(sharingState.bookVersion).toBe('1.3.5');
    expect(bookUpdatePromptOpen.value).toBe(false);
    expect(canEditChannels()).toBe(true);
    // 作为消费者不抢在柏宝书之前覆盖写共享存储
    expect(extensionSettings.baibai_api_channels).toBeUndefined();
    expect(channels.map(c => c.id)).toEqual(['ch_legacy']);
  });

  it('无 manifest 版本且柏宝书延迟 8 秒后才挂载并派发 st-baibai-book:ready，能等待并进入 shared', async () => {
    const initPromise = initializeSharedChannels();

    await vi.advanceTimersByTimeAsync(8000);
    expect(sharingState.ready).toBe(false);

    (globalThis as Record<string, unknown>).STBaiBaiBook = {
      pluginVersion: '1.3.5',
      capabilities: { sharedApiChannels: true },
    };
    mockWindow.dispatchEvent(new CustomEvent('st-baibai-book:ready'));

    await initPromise;

    expect(sharingState.ready).toBe(true);
    expect(sharingState.mode).toBe('shared');
    expect(sharingState.bookVersion).toBe('1.3.5');
    expect(bookUpdatePromptOpen.value).toBe(false);
    expect(canEditChannels()).toBe(true);
  });

  it('超时暂时落入 legacy-readonly 后，柏宝书随后派发 st-baibai-book:ready 时自动恢复为 shared', async () => {
    const initPromise = initializeSharedChannels();
    // 模拟极端慢启动：超过 20 秒兜底才加载到柏宝书
    await vi.advanceTimersByTimeAsync(25000);
    await initPromise;

    expect(sharingState.mode).toBe('legacy-readonly');
    expect(bookUpdatePromptOpen.value).toBe(true);
    expect(canEditChannels()).toBe(false);

    extensionSettings.baibai_api_channels = {
      schemaVersion: 1,
      revision: 1,
      channels: [{ id: 'ch_sync', name: '同步渠道', url: 'https://api.example.com', model: 'm' }],
    };
    (globalThis as Record<string, unknown>).STBaiBaiBook = {
      pluginVersion: '1.3.5',
      capabilities: { sharedApiChannels: true },
    };
    mockWindow.dispatchEvent(new CustomEvent('st-baibai-book:ready'));

    expect(sharingState.mode).toBe('shared');
    expect(sharingState.bookVersion).toBe('1.3.5');
    expect(bookUpdatePromptOpen.value).toBe(false);
    expect(canEditChannels()).toBe(true);
    expect(channels.map(c => c.id)).toEqual(['ch_sync']);
  });

  it('柏宝书被禁用时按 standalone 模式处理，不误报旧版柏宝书', async () => {
    extensionSettings.disabledExtensions = ['third-party/ST-BaiBai-Book'];
    manifestByName['third-party/ST-BaiBai-Book'] = { version: '1.0.0' };

    await initializeSharedChannels();

    expect(sharingState.ready).toBe(true);
    expect(sharingState.bookInstalled).toBe(false);
    expect(sharingState.mode).toBe('standalone');
    expect(bookUpdatePromptOpen.value).toBe(false);
    expect(canEditChannels()).toBe(true);
  });

  it('确实是旧版柏宝书（< 1.1.3）且已启用时，仍进入 legacy-readonly 并提示更新', async () => {
    manifestByName['third-party/ST-BaiBai-Book'] = { version: '1.1.2' };
    extensionSettings.baibai_book = {
      channels: [{ id: 'ch_old', name: '老渠道', url: 'https://api.example.com', model: 'm' }],
    };

    await initializeSharedChannels();

    expect(sharingState.ready).toBe(true);
    expect(sharingState.bookInstalled).toBe(true);
    expect(sharingState.bookVersion).toBe('1.1.2');
    expect(sharingState.mode).toBe('legacy-readonly');
    expect(bookUpdatePromptOpen.value).toBe(true);
    expect(canEditChannels()).toBe(false);
    expect(channels.map(c => c.id)).toEqual(['ch_old']);
  });

  it('无 manifest 且已触发 EXTENSION_SETTINGS_LOADED 但无柏宝书 API 时，在短缓冲后结束等待', async () => {
    const initPromise = initializeSharedChannels();

    await vi.advanceTimersByTimeAsync(1000);
    mockEventSource.emit('EXTENSION_SETTINGS_LOADED');
    await vi.advanceTimersByTimeAsync(2500);
    await initPromise;

    expect(sharingState.ready).toBe(true);
    expect(sharingState.mode).toBe('legacy-readonly');
  });

  it('未安装柏宝书且没有已有渠道时，进入 standalone 且不往 extensionSettings 写入空共享存储', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/extensions/discover') return makeResponse(true, []);
      return makeResponse(false, 'Not Found');
    });

    await initializeSharedChannels();

    expect(sharingState.ready).toBe(true);
    expect(sharingState.bookInstalled).toBe(false);
    expect(sharingState.mode).toBe('standalone');
    expect(canEditChannels()).toBe(true);
    expect(extensionSettings.baibai_api_channels).toBeUndefined();
  });

  it('R4: waitForBookApi 等待期间调用 teardownSharedChannels 会立即卸载全部临时监听与定时器，且可干净重启', async () => {
    const initPromise = initializeSharedChannels();
    // 让 discoverBook / fetchBookManifestVersion 完成，进入 waitForBookApi
    await vi.advanceTimersByTimeAsync(500);

    expect(mockWindow.listeners.get('st-baibai-book:ready')?.size).toBe(2);
    expect(mockEventSource.listeners.get('EXTENSION_SETTINGS_LOADED')?.size).toBe(1);
    expect(mockEventSource.listeners.get('APP_READY')?.size).toBe(1);

    // 初始化进行到一半停用柏宝砚
    teardownSharedChannels();
    await initPromise;

    expect(mockWindow.listeners.get('st-baibai-book:ready')?.size ?? 0).toBe(0);
    expect(mockWindow.listeners.get('st-baibai-api-channels:changed')?.size ?? 0).toBe(0);
    expect(mockEventSource.listeners.get('EXTENSION_SETTINGS_LOADED')?.size ?? 0).toBe(0);
    expect(mockEventSource.listeners.get('APP_READY')?.size ?? 0).toBe(0);
    expect(sharingState.ready).toBe(false);
    expect(bookUpdatePromptOpen.value).toBe(false);

    // 停用期间即便迟到挂载并派发事件也不得污染状态
    (globalThis as Record<string, unknown>).STBaiBaiBook = {
      pluginVersion: '1.3.5',
      capabilities: { sharedApiChannels: true },
    };
    mockWindow.dispatchEvent(new CustomEvent('st-baibai-book:ready'));
    expect(sharingState.ready).toBe(false);

    // 重新启用柏宝砚后应正常完成初始化进入 shared
    await initializeSharedChannels();
    expect(sharingState.ready).toBe(true);
    expect(sharingState.mode).toBe('shared');
    expect(sharingState.bookVersion).toBe('1.3.5');
    expect(canEditChannels()).toBe(true);
  });
});
