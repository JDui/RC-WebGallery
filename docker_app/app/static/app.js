// 本地 thumb 沿用兼容字段。Immich 的显示档位由 immich-images.js 根据真实绘制尺寸选择。
const THUMB_LEVELS = ["small_thumb_url", "cover_url"];
const THUMB_PROMOTED_LEVELS = ["small_thumb_url", "cover_url"];
function pickThumbUrl(sources, levels = THUMB_LEVELS, originalLast = false) {
  const list = sources.filter(Boolean);
  for (const level of levels) {
    for (const source of list) {
      const value = source[level];
      if (value) return String(value);
    }
  }
  if (originalLast) {
    for (const source of list) {
      if (source.url) return String(source.url);
    }
  }
  return "";
}

// 界面配色的前端镜像：算法与 app/theme.py 保持一致，只负责设置页的实时预览，
// 真正生效的色板仍由服务端 /theme/*.css 派生。预览有偏差也不会影响最终样式。
const UI_THEME_DEFAULTS = { hue: 215, saturation: 0.65, value: 1 };
const UI_THEME_BOUNDS = { hue: [0, 359.9], saturation: [0, 1.5], value: [0.55, 1.45] };
// 基准色板取自 liquid-glass.css 的 :root（它在 app.css 之后加载，同名变量以它为准）。
const UI_THEME_BASE_COLORS = {
  text: "#292929",
  muted: "#696969",
  accent: "#365fa1",
  accent2: "#4c6da2",
  accentWarm: "#986b36",
  danger: "#b43f51",
  line: "#282828",
  surface: "#ffffff",
  page: "#f4f4f2",
};
const UI_THEME_ENGINE = {
  HUE_MIN: 170,
  HUE_MAX: 292,
  ANCHOR_HUE: 219,
  HUE_RATIO: 0.4,
  MIN_CHANNEL_DELTA: 2,
  MIN_SATURATION: 0.006,
  LUMA_ITERATIONS: 22,
  clamp(value, low, high) {
    return Math.max(low, Math.min(high, value));
  },
  hexToRgb(hex) {
    let digits = String(hex || "").trim().replace("#", "");
    if (digits.length === 3) {
      digits = digits.split("").map((char) => char + char).join("");
    }
    if (!/^[0-9a-fA-F]{6}$/.test(digits)) {
      return null;
    }
    return [
      parseInt(digits.slice(0, 2), 16),
      parseInt(digits.slice(2, 4), 16),
      parseInt(digits.slice(4, 6), 16),
    ];
  },
  rgbToHex(rgb) {
    return (
      "#" +
      rgb
        .map((channel) =>
          Math.round(this.clamp(channel, 0, 255))
            .toString(16)
            .padStart(2, "0"),
        )
        .join("")
    );
  },
  rgba(hex, alpha) {
    const rgb = this.hexToRgb(hex) || [0, 0, 0];
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
  },
  channelToLinear(channel) {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  },
  relativeLuma(rgb) {
    return (
      0.2126 * this.channelToLinear(rgb[0]) +
      0.7152 * this.channelToLinear(rgb[1]) +
      0.0722 * this.channelToLinear(rgb[2])
    );
  },
  rgbToHsv(rgb) {
    const red = rgb[0] / 255;
    const green = rgb[1] / 255;
    const blue = rgb[2] / 255;
    const max = Math.max(red, green, blue);
    const min = Math.min(red, green, blue);
    const delta = max - min;
    let hue = 0;
    if (delta !== 0) {
      if (max === red) {
        hue = ((green - blue) / delta) % 6;
      } else if (max === green) {
        hue = (blue - red) / delta + 2;
      } else {
        hue = (red - green) / delta + 4;
      }
      hue /= 6;
      if (hue < 0) {
        hue += 1;
      }
    }
    return [hue * 360, max === 0 ? 0 : delta / max, max];
  },
  hsvToRgb(hue, saturation, value) {
    const h = (((hue % 360) + 360) % 360) / 360;
    const floor = Math.floor(h * 6);
    const sector = floor % 6;
    const f = h * 6 - floor;
    const p = value * (1 - saturation);
    const q = value * (1 - f * saturation);
    const t = value * (1 - (1 - f) * saturation);
    const table = [
      [value, t, p],
      [q, value, p],
      [p, value, t],
      [p, q, value],
      [t, p, value],
      [value, p, q],
    ];
    return table[sector].map((channel) => Math.round(this.clamp(channel, 0, 1) * 255));
  },
  valueForLuma(hue, saturation, target) {
    if (this.relativeLuma(this.hsvToRgb(hue, saturation, 1)) <= target) {
      return 1;
    }
    if (this.relativeLuma(this.hsvToRgb(hue, saturation, 0)) >= target) {
      return 0;
    }
    let low = 0;
    let high = 1;
    for (let index = 0; index < this.LUMA_ITERATIONS; index += 1) {
      const middle = (low + high) / 2;
      if (this.relativeLuma(this.hsvToRgb(hue, saturation, middle)) < target) {
        low = middle;
      } else {
        high = middle;
      }
    }
    return (low + high) / 2;
  },
  transformRgb(rgb, theme) {
    if (Math.max(...rgb) - Math.min(...rgb) < this.MIN_CHANNEL_DELTA) {
      return rgb;
    }
    const [hue, saturation] = this.rgbToHsv(rgb);
    if (saturation < this.MIN_SATURATION || hue < this.HUE_MIN || hue > this.HUE_MAX) {
      return rgb;
    }
    const targetHue = (theme.hue + (hue - this.ANCHOR_HUE) * this.HUE_RATIO) % 360;
    const targetSaturation = this.clamp(saturation * theme.saturation, 0, 1);
    const targetValue = this.clamp(
      this.valueForLuma(targetHue, targetSaturation, this.relativeLuma(rgb)) * theme.value,
      0,
      1,
    );
    return this.hsvToRgb(targetHue, targetSaturation, targetValue);
  },
  transformHex(hex, theme) {
    const rgb = this.hexToRgb(hex);
    if (!rgb) {
      return hex;
    }
    return this.rgbToHex(this.transformRgb(rgb, theme));
  },
  contrast(foreground, background) {
    const first = this.relativeLuma(this.hexToRgb(foreground) || [255, 255, 255]);
    const second = this.relativeLuma(this.hexToRgb(background) || [0, 0, 0]);
    const lighter = Math.max(first, second);
    const darker = Math.min(first, second);
    return (lighter + 0.05) / (darker + 0.05);
  },
  normalize(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const theme = {};
    for (const key of ["hue", "saturation", "value"]) {
      const bound = UI_THEME_BOUNDS[key];
      const rawValue = source[key];
      if (rawValue === undefined || rawValue === null || rawValue === "") {
        theme[key] = UI_THEME_DEFAULTS[key];
        continue;
      }
      const value = Number(rawValue);
      theme[key] = Number.isFinite(value)
        ? Math.round(this.clamp(value, bound[0], bound[1]) * 1000) / 1000
        : UI_THEME_DEFAULTS[key];
    }
    return theme;
  },
  revision(theme) {
    return `h${theme.hue}s${theme.saturation}v${theme.value}`;
  },
};

function galleryApp(initialSettings = {}) {
  const listSweep = typeof window !== "undefined" ? window.RCSweep : null;
  // Before these three fields were shared, they lived only in this browser.
  // Use those values for the first save, never over an explicit server choice.
  const interfaceSettings = (values = {}) => {
    const mode = values.gallery_performance_mode ?? localStorage.getItem("gallery_performance_mode");
    return {
      ...values,
      gallery_performance_mode: ["auto", "full", "low"].includes(mode) ? mode : "auto",
      livephoto_hover_preview: values.livephoto_hover_preview ?? (localStorage.getItem("livephoto_hover_preview") !== "0"),
      video_hover_preview: values.video_hover_preview ?? (localStorage.getItem("video_hover_preview") !== "0"),
    };
  };
  const defaultRandom = initialSettings.gallery_default_random === true;
  const defaultSortMode = defaultRandom ? "random" : "imported";
  const savedSearchMode = localStorage.getItem("gallery_search_mode");
  const playbackModes = ["loop", "once", "pause"];
  const savedPlaybackMode = localStorage.getItem("livephoto_playback_mode");
  const playbackMode = savedPlaybackMode === "pingpong" ? "loop"
    : playbackModes.includes(savedPlaybackMode) ? savedPlaybackMode : "once";
  if (savedPlaybackMode && savedPlaybackMode !== playbackMode) {
    localStorage.setItem("livephoto_playback_mode", playbackMode);
  }
  // Keep native Window objects outside Alpine's reactive proxies.
  // A replacement (filter, delete, rollback) gets its own index. Appends extend
  // it in place. Keep positions, not raw cards, so writes still go through Alpine.
  const galleryIndexes = new WeakMap();
  function indexGalleryFolder(index, item, offset) {
    if (item?.__deleted_placeholder || !item?.folder_name) return;
    const name = String(item.folder_name);
    const existing = index.folders.get(name);
    if (existing) {
      (existing.more ??= []).push(offset);
    } else {
      index.folders.set(name, { position: index.names.length, offset });
      index.names.push(name);
    }
  }
  function galleryIndex(app, items) {
    let index = galleryIndexes.get(items);
    if (!index || index.length !== items.length) {
      index = { length: items.length, keys: new Set(), names: [], folders: new Map() };
      for (let offset = 0; offset < items.length; offset++) {
        const item = items[offset];
        const key = app.galleryItemKey(item);
        if (key) index.keys.add(key);
        indexGalleryFolder(index, item, offset);
      }
      galleryIndexes.set(items, index);
    }
    return index;
  }
  const monthLists = new WeakMap();
  const coverPreviews = new WeakMap();
  const coverHoverDelayMs = 375;
  let restoreExpandedPreview;
  const recentBatchSize = 12;
  const dayFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
  const minuteFormat = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
  const subscriptionNameCollator = new Intl.Collator("zh-Hans-CN");
  const pendingSubscriptionUids = new Set();
  let detailResizeObserver = null;
  let galleryFetchController = null;
  let detailFetchController = null;
  let videoFeedFetchController = null;
  const viewerSequenceCursors = new WeakMap();
  const viewerDecodes = new WeakMap();
  // Only keep recently displayed originals for the lifetime of this viewer.
  const recentViewerOriginals = new Map();
  const viewerHistoryByteLimit = 24 * 1024 * 1024;
  const viewerHistoryPixelLimit = globalThis.navigator?.deviceMemory <= 4 || globalThis.window?.innerWidth <= 760
    ? 8000000 : 28000000;
  let activeViewerOriginal = null;
  const activeFolderMutations = new Set();
  const linkedWrites = new Set();
  const deletionWaiters = new Map();
  const cardUndoMs = 10000;
  const pairUndoMs = 5000;
  const deliveryPrefix = "rc-gallery:delivery:" + (initialSettings.deletion_scope || "local") + ":";
  let deletionTimer = null;
  let deletionPollAt = 0;
  let readingDeletions = false;
  let indexedDeletions = null;
  const pendingFolders = new Set(), pendingPairs = new Set();
  let linkedWriteGeneration = 0;
  let collapseAfterUnlock = false;
  let webkitFullscreenVideo = null;
  let fullscreenOverlayExitPromise = null;
  let sourcePreviewRequestToken = 0;
  let mediaLongPressTimer = null;
  let mediaLongPressStart = null;
  let mediaLongPressOpened = false;
  let mediaMenuAnchor = null;
  let mediaMenuOpenRequest = 0;
  let settingsGroupAnimation = null;
  let settingsGroupToken = 0;
  let galleryWindowShiftToken = 0;
  let pendingGridResize = null;
  let gridAtEnd = false;
  let galleryRowGap = 0;
  const panelRequestTokens = {};
  const panelFetchControllers = new Map();
  const keyedIdleTasks = new Map();
  let recentUpdatesFetchController = null;
  const archivePending = new Set();
  const archiveSubmitting = new Set();
  let archiveTimer = 0;
  let archivePolling = false;
  let recentUpdatesRequestKind = null;
  let metaFetchController = null;
  let metaRequestToken = 0;
  let settingsReadToken = 0;
  let settingsAuxController = null;
  let taskInspectorToken = 0;
  const layerMotionOrigins = new Map();
  const layerMotionGenerations = {};
  const cardLayoutAnimations = new Map();
  const cardLayoutGenerations = {};
  const lifecycleCleanups = [];
  const activeApiRequests = new Set();
  let appDestroyed = false;
  let statusRefreshPromise = null;
  let statusObserved = false;
  let completedTaskSignature = null;
  let completedSiteTaskSignature = null;
  let submittedTaskStatusPending = false;
  let qrStatusPromise = null;
  let qrStatusRevision = 0;
  let xhsPollGeneration = 0;
  let duplicateRequestToken = 0;
  let duplicateFetchController = null;
  const duplicateMemberTokens = new Map();
  let duplicateMemberRequestId = 0;
  let performanceSampleFrame = null;
  let viewportSize = null;
  return {
    layerMotionPending: {},
    panelLoading: {},
    panelErrors: {},
    panelLoaded: {},
    currentView: "gallery",
    navigationView: "gallery",
    touchBackGesture: null,
    touchBackProgress: 0,
    trackpadBackProgress: 0,
    trackpadBackLayer: "",
    trackpadBackHintTimer: null,
    touchBackClickUntil: 0,
    mediaContextMenu: { open: false, positioned: false, confirming: "", folderName: "", pairIndex: null, x: 12, y: 12 },
    category: "all",
    navItems: [
      { key: "all", label: "全部项目", short: "全", copy: "所有图片与动态内容" },
      { key: "search", label: "搜索", short: "搜", copy: "按标题、正文、订阅源搜索" },
      { key: "favorites", label: "收藏", short: "藏", copy: "只看已收藏动态" },
      { key: "livephoto", label: "Live Photo", short: "动", copy: "只看可播放动态" },
      { key: "video", label: "视频", short: "视", copy: "独立视频，按当前排序连续观看" },
    ],
    meta: { counts: {}, years: {} },
    sidebarCounts: {},
    sidebarCountUpdatedAt: {},
    subscriptions: [],
    latestSubscriptionPullAt: "",
    subscriptionPanel: ["overview", "up", "site", "xhs"].includes(localStorage.getItem("subscription_panel"))
      ? localStorage.getItem("subscription_panel")
      : "overview",
    subscriptionSearch: "",
    subscriptionOverviewSort: localStorage.getItem("subscription_overview_sort") || "name",
    subscriptionOverviewGroup: localStorage.getItem("subscription_overview_group") || "kind",
    selectedSubscriptionUids: [],
    searchDraft: localStorage.getItem("gallery_search_query") || "",
    searchQuery: localStorage.getItem("gallery_search_query") || "",
    searchMode: ["smart", "text"].includes(savedSearchMode) ? savedSearchMode : "hybrid",
    searchOrderedSort: "relevance",
    searchRandom: false,
    searchRandomSeed: "",
    searchError: "",
    searchResultCount: null,
    searchResultSignature: "",
    settingsGroup: "sync",
    settingsSections: [{key:'sync',name:'同步',label:'同步与来源'},{key:'network',name:'网络',label:'网络与内网访问'},{key:'filter',name:'过滤',label:'过滤与重复'},{key:'media',name:'界面',label:'界面与媒体'},{key:'account',name:'账号',label:'账号'},{key:'maintenance',name:'维护',label:'维护与清理'}],
    settingsBaseline: "",
    hasLocalInterfacePreferences: false,
    settingsSaving: false,
    settingsError: "",
    livephotoSubmitting: false,
    xhsAuthorSubmitting: false,
    trashSearch: "",
    modalFocusStack: [],
    sourceKind: ["all", "up", "site", "xhs"].includes(localStorage.getItem("gallery_source_kind"))
      ? localStorage.getItem("gallery_source_kind")
      : "all",
    sourceKindOptions: [
      { key: "all", label: "全部来源" },
      { key: "up", label: "UP订阅" },
      { key: "site", label: "站点订阅" },
      { key: "xhs", label: "小红书" },
    ],
    searchTags: ["九图", "Live Photo", "收藏", "站点订阅", "COS", "写真", "视频", "转发"],
    gallery: { items: [], total: 0, page: 1, page_size: 36, total_pages: 1 },
    recentUpdates: { groups: [], total_groups: 0, total_items: 0 },
    recentArchiveFilter: "all",
    recentUpdatesLoading: false,
    recentUpdatesPendingRefresh: false,
    recentUpdatesRequestId: 0,
    recentUpdateExpanded: {},
    recentUpdateColumns: {},
    recentUpdateMeasureRaf: null,
    galleryRenderStart: 0,
    galleryRenderEnd: 0,
    galleryEstimatedPageHeight: 980,
    galleryTopPixels: null,
    galleryWindowShiftRaf: null,
    galleryMountRaf: null,
    galleryWindowShiftLock: false,
    galleryWindowPageCount: 3,
    galleryBlockSize: 0,
    galleryGridColumns: 0,
    galleryGridWidth: 0,
    galleryRowPitch: 0,
    galleryLoading: false,
    galleryFetching: false,
    galleryRandomSeed: /^[A-Za-z0-9_-]{1,128}$/.test(localStorage.getItem("gallery_random_seed") || "")
      ? localStorage.getItem("gallery_random_seed") : "",
    galleryRandomExpired: false,
    randomPullGesture: null,
    randomPullProgress: 0,
    randomRefreshing: false,
    galleryMinHeight: 0,
    galleryViewMode: "folder",
    displayedGalleryViewMode: "folder",
    sortOrder: defaultSortMode,
    timeSortMode: defaultSortMode,
    orderedSortMode: "imported",
    galleryRenderKey: 0,
    galleryPayloadFingerprint: "",
    galleryRequestId: 0,
    galleryRenderToken: 0,
    galleryBatchTimer: null,
    galleryBatchQueue: [],
    gallerySkeletonCount: 0,
    galleryLoadObserver: null,
    galleryLoadTimer: null,
    galleryScrollSettling: false,
    galleryScrollSettleTimer: null,
    galleryColumnCache: null,
    galleryColumnCacheWidth: 0,
    galleryStageWidth: 0,
    detailColumnCache: null,
    detailColumnCacheWidth: 0,
    deferredGalleryRefreshTimer: null,
    interactionActive: false,
    interactionTimer: null,
    idleTaskHandles: {},
    nextIdleTaskId: 1,
    galleryColumnCount: (() => {
      const stored = Number(localStorage.getItem("gallery_column_count"));
      if (Number.isFinite(stored) && stored >= 1) {
        return stored;
      }
      const legacy = Number(localStorage.getItem("gallery_thumb_size") || 280);
      if (legacy >= 360) return 3;
      if (legacy >= 300) return 4;
      if (legacy >= 240) return 5;
      return 6;
    })(),
    detailColumnCount: (() => {
      const stored = Number(localStorage.getItem("detail_column_count"));
      if (Number.isFinite(stored) && stored >= 1) {
        return stored;
      }
      const legacy = Number(localStorage.getItem("detail_thumb_size") || 180);
      if (legacy >= 300) return 2;
      if (legacy >= 240) return 3;
      if (legacy >= 190) return 4;
      return 5;
    })(),
    detailRenderStart: 0,
    detailRenderEnd: 0,
    detailEstimatedRowHeight: 270,
    detailGridGap: 14,
    detailWindowRowCount: 10,
    detailWindowShiftRaf: null,
    detailWindowShiftLock: false,
    detailHeaderCompact: false,
    detailLoading: false,
    detailError: "",
    detailRequestId: 0,
    detailClosing: false,
    detailCloseTimer: null,
    detailTextExpanded: false,
    detailTextOverflowing: false,
    viewerPreviewRetired: false,
    viewerPreviewRetireTimer: null,
    viewerClosing: false,
    viewerCloseTimer: null,
    headerCompact: false,
    headerScrollRaf: null,
    layoutResizeObserver: null,
    layoutMetricRaf: null,
    layoutTopbarReserve: 0,
    lastScrollTop: 0,
    scrollDirection: "down",
    reviewItems: [],
    reviewRemovingIds: {},
    reviewActionId: null,
    duplicateGroups: [],
    duplicateLoading: false,
    duplicateScanning: false,
    duplicateScanQueued: false,
    duplicateError: "",
    duplicateOffset: 0,
    duplicatePageSize: 50,
    duplicateTotal: 0,
    duplicateHasMore: false,
    duplicateGeneration: null,
    duplicatePollTimer: null,
    duplicateGroupLoading: {},
    duplicateGroupErrors: {},
    duplicateImageThreshold: 2,
    duplicateHasCache: false,
    duplicateCacheStale: false,
    duplicateCacheUpdatedAt: null,
    duplicatePendingActions: {},
    duplicateIgnoreConfirmSignature: null,
    duplicateCleanupConfirmSignature: null,
    duplicateTrashTarget: null,
    duplicateKeepSelections: {},
    duplicateKeepLabels: {},
    logs: [],
    taskRuns: [],
    taskRetryPending: {},
    queuedTasks: [],
    trashItems: [],
    trashGroupExpanded: {},
    siteStats: {},
    siteStatus: {},
    siteSources: [],
    xhsSources: [],
    xhsDrafts: {},
    xhsBusy: false,
    xhsResetSteps: {},
    xhsNewSource: { name: "我的小红书点赞", owner_key: "", anchor_count: 3, initial_fetch_limit: 100, refresh_interval_minutes: 720, refresh_enabled: false },
    xhsCreateExpanded: false,
    xhsRevokeConfirm: false,
    xhsNotes: {},
    xhsWorker: { state: 'NOT_CONFIGURED', owner_key: null },
    xhsAutomaticAvailable: false,
    xhsLoginSession: null,
    xhsLoginTimer: null,
    xhsLoginStarting: false,
    xhsLoginRevision: 0,
    xhsBrowserVisible: false,
    xhsQr: null,
    xhsQrTimer: null,
    xhsQrBusy: false,
    xhsQrErrors: 0,
    xhsQrFinishing: false,
    xhsQrAutoFinishTried: false,
    xhsQrFinishRetryAt: 0,
    xhsChecks: {},
    siteLogs: [],
    siteRules: { mode: "blacklist", keywords: [], allow_keywords: [], block_keywords: [], use_regex: false },
    siteRuleText: {
      allow_keywords: "",
      block_keywords: "",
      title_allow: "",
      title_block: "",
      tag_allow: "",
      tag_block: "",
    },
    sitePreviewItems: [],
    siteTestLoading: false,
    siteSuggestLoading: false,
    siteSuggestion: null,
    siteSourceForm: {},
    newSiteSourceExpanded: false,
    siteSourceFormExpanded: false,
    siteSourceExpanded: {},
    siteSourceDrafts: {},
    sitePreviewItemsById: {},
    siteTestLoadingById: {},
    siteSourceSaving: false,
    siteSourceSavingById: {},
    siteIconRefreshingById: {},
    iconRefreshVersions: {},
    siteRulesExpanded: false,
    siteLogsExpanded: false,
    siteLogsClearConfirm: false,
    siteDeleteConfirmId: null,
    subscriptionSubmitting: {},
    siteValidateConfirmId: null,
    siteValidateConfirmStep: 0,
    siteValidatePageDraftById: {},
    siteClearDeleteConfirmId: null,
    siteClearDeleteConfirmStep: 0,
    settings: interfaceSettings({ gallery_default_random: defaultRandom, ...initialSettings }),
    savedGalleryDefaultRandom: defaultRandom,
    get performanceMode() { return this.settings.gallery_performance_mode || "auto"; },
    resolvedPerformanceMode: "full",
    performanceSamples: [],
    performanceSampleTimer: null,
    galleryIndexStatus: {},
    dataUpgrade: {},
    dataUpgradeSubmitting: false,
    dataCheckReport: null,
    dataCheckReportPage: 1,
    storageStats: {},
    storageStatsLoading: false,
    storageStatsQueued: false,
    storageCleanupRunning: false,
    clearDataSubmitting: false,
    newSubscriptionUid: "",
    keywordText: "",
    pullStatus: {},
    qr: {},
    detail: { open: false, pairs: [], folder: null, videos: [] },
    videoNote: { open: false, loading: false, folder: null, video: null, error: '' },
    detailCache: {},
    detailCacheOrder: [],
    detailCacheLimit: 3,
    viewer: { open: false, pair: null, folder: null, showVideo: false },
    viewerSource: "detail",
    viewerSequence: [],
    viewerIndex: 0,
    viewerToken: 0,
    viewerImageReady: false,
    viewerPreviewCancel: null,
    immichQuality: typeof window !== "undefined" ? window.immichImages?.mode || "auto" : "auto",
    viewerImageLoading: false,
    viewerImageProgress: null,
    viewerImageSource: "",
    viewerImageCancel: null,
    viewerImageObjectUrl: "",
    viewerSwipeCancelAnimations: null,
    viewerSwipePauseAnimations: null,
    viewerSwipeHeld: false,
    viewerSwipeFinish: null,
    viewerSwipeResolve: null,
    viewerSwipePreview: null,
    viewerSwipeTimer: null,
    viewerHandoff: null,
    viewerPreparedPreview: "",
    viewerVideoFrameReady: false,
    viewerEntryRequestId: 0,
    viewerPendingEntry: null,
    viewerEntryCancel: null,
    viewerVerticalDragging: false,
    viewerEdgeCancel: null,
    viewerEdgeWheelTimer: null,
    viewerImageRevealTimer: null,
    viewerImageRevealAfter: 0,
    viewerSwapPending: false,
    viewerPendingDirection: "",
    viewerZoom: 1,
    viewerToolbarOpen: false,
    viewerToolbarHideTimer: null,
    viewerPositionHintVisible: false,
    viewerPositionHintTimer: null,
    viewerOffsetX: 0,
    viewerOffsetY: 0,
    viewerTransitionEnabled: true,
    viewerSwitchDirection: "",
    viewerSwitchTimer: null,
    viewerPlaybackTimer: null,
    viewerDeferredTimer: null,
    viewerClickTimer: null,
    viewerTouchTap: null,
    viewerGesture: {
      pointers: {},
      startX: 0,
      startY: 0,
      startOffsetX: 0,
      startOffsetY: 0,
      startZoom: 1,
      startDistance: 0,
      active: false,
      isPinch: false,
    },
    trackpadGesture: null,
    viewerWheelTimer: null,
    viewerNavigationLockedUntil: 0,
    timeFilterOpen: false,
    timeFilterDraft: { startIndex: 0, endIndex: 0 },
    timeFilterApplied: { startMonth: null, endMonth: null },
    timeFilterDrag: { active: false, handle: null },
    timeFilterApplyTimer: null,
    playbackModes,
    playbackMode,
    loadingMore: false,
    loadingPrevious: false,
    get hoverPreviewEnabled() { return this.settings.livephoto_hover_preview !== false; },
    get videoHoverPreviewEnabled() { return this.settings.video_hover_preview !== false; },
    hoverPreviewTimer: null,
    hoverPreviewCard: null,
    hoverPreviewLoadCard: null,
    coverHoverPointer: false,
    sidebarCollapsed: localStorage.getItem("gallery_sidebar_collapsed") === "1",
    subscriptionSectionCollapsed: true,
    narrowViewport: false,
    videoFeed: { active: false, items: [], index: -1, page: 1, totalPages: 1, params: '', busy: false },
    videoFeedToken: 0,
    videoFeedGesture: null,
    videoFeedTouchContact: null,
    videoFeedQueuedDirection: 0,
    videoFeedMessage: '',
    videoFeedHintVisible: false,
    videoFeedHintTimer: null,
    videoFeedDirection: 1,
    videoFeedPending: null,
    videoFeedRetiring: null,
    videoFeedRetiringTouchHeld: false,
    videoFeedSwitching: false,
    videoFeedAnimating: false,
    videoFeedMotionToken: null,
    videoFeedMotionKind: 'none',
    videoFeedMotionMs: 0,
    videoFeedDragY: 0,
    videoFeedMotionFromY: 0,
    videoFeedReadyTimer: null,
    videoFeedRetireTimer: null,
    videoFeedPositionTotal: null,
    videoNoteFullscreen: false,
    videoNoteClosing: false,
    videoNoteCloseTimer: null,
    subscriptionPullPending: false,
    allSubscriptionsPullPending: false,
    compactViewport: false,
    sidebarDrawerOpen: false,
    favoritePending: {},
    pendingTrashFolder: null,
    pendingRestoreTrashId: null,
    clearDataConfirmStep: 0,
    validateConfirmStep: 0,
    validateActionsRevealed: false,
    validateContentSubmitting: false,
    rebuildIndexConfirmStep: 0,
    rebuildIndexSubmitting: false,
    thumbnailRebuildConfirmLevel: null,
    thumbnailRebuildSubmitting: false,
    immichCache: { configured: initialSettings.immich_configured === true, enabled: initialSettings.immich_enabled === true, linked: initialSettings.immich_linked === true, trash_revision: "" },
    immichLinkConfirmed: false,
    immichProfile: { api: "", library: "", root: "/zzs", separate: false },
    immichProfileSaved: null,
    immichLibraries: [],
    immichMatches: [],
    immichAdvanced: false,
    immichManual: false,
    immichProfileBusy: "",
    immichProfileError: "",
    immichProfileChanged: false,
    immichProfileOpen: false,
    immichProfileReset: false,
    immichTrash: [],
    immichRestoring: "",
    immichTrashSearch: "",
    immichConfirmed: false,
    immichCleanupPlan: null,
    immichSubmitting: false,
    resetSubscriptionIconsConfirmStep: 0,
    resetSubscriptionIconsRunning: false,
    resetSiteIconsConfirmStep: 0,
    resetSiteIconsRunning: false,
    resetXhsIconsConfirmStep: 0,
    resetXhsIconsRunning: false,
    themePresets: [
      { name: "雾蓝", hue: 215, saturation: 0.65, value: 1 },
      { name: "松绿", hue: 155, saturation: 0.55, value: 1 },
      { name: "陶土", hue: 20, saturation: 0.6, value: 1 },
      { name: "烟紫", hue: 270, saturation: 0.4, value: 1 },
      { name: "石墨", hue: 215, saturation: 0, value: 1 },
    ],
    themeDraft: { ...UI_THEME_DEFAULTS },
    themeSaved: { ...UI_THEME_DEFAULTS },
    themeSavedRevision: "",
    themeDefaults: { ...UI_THEME_DEFAULTS },
    themeBounds: {
      hue: [...UI_THEME_BOUNDS.hue],
      saturation: [...UI_THEME_BOUNDS.saturation],
      value: [...UI_THEME_BOUNDS.value],
    },
    themeSwatches: {},
    themeContrastRatio: 4.88,
    themeSaving: false,
    themeResetConfirmStep: 0,
    fullReloadConfirmStep: 0,
    clearTaskLogsConfirmStep: 0,
    taskLogsClearing: false,
    clearFilterLogsConfirmStep: 0,
    filterLogsClearing: false,
    subscriptionReloadConfirmUid: null,
    subscriptionReloadConfirmStep: 0,
    subscriptionDeleteConfirmUid: null,
    subscriptionDeleteConfirmStep: 0,
    subscriptionDeleteLinked: false,
    unsubscribingUid: null,
    subscriptionIconRefreshingUid: null,
    subscriptionExpanded: {},
    iconLoadFailures: {},
    queuedCancelConfirmId: null,
    deletePairConfirmKey: null,
    deletePairConfirmStep: 0,
    pairDeletingKeys: {},
    pendingDeletions: initialSettings.pending_deletions || [],
    // The server owns deletion. These entries only retain the current grid
    // positions and presentation, even if their DOM nodes are recycled.
    stagedTrash: new Map(),
    stagedPairTrash: new Map(),
    deletedFolders: {},
    deletedPairs: {},
    galleryMutationRevision: 0,
    galleryHasLocalEdits: false,
    postMutationRefreshTimer: null,
    postMutationRefreshExtras: {},
    taskInspector: { open: false, title: "", subtitle: "", body: "" },
    taskInspectorClosing: false,
    taskInspectorCloseTimer: null,
    sourcePreview: { open: false, url: "", title: "", subtitle: "", reviewId: null },
    sourcePreviewClosing: false,
    sourcePreviewCloseTimer: null,
    taskInspectorLoading: false,
    toast: { open: false, tone: "info", title: "", message: "" },
    toastTimer: null,
    statusRefreshTimer: null,
    qrStatusTimer: null,
    lastTaskId: null,
    lastRunning: false,
    taskHistoryExpanded: false,
    taskQuery: "",
    taskFilter: "all",
    taskControlBusy: false,
    cancelRunningKey: "",
    viewerSyntheticTapUntil: 0,
    bodyLockTop: null,
    bodyLockPaddingRight: "",
    bodyLockStyles: null,
    deletedGalleryTimer: null,
    galleryReflowTimer: null,
    lazyLoaded: {
      duplicates: false,
      review: false,
      logs: false,
      tasks: false,
      recentUpdates: false,
      trash: false,
      sites: false,
      settings: false,
    },

    listenLifecycle(target, name, listener, options) {
      if (!target?.addEventListener) return;
      target.addEventListener(name, listener, options);
      lifecycleCleanups.push(() => target.removeEventListener?.(name, listener, options));
    },

    installMotionLifecycle() {
      const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
      const settle = () => {
        if (preference?.matches || this.resolvedPerformanceMode === "low" || document.hidden) {
          this.settleSpatialMotion();
        }
      };
      this.listenLifecycle(preference, "change", settle);
      this.$watch("resolvedPerformanceMode", settle);
      this.listenLifecycle(document, "visibilitychange", () => {
        settle();
        if (!document.hidden) this.resumeTrashCards();
        this.scheduleStatusRefresh();
        this.scheduleQrStatusRefresh();
        this.scheduleDuplicateRefresh();
        if (document.hidden) {
          this.stopPerformanceSampling();
          this.stopXhsQrPolling();
          this.cancelMediaLongPress();
          this.cancelTouchBack();
          this.cancelRandomPull();
        } else if (this.xhsLoginSession && this.xhsQrErrors < 8) {
          this.scheduleXhsQrPoll(0);
        }
      });
      this.listenLifecycle(window, "pagehide", event => {
        this.settleSpatialMotion();
        this.stopBackgroundRefresh();
        if (!event.persisted) this.destroy();
      });
      this.listenLifecycle(window, "pageshow", () => {
        if (appDestroyed || document.hidden) return;
        this.resumeTrashCards();
        this.scheduleStatusRefresh();
        this.scheduleQrStatusRefresh();
        this.scheduleDuplicateRefresh();
        if (this.xhsLoginSession && this.xhsQrErrors < 8) this.scheduleXhsQrPoll(0);
      });
    },

    settleSpatialMotion() {
      listSweep?.clear();
      this.layerMotionEngine()?.finishAll?.();
      if (this.viewerSwipeFinish) this.viewerSwipeFinish();
      this.cancelViewerEdgeBounce();
      this.cancelViewerGesture();
      this.cancelVideoFeedGesture();
      this.cancelTouchBack();
      this.cancelRandomPull();
      this.releaseVideoFeedTouchContact();
      if (this.videoFeedMotionToken !== null) this.finishVideoFeedMotion(this.videoFeedMotionToken);
      window.clearTimeout(this.viewerSwitchTimer);
      this.viewerSwitchTimer = null;
      this.viewerSwitchDirection = "";
      this.viewerVerticalDragging = false;
      if (this.viewerZoom <= 1.02) this.viewerOffsetX = this.viewerOffsetY = 0;
      settingsGroupAnimation?.cancel();
      settingsGroupAnimation = null;
      for (const record of [...cardLayoutAnimations.values()]) record.release();
    },

    cancelViewerGesture() {
      const stage = document.querySelector(".viewer-media.stage");
      const pointers = Object.keys(this.viewerGesture.pointers || {});
      // Clear ownership before releasing capture: lostpointercapture may run synchronously.
      this.viewerGesture = { ...this.viewerGesture, pointers: {}, active: false,
        isPinch: false, dismissAxis: "", startDistance: 0, moved: true, geometry: null };
      for (const id of pointers) {
        try { stage?.releasePointerCapture?.(Number(id)); } catch (_) {}
      }
      this.viewerTouchTap = null;
      if (pointers.length) this.viewerSyntheticTapUntil = Date.now() + 450;
      this.viewerVerticalDragging = false;
      this.viewerTransitionEnabled = true;
      this.trackpadGesture = null;
      for (const key of ["viewerClickTimer", "viewerWheelTimer", "viewerEdgeWheelTimer"]) {
        window.clearTimeout(this[key]);
        this[key] = null;
      }
    },

    stopPerformanceSampling() {
      window.clearTimeout(this.performanceSampleTimer);
      this.performanceSampleTimer = null;
      if (performanceSampleFrame !== null) window.cancelAnimationFrame?.(performanceSampleFrame);
      performanceSampleFrame = null;
    },

    stopBackgroundRefresh() {
      for (const key of ["statusRefreshTimer", "qrStatusTimer", "duplicatePollTimer"]) {
        window.clearTimeout(this[key]);
        this[key] = null;
      }
      this.stopXhsQrPolling();
      this.stopPerformanceSampling();
    },

    destroy() {
      if (appDestroyed) return;
      appDestroyed = true;
      window.clearTimeout(archiveTimer);
      window.clearTimeout(deletionTimer);
      for (const card of this.stagedTrash.values()) window.clearTimeout(card.timer);
      for (const card of this.stagedPairTrash.values()) window.clearTimeout(card.timer);
      deletionWaiters.clear();
      archivePending.clear();
      archiveSubmitting.clear();
      duplicateRequestToken += 1;
      qrStatusRevision += 1;
      this.xhsLoginRevision += 1;
      this.videoFeedToken += 1;
      this.viewerToken += 1;
      this.stopBackgroundRefresh();
      lifecycleCleanups.splice(0).forEach(cleanup => cleanup());
      galleryFetchController?.abort();
      detailFetchController?.abort();
      this.cancelVideoFeedRead();
      recentUpdatesFetchController?.abort();
      metaFetchController?.abort();
      settingsAuxController?.abort();
      for (const controller of panelFetchControllers.values()) controller?.abort();
      panelFetchControllers.clear();
      for (const controller of activeApiRequests) controller.abort();
      activeApiRequests.clear();
      this.cancelViewerOriginal();
      this.cancelPendingViewerEntry();
      this.cancelViewerSwipe();
      this.cancelViewerEdgeBounce();
      this.cancelViewerGesture();
      this.cancelVideoFeedMotion();
      this.cancelMediaLongPress();
      this.layerMotionEngine()?.cancelAll?.();
      settingsGroupAnimation?.cancel();
      for (const record of [...cardLayoutAnimations.values()]) record.release();
      for (const observer of [detailResizeObserver, this.layoutResizeObserver,
        this.galleryLoadObserver]) observer?.disconnect();
      for (const id of Object.keys(this.idleTaskHandles)) this.cancelIdleWork(id);
      for (const key of Object.keys(this)) {
        if (key.endsWith("Timer")) { window.clearTimeout(this[key]); this[key] = null; }
        if (key.endsWith("Raf")) { window.cancelAnimationFrame?.(this[key]); this[key] = null; }
      }
      window.clearTimeout(this.deletedGalleryTimer);
      this.deletedGalleryTimer = null;
    },

    mountPanel(template) {
      // Leave the shell in place for transitions, focus and navigation. Move
      // the actual nodes once, preserving direct-child CSS and unsaved inputs.
      const content = template.content;
      if (!content.childElementCount) return;
      const roots = Array.from(content.children);
      window.Alpine.mutateDom(() => {
        template.after(content);
        for (const root of roots) window.Alpine.initTree(root);
      });
    },

    async init() {
      const glassNavigationKey = () => JSON.stringify([
        this.currentView,
        this.currentView === "gallery"
          ? [this.category, this.sourceKind, [...this.selectedSubscriptionUids].sort()]
          : this.currentView === "subscriptions" ? this.subscriptionPanel : null,
      ]);
      this.$nextTick(() => window.GalleryGlass?.refresh({ navigationKey: glassNavigationKey() }));
      ["currentView", "category", "subscriptionPanel", "sourceKind", "selectedSubscriptionUids"].forEach((key) => {
        this.$watch(key, () => this.$nextTick(() => window.GalleryGlass?.refresh({
          viewChanged: true,
          navigationKey: glassNavigationKey(),
        })));
      });
      ["compactViewport", "sidebarCollapsed"].forEach((key) => {
        this.$watch(key, () => this.$nextTick(() => window.GalleryGlass?.refresh()));
      });
      this.updateViewportMode();
      this.installCoverHover();
      this.installTouchNavigation();
      if (listSweep) {
        this.$watch("currentView", view => listSweep.retainView(view));
        this.$watch("detail.open || videoNote.open || viewer.open", open => { if (open) listSweep.clear(); });
        lifecycleCleanups.push(listSweep.clear);
      }
      ["videoNote.open", "detail.open", "viewer.open", "taskInspector.open", "sourcePreview.open", "mediaContextMenu.open", "sidebarDrawerOpen", "compactViewport"].forEach((key) => {
        this.$watch(key, () => this.$nextTick(() => this.syncModalAccessibility()));
      });
      this.listenLifecycle(window, "beforeunload", (event) => {
        if (this.settingsDirty()) { event.preventDefault(); event.returnValue = ""; }
      });
      this.resetSiteSourceForm();
      this.listenLifecycle(window, "scroll", () => this.scheduleScrollEffects(), { passive: true });
      this.listenLifecycle(window, "keydown", (event) => this.handleKeydown(event));
      this.listenLifecycle(window, "resize", () => this.updateViewportMode(), { passive: true });
      this.listenLifecycle(window, "orientationchange", () => this.updateViewportMode(), { passive: true });
      document.documentElement.style.setProperty("--sidebar-state", this.sidebarCollapsed ? "collapsed" : "expanded");
      this.$nextTick(() => this.installFixedLayoutObservers());
      this.listenLifecycle(window, "pointermove", (event) => this.timeFilterPointerMove(event));
      this.listenLifecycle(window, "pointerup", () => this.finishTimeFilterDrag());
      this.listenLifecycle(window, "pointercancel", () => this.finishTimeFilterDrag());
      this.updateHeaderState();
      this.resumeDeletionDeliveries();
      this.scheduleDeletionPoll(0);
      // First paint must not wait for account checks, metadata or subscriptions.
      this.refreshGallery(true).catch(() => {}).finally(() => this.loadBootstrap().catch(() => {}));
      this.scheduleStatusRefresh();
      this.startPerformanceSampling();
      this.$watch("settings.gallery_performance_mode", () => this.startPerformanceSampling());
      this.$watch("settings.livephoto_hover_preview", enabled => {
        if (!enabled) this.stopLivePhotoPreviews();
      });
      this.installMotionLifecycle();
      this.$watch("currentView", () => {
        if (this.currentView !== "settings") {
          this.discardImmichProfile();
          this.cancelSettingsConfirmations();
        }
        if (this.currentView !== "subscriptions") this.cancelSubscriptionConfirmations();
        if (this.currentView !== "logs") this.cancelClearFilterLogs();
        if (this.currentView !== "tasks") this.cancelTaskConfirmations();
        if (this.currentView !== "trash") this.cancelRestoreTrash();
        this.cancelInactiveViewReads();
        this.scheduleQrStatusRefresh();
        this.scheduleDuplicateRefresh();
      });
      this.scheduleQrStatusRefresh();
    },

    setInteracting(duration = 320) {
      this.interactionActive = true;
      if (!this.interactionTimer) document.documentElement.classList.add("is-interacting");
      if (this.interactionTimer) {
        window.clearTimeout(this.interactionTimer);
      }
      this.interactionTimer = window.setTimeout(() => {
        this.interactionActive = false;
        document.documentElement.classList.remove("is-interacting");
        this.interactionTimer = null;
      }, duration);
    },

    runAfterInteraction(callback, delay = 260) {
      this.setInteracting(delay + 120);
      return window.setTimeout(() => callback(), delay);
    },

    scheduleIdleWork(callback, timeout = 700, key = "") {
      if (appDestroyed) return null;
      if (key && keyedIdleTasks.has(key)) this.cancelIdleWork(keyedIdleTasks.get(key));
      const id = this.nextIdleTaskId;
      this.nextIdleTaskId += 1;
      if (key) keyedIdleTasks.set(key, id);
      const wrapped = () => {
        delete this.idleTaskHandles[id];
        if (key && keyedIdleTasks.get(key) === id) keyedIdleTasks.delete(key);
        if (!appDestroyed) callback();
      };
      if (typeof window.requestIdleCallback === "function") {
        this.idleTaskHandles[id] = window.requestIdleCallback(wrapped, { timeout });
      } else {
        this.idleTaskHandles[id] = window.setTimeout(wrapped, Math.min(timeout, 120));
      }
      return id;
    },

    cancelIdleWork(id) {
      const handle = this.idleTaskHandles[id];
      if (handle === undefined) {
        return;
      }
      if (typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(handle);
      } else {
        window.clearTimeout(handle);
      }
      delete this.idleTaskHandles[id];
      for (const [key, taskId] of keyedIdleTasks) {
        if (taskId === Number(id)) keyedIdleTasks.delete(key);
      }
    },

    deferHeavyUiWork(callback, delay = 220) {
      this.setInteracting(delay + 140);
      return window.setTimeout(() => this.scheduleIdleWork(callback, 900), delay);
    },

    performanceModeLabel() {
      return {
        auto: "自动",
        full: "完整视觉",
        low: "低功耗",
      }[this.performanceMode] || "自动";
    },

    shouldUseLowPerformanceMode(frameTimes = []) {
      // deviceMemory is coarsened and often capped at 8. A single long
      // decode at startup should not disable gestures and motion for the session.
      const samples = frameTimes.filter(ms => ms > 0 && ms < 250);
      const memory = Number(window.navigator?.deviceMemory || 0);
      return (memory > 0 && memory <= 2)
        || (samples.length >= 20 && samples.filter(ms => ms > 25).length >= samples.length / 3);
    },

    resolvePerformanceMode(frameTimes = this.performanceSamples) {
      const next = this.performanceMode === "auto"
        ? (this.shouldUseLowPerformanceMode(frameTimes) ? "low" : "full")
        : this.performanceMode;
      this.resolvedPerformanceMode = next;
      if (next === "low") listSweep?.clear();
      document.documentElement.dataset.performanceMode = next;
      document.documentElement.dataset.performancePreference = this.performanceMode;
    },

    startPerformanceSampling() {
      this.stopPerformanceSampling();
      this.resolvePerformanceMode();
      if (appDestroyed || document.hidden || this.performanceMode !== "auto" || typeof window.requestAnimationFrame !== "function") {
        return;
      }
      const frameTimes = [];
      let previous = 0;
      let samples = 0;
      const sample = (now) => {
        performanceSampleFrame = null;
        if (appDestroyed || document.hidden || this.performanceMode !== "auto") return;
        if (previous) {
          frameTimes.push(now - previous);
        }
        previous = now;
        samples += 1;
        if (samples >= 45) {
          this.performanceSamples = frameTimes.slice(-45);
          this.resolvePerformanceMode(this.performanceSamples);
          this.performanceSampleTimer = null;
          return;
        }
        performanceSampleFrame = window.requestAnimationFrame(sample);
      };
      this.performanceSampleTimer = window.setTimeout(() => {
        this.performanceSampleTimer = null;
        if (!appDestroyed && !document.hidden) performanceSampleFrame = window.requestAnimationFrame(sample);
      }, 900);
    },

    scheduleDeferredGalleryRefresh(reset = true, delay = 220) {
      if (this.deferredGalleryRefreshTimer) {
        window.clearTimeout(this.deferredGalleryRefreshTimer);
      }
      this.setInteracting(delay + 180);
      if (reset && !this.gallery.items.length) this.gallerySkeletonCount = this.visibleGalleryBatchSize();
      this.deferredGalleryRefreshTimer = window.setTimeout(() => {
        this.deferredGalleryRefreshTimer = null;
        this.refreshGallery(reset).catch(() => {});
      }, delay);
    },

    // Only user-initiated replacements use this boundary. Prefetch, pagination,
    // background refresh and local card edits keep the current surface visible.
    switchMediaList(update, enabled = true, origin) {
      const committed = enabled && listSweep?.switchFrom(this.$refs?.listSurface, origin, this.currentView);
      if (enabled) this.releaseTrashCards();
      if (!committed) return update();
      // DOM commit starts the visible-thumbnail wait. The image controllers
      // decide when decoded pixels (or an error fallback) are available.
      const ready = () => this.$nextTick(committed);
      try {
        const task = update(ready);
        Promise.resolve(task).then(ready, ready);
        return task;
      } catch (error) {
        ready();
        throw error;
      }
    },

    refreshGalleryImmediately(reset = true, animate = true, origin) {
      if (this.deferredGalleryRefreshTimer) {
        window.clearTimeout(this.deferredGalleryRefreshTimer);
        this.deferredGalleryRefreshTimer = null;
      }
      if (reset) {
        // 不再预先清空 items，数据未变时旧卡片原地保留、零重绘；
        // 数据变化时由 applyGalleryPagePayload 一次性替换。先清空只会让所有卡片
        // 销毁重建，并重新加载已显示的封面。
        this.galleryEstimatedPageHeight = 980;
        this.gallery = {
          ...this.gallery,
          page: 1,
          total_pages: 1,
          view_mode: this.galleryViewMode,
        };
        this.displayedGalleryViewMode = this.galleryViewMode;
      }
      return this.switchMediaList(ready => this.refreshGallery(reset, null, "replace", null, ready).catch(() => {}),
        animate && reset && this.currentView === "gallery", origin);
    },

    scheduleScrollEffects() {
      if (this.bodyLockTop !== null) {
        this.lastScrollTop = this.bodyLockTop;
        return;
      }
      const currentScrollTop = window.scrollY || window.pageYOffset || 0;
      if (this.currentView === "gallery" && !this.detail.open && !this.viewer.open) {
        this.markGalleryScrollActive();
      }
      if (currentScrollTop > this.lastScrollTop + 2) {
        this.scrollDirection = "down";
      } else if (currentScrollTop < this.lastScrollTop - 2) {
        this.scrollDirection = "up";
      }
      this.lastScrollTop = currentScrollTop;
      if (this.headerScrollRaf) {
        return;
      }
      this.headerScrollRaf = window.requestAnimationFrame(() => {
        this.headerScrollRaf = null;
        this.updateHeaderState(this.lastScrollTop);
        if (!this.galleryWindowShiftRaf && this.galleryWindowCanShift()) {
          this.shiftGalleryWindowIfNeeded();
        }
        this.handleScroll();
      });
    },

    markGalleryScrollActive() {
      this.setInteracting(240);
      this.galleryScrollSettling = true;
      if (this.galleryScrollSettleTimer) {
        window.clearTimeout(this.galleryScrollSettleTimer);
      }
      this.galleryScrollSettleTimer = window.setTimeout(() => {
        this.galleryScrollSettling = false;
        this.galleryScrollSettleTimer = null;
        this.recalculateGalleryExposure();
      }, 180);
    },

    recalculateGalleryExposure() {
      this.scheduleGalleryWindowShift();
      this.handleScroll();
    },

    galleryWindowPageSize() {
      return this.galleryBlockSize || Math.max(1, Number(this.gallery.page_size || 36));
    },

    updateGalleryBlockSize() {
      // Fetch pages independently of the viewport. Only mount complete rows,
      // including one above and two below the visible area.
      const columns = this.resolveGalleryColumns();
      const width = this.$refs?.galleryPage?.clientWidth || this.galleryStageWidth || window.innerWidth || 1280;
      const estimatedPitch = Math.max(1, (width / columns - 24) * 1.25 + 84);
      const rows = Math.max(1, Math.ceil((window.innerHeight || 720) / estimatedPitch));
      const size = columns * rows;
      if (this.galleryBlockSize === size && this.galleryGridColumns === columns && this.galleryGridWidth === width) return;
      // Anchor to the same item and fractional row under the toolbar, even
      // if multiple resize notifications arrive before Alpine flushes.
      const items = this.gallery.items;
      const count = items.length;
      const grid = this.$refs?.galleryPage;
      const prior = pendingGridResize?.items === items ? pendingGridResize : null;
      const offset = this.galleryRowPitch ? (window.scrollY || 0) / this.galleryRowPitch : 0;
      // When the reference line falls in the gap, keep the next photo.
      const visibleRow = this.galleryRowPitch ? Math.floor(offset + galleryRowGap / this.galleryRowPitch) : 0;
      const anchor = prior || (grid && count && this.galleryGridColumns && offset > 0
        && this.bodyLockTop === null && this.currentView === "gallery"
        ? { index: Math.min(count - 1, visibleRow * this.galleryGridColumns),
            fraction: Math.max(0, offset - visibleRow), atEnd: gridAtEnd } : null);
      const resize = anchor ? { ...anchor, items } : null;
      pendingGridResize = resize;
      this.galleryGridColumns = columns;
      this.galleryGridWidth = width;
      this.galleryBlockSize = size;
      this.galleryRowPitch = estimatedPitch;
      if (!count) return;
      const row = resize ? Math.floor(resize.index / columns) : 0;
      const start = resize ? Math.max(0, row - 1) : Math.floor(this.galleryRenderStart / columns);
      const last = Math.max(0, Math.ceil((count - this.galleryWindowSize()) / columns));
      this.galleryRenderStart = (resize?.atEnd ? last : Math.min(start, last)) * columns;
      this.galleryRenderEnd = Math.min(count, this.galleryRenderStart + this.galleryWindowSize());
      this.$nextTick(() => {
        if (resize !== pendingGridResize) return;
        this.measureGalleryWindow();
        if (!resize) return this.scheduleGalleryWindowShift();
        // Let spacer bindings use the measured pitch before the browser
        // clamps scrollTop against the new document height.
        queueMicrotask(() => {
          if (resize !== pendingGridResize) return;
          pendingGridResize = null;
          if (this.gallery.items !== items || this.currentView !== "gallery"
              || this.bodyLockTop !== null || !grid.isConnected) return;
          const top = resize.atEnd ? document.documentElement.scrollHeight : (row + resize.fraction) * this.galleryRowPitch;
          window.scrollTo({top, behavior: "instant"});
          this.scheduleGalleryWindowShift();
        });
      });
    },

    galleryWindowSize() {
      return this.galleryGridColumns && this.galleryBlockSize
        ? this.galleryBlockSize + 3 * this.galleryGridColumns
        : this.galleryWindowPageSize() * this.galleryWindowPageCount;
    },

    galleryWindowCanShift() {
      // A resize can make the entire result fit while a top spacer is still present.
      return this.galleryRenderStart > 0 || this.gallery.items.length > this.galleryWindowSize();
    },

    galleryWindowItems() {
      const items = this.gallery.items || [];
      let start = Math.max(0, this.galleryRenderStart || 0);
      if (start && !items[start]) start = Math.max(0, items.length - 1);
      const end = this.galleryRenderEnd || this.galleryWindowSize();
      // Array.slice reads length, subscribing Alpine's whole keyed list to
      // every offscreen append. Track only the slots in the render window.
      const visible = [];
      for (let i = start; i < end; i++) {
        const item = items[i];
        if (!item) break;
        visible.push(item);
      }
      return visible;
    },

    galleryVirtualSpacerStyle(position) {
      const items = this.gallery.items || [];
      const pageSize = this.galleryWindowPageSize();
      const start = Math.max(0, this.galleryRenderStart || 0);
      const end = Math.min(items.length, Math.max(start, this.galleryRenderEnd || this.galleryWindowSize()));
      const columns = this.galleryGridColumns;
      if (columns && this.galleryRowPitch) {
        const rows = position === "top" ? start / columns
          : Math.ceil(items.length / columns) - Math.ceil(end / columns);
        return rows > 0 ? `height: ${rows * this.galleryRowPitch}px;` : "display: none;";
      }
      const pagesBefore = start / pageSize;
      const pagesAfter = Math.max(0, items.length - end) / pageSize;
      const estimate = Math.max(320, this.galleryEstimatedPageHeight || 980);
      const height = position === "top" ? (start ? this.galleryTopPixels ?? pagesBefore * estimate : 0) : pagesAfter * estimate;
      return height > 0 ? `height: ${Math.round(height)}px;` : "display: none;";
    },

    measureGalleryWindow() {
      const element = this.$refs?.galleryPage || document.querySelector(".gallery-page");
      if (!element) {
        return;
      }
      const end = this.galleryRenderEnd || this.galleryWindowSize();
      const renderedCount = Math.min(end, this.gallery.items.length) - this.galleryRenderStart;
      const pageSize = this.galleryWindowPageSize();
      const columns = this.galleryGridColumns;
      if (columns && renderedCount > 0 && element === this.$refs?.galleryPage) {
        // The grid itself never animates. One read gives the row height even
        // while individual cards are entering, hovered or still decoding.
        const height = element.getBoundingClientRect().height;
        if (!height) return;
        const gap = parseFloat(window.getComputedStyle(element).rowGap) || 0;
        galleryRowGap = gap;
        this.galleryRowPitch = (height + gap) / Math.ceil(renderedCount / columns);
        return;
      }
      const pageCount = Math.max(1, renderedCount / pageSize);
      const height = Number(element.getBoundingClientRect().height || 0) / pageCount;
      if (Number.isFinite(height) && height > 160) {
        this.galleryEstimatedPageHeight = Math.round(Math.max(320, Math.min(20000, height)));
      }
    },

    scheduleGalleryWindowShift() {
      if (this.galleryWindowShiftRaf || this.galleryWindowShiftLock || !this.galleryWindowCanShift()) {
        return;
      }
      this.galleryWindowShiftRaf = window.requestAnimationFrame(() => {
        this.galleryWindowShiftRaf = null;
        this.shiftGalleryWindowIfNeeded();
      });
    },

    shiftGalleryWindowIfNeeded() {
      const canAnchor = () => this.currentView === "gallery" && this.bodyLockTop === null
        && !this.topOverlayLayer() && !this.sidebarDrawerOpen;
      if (pendingGridResize || this.galleryWindowShiftLock || this.galleryMountRaf !== null || !canAnchor()) {
        return;
      }
      const items = this.gallery.items || [];
      const pageSize = this.galleryWindowPageSize();
      const windowSize = this.galleryWindowSize();
      const start = Math.max(0, this.galleryRenderStart || 0);
      const end = Math.min(items.length, Math.max(start, this.galleryRenderEnd || windowSize));
      const grid = this.$refs?.galleryPage;
      const columns = this.galleryGridColumns;
      const pitch = this.galleryRowPitch;
      if (grid && columns && pitch) {
        // Capture bottom pinning before a breakpoint can shrink the document
        // and cause the browser to clamp scrollY to a temporary height.
        gridAtEnd = (window.scrollY || 0) > 0 &&
          window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
        const offset = start / columns * pitch - grid.getBoundingClientRect().top;
        const firstRow = Math.max(0, Math.floor(offset / pitch) - 1);
        const lastStart = Math.max(0, Math.ceil((items.length - windowSize) / columns));
        const nextStart = Math.min(firstRow, lastStart) * columns;
        const nextEnd = Math.min(items.length, nextStart + windowSize);
        if (nextStart === start && nextEnd === end) return;
        // Both spacers and the keyed rows are committed in one Alpine flush.
        // No per-card reads, scrollBy correction or nested ticks during scroll.
        this.galleryRenderStart = nextStart;
        this.galleryRenderEnd = nextEnd;
        return;
      }
      const cards = grid ? null : document.querySelectorAll(".gallery-item-card[data-gallery-key]");
      if (!grid && !cards.length) return;
      const first = (grid || cards[0]).getBoundingClientRect();
      const last = grid ? first : cards[cards.length - 1].getBoundingClientRect();
      const maxStart = Math.max(0, Math.ceil((items.length - windowSize) / pageSize) * pageSize);
      const preload = this.galleryPreloadDistance();
      let nextStart = start;
      let direction = "";
      const viewportMissesWindow = first.top > window.innerHeight + preload || last.bottom < -preload;
      const atTop = (window.scrollY || 0) <= 2;
      if (atTop && start > 0) {
        nextStart = 0;
        direction = "previous";
      } else if (start > maxStart) {
        nextStart = maxStart;
        direction = "previous";
      } else if (viewportMissesWindow) {
        const virtual = document.querySelector(".gallery-virtual-page");
        const offset = virtual ? Math.max(0, -virtual.getBoundingClientRect().top) : 0;
        const targetPage = Math.floor(offset / Math.max(320, this.galleryEstimatedPageHeight));
        nextStart = Math.min(Math.max(0, (targetPage - 1) * pageSize), maxStart);
        direction = nextStart > start ? "next" : "previous";
      } else if (this.scrollDirection === "down" && end < items.length && last.bottom <= window.innerHeight + preload) {
        nextStart = Math.min(start + pageSize, maxStart);
        direction = "next";
      } else if (this.scrollDirection === "up" && start > 0 && first.top >= -preload) {
        nextStart = Math.max(0, start - pageSize);
        direction = "previous";
      }
      if (!direction || nextStart === start) {
        return;
      }
      const anchorItem = viewportMissesWindow || atTop ? null : items[direction === "next" ? nextStart : start];
      const anchorKey = this.galleryItemKey(anchorItem);
      const anchorElement = anchorKey
        ? document.querySelector(`[data-gallery-key="${this.cssEscape(anchorKey)}"]`)
        : null;
      const anchorTop = anchorElement ? anchorElement.getBoundingClientRect().top : null;
      const token = ++galleryWindowShiftToken;
      const requestId = this.galleryRequestId;
      const renderToken = this.galleryRenderToken;
      const mutationRevision = this.galleryMutationRevision;
      const scrollTop = window.scrollY || window.pageYOffset || 0;
      const nextEnd = Math.min(items.length, nextStart + windowSize);
      const current = () => token === galleryWindowShiftToken && canAnchor()
        && requestId === this.galleryRequestId && renderToken === this.galleryRenderToken
        && mutationRevision === this.galleryMutationRevision && this.gallery.items === items
        && this.galleryRenderStart === nextStart && this.galleryRenderEnd === nextEnd;
      const release = () => { if (token === galleryWindowShiftToken) this.galleryWindowShiftLock = false; };
      this.galleryWindowShiftLock = true;
      // Freeze the measured distance above the window. Scaling it by the
      // newest page average causes increasingly large jumps deep in the feed.
      const spacer = document.querySelector("[data-gallery-virtual-top]");
      const priorHeight = spacer?.getBoundingClientRect().height || 0;
      if (spacer) {
        this.galleryTopPixels = nextStart === 0 ? 0 : Math.max(0, viewportMissesWindow
          ? nextStart / pageSize * this.galleryEstimatedPageHeight
          : priorHeight + (nextStart - start) / pageSize * this.galleryEstimatedPageHeight);
      }
      this.galleryRenderStart = nextStart;
      this.galleryRenderEnd = nextEnd;
      this.$nextTick(() => {
        if (!current()) { release(); return; }
        if (spacer && nextStart && anchorTop !== null && anchorElement.isConnected) {
          const distance = (window.scrollY || 0) - scrollTop;
          const drift = anchorElement.getBoundingClientRect().top - anchorTop + distance;
          this.galleryTopPixels = Math.max(0, this.galleryTopPixels - drift);
        }
        this.measureGalleryWindow();
        this.observeGalleryLoadSentinel();
        // Measuring updates spacer bindings. A nested callback alone is drained
        // in the same Alpine tick; its promise crosses that pending DOM flush.
        this.$nextTick().then(() => {
          if (!current()) { release(); return; }
          const unchangedScroll = Math.abs((window.scrollY || window.pageYOffset || 0) - scrollTop) <= 1;
          const nextAnchor = unchangedScroll && anchorKey && (!spacer || !nextStart)
            ? document.querySelector(`[data-gallery-key="${this.cssEscape(anchorKey)}"]`)
            : null;
          if (nextAnchor && anchorTop !== null) {
            const delta = nextAnchor.getBoundingClientRect().top - anchorTop;
            if (Math.abs(delta) > 1) {
              window.scrollBy({ top: delta, left: 0, behavior: "instant" });
            }
          }
          release();
          if (!unchangedScroll) this.scheduleGalleryWindowShift();
        }, release);
      });
    },

    toggleSidebar() {
      if (this.compactViewport) {
        this.sidebarDrawerOpen = !this.sidebarDrawerOpen;
        this.$nextTick(() => this.scheduleRecentUpdatesMeasure());
        return;
      }
      this.sidebarCollapsed = !this.sidebarCollapsed;
      localStorage.setItem("gallery_sidebar_collapsed", this.sidebarCollapsed ? "1" : "0");
      document.documentElement.style.setProperty("--sidebar-state", this.sidebarCollapsed ? "collapsed" : "expanded");
      this.$nextTick(() => {
        this.scheduleFixedLayoutMetrics();
        this.scheduleRecentUpdatesMeasure();
      });
    },

    updateViewportMode() {
      if (this.mediaContextMenu.open) this.closeMediaContextMenu();
      const nextSize = [window.innerWidth, window.innerHeight];
      if (viewportSize && nextSize.some((value, index) => value !== viewportSize[index])) {
        // The old percentage travel and origin geometry no longer refer to the
        // resized surface. Finish that state before accepting another gesture.
        this.settleSpatialMotion();
        this.cancelTouchBack();
        this.cancelRandomPull();
      }
      viewportSize = nextSize;
      const nextCompact = window.matchMedia("(max-width: 1100px), (max-aspect-ratio: 11/10)").matches;
      this.compactViewport = nextCompact;
      this.narrowViewport = window.matchMedia("(max-width: 760px), (max-width: 1100px) and (orientation: portrait)").matches;
      if (!nextCompact) {
        this.sidebarDrawerOpen = false;
      }
      this.galleryColumnCache = null;
      this.detailColumnCache = null;
      this.galleryStageWidth = this.$refs?.galleryStage?.clientWidth || window.innerWidth;
      this.updateGalleryBlockSize();
      this.$nextTick(() => {
        this.galleryStageWidth = this.$refs?.galleryStage?.clientWidth || window.innerWidth;
        this.updateGalleryBlockSize();
        this.observeGalleryLoadSentinel();
        this.scheduleFixedLayoutMetrics();
        this.refreshDetailTextOverflow();
        this.scheduleRecentUpdatesMeasure();
        this.scheduleDetailWindowShift();
        if (this.viewer.open && this.viewerZoom > 1.02) this.clampViewerTransform();
      });
    },

    closeSidebarDrawer() {
      this.sidebarDrawerOpen = false;
    },

    touchBackContextKey() {
      // Only invalidate a gesture when its context changes; pages are never back-history entries.
      return JSON.stringify([this.currentView, this.category, this.sourceKind, this.selectedSubscriptionUids,
        this.subscriptionPanel, this.settingsGroup, this.detailRequestId, this.viewerToken,
        this.videoFeedToken, this.sourcePreview.url]);
    },

    currentFullscreenElement() {
      const active = document.fullscreenElement || document.webkitFullscreenElement;
      if (active) return active;
      if (webkitFullscreenVideo?.webkitDisplayingFullscreen) return webkitFullscreenVideo;
      if (!this.videoNote.open && !this.videoNoteClosing) return null;
      const player = this.currentVideoNotePlayer();
      return player?.webkitDisplayingFullscreen ? player : null;
    },

    exitCurrentFullscreen() {
      const element = this.currentFullscreenElement();
      if (!element) return;
      // Exit the native top layer without closing the player or browser underneath it.
      try {
        const result = document.fullscreenElement ? document.exitFullscreen()
          : document.webkitFullscreenElement ? document.webkitExitFullscreen()
          : element.webkitExitFullscreen?.();
        result?.catch?.(() => {});
      } catch (error) { void error; }
    },

    exitFullscreenForOverlay() {
      if (!this.currentFullscreenElement()) return Promise.resolve();
      if (fullscreenOverlayExitPromise) return fullscreenOverlayExitPromise;
      const pending = new Promise((resolve, reject) => {
        const events = ["fullscreenchange", "webkitfullscreenchange", "webkitendfullscreen"];
        let settled = false;
        let timer = null;
        const finish = error => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          events.forEach(name => document.removeEventListener(name, check, name === "webkitendfullscreen"));
          if (error) reject(error);
          else resolve();
        };
        const check = () => { if (!this.currentFullscreenElement()) finish(); };
        events.forEach(name => document.addEventListener(name, check, name === "webkitendfullscreen"));
        timer = window.setTimeout(() => {
          if (this.currentFullscreenElement()) finish(new Error("Fullscreen exit did not complete"));
          else finish();
        }, 1500);
        try {
          const element = this.currentFullscreenElement();
          let result;
          if (document.fullscreenElement && typeof document.exitFullscreen === "function") result = document.exitFullscreen();
          else if (document.webkitFullscreenElement && typeof document.webkitExitFullscreen === "function") result = document.webkitExitFullscreen();
          else if (typeof element?.webkitExitFullscreen === "function") result = element.webkitExitFullscreen();
          else throw new Error("Fullscreen exit is unavailable");
          Promise.resolve(result).then(check, error => finish(error || new Error("Fullscreen exit failed")));
        } catch (error) {
          finish(error);
        }
      });
      const result = pending.finally(() => {
        if (fullscreenOverlayExitPromise === result) fullscreenOverlayExitPromise = null;
      });
      fullscreenOverlayExitPromise = result;
      return result;
    },

    topOverlayLayer(includeClosing = true) {
      if (this.currentFullscreenElement()) return "fullscreen";
      if (this.mediaContextMenu.open) return "media-menu";
      if (this.viewer.open || (includeClosing && this.viewerClosing)) return "viewer";
      if (this.sourcePreview.open || (includeClosing && this.sourcePreviewClosing)) return "source";
      if (this.videoNote.open || (includeClosing && this.videoNoteClosing)) return "video-note";
      if (this.taskInspector.open || (includeClosing && this.taskInspectorClosing)) return "task";
      if (this.detail.open || (includeClosing && this.detailClosing)) return "detail";
      return "";
    },

    touchBackLayer({ keyboard = false } = {}) {
      const layer = this.topOverlayLayer();
      // The viewer handles its own image navigation, zooming and horizontal actions.
      if (layer === "viewer") return keyboard && this.viewer.open ? "viewer" : "";
      if (layer === "detail" && this.detailClosing) return "";
      if (layer === "video-note" && this.videoNoteClosing) return "";
      if (layer === "source" && this.sourcePreviewClosing) return "";
      if (layer === "task" && this.taskInspectorClosing) return "";
      if (layer) return layer;
      if (this.sidebarDrawerOpen) return "sidebar";
      if (this.compactViewport) return "open-sidebar";
      return this.sidebarCollapsed ? "expand-sidebar" : "";
    },

    navigateTouchBack(options = {}) {
      const layer = this.touchBackLayer(options);
      if (layer === "fullscreen") { this.exitCurrentFullscreen(); return; }
      if (layer === "media-menu") { this.closeMediaContextMenu(); return; }
      if (layer === "viewer") { this.closeViewer(); return; }
      if (layer === "open-sidebar") { this.sidebarDrawerOpen = true; return; }
      if (layer === "expand-sidebar") { this.toggleSidebar(); return; }
      if (layer === "source") { this.closeSourcePreview(); return; }
      if (layer === "video-note") { this.closeVideoNote(); return; }
      if (layer === "task") { this.closeTaskInspector(); return; }
      if (layer === "detail") { this.closeDetail(); return; }
      if (layer === "sidebar") { this.closeSidebarDrawer(); return; }
    },

    installTouchNavigation() {
      this.installMediaContextMenu();
      // A compatibility click belongs to the contact that just ended. A fresh
      // contact is an intentional new action, even inside the suppression window.
      this.listenLifecycle(document, "touchstart", event => {
        if (event.touches.length === 1) {
          this.touchBackClickUntil = 0;
          if (this.videoFeedTouchContact && event.touches[0].identifier !== this.videoFeedTouchContact.id) {
            this.releaseVideoFeedTouchContact();
          }
        }
      }, { capture: true, passive: true });
      this.listenLifecycle(document, "touchend", event => this.releaseVideoFeedTouchContact(event), { capture: true, passive: true });
      this.listenLifecycle(document, "touchcancel", event => this.releaseVideoFeedTouchContact(event), { capture: true, passive: true });
      this.listenLifecycle(window, "blur", () => {
        this.cancelTouchBack();
        this.cancelRandomPull();
        this.cancelMediaLongPress();
        this.cancelVideoFeedGesture();
        this.releaseVideoFeedTouchContact();
      });
      // Normal desktop browsing has no back/pull gesture to intercept. A
      // non-passive root listener would make every wheel tick wait for JS.
      const wheel = event => this.compactTrackpadWheel(event);
      let listening = false;
      const syncWheel = () => {
        const needed = this.compactViewport || this.narrowViewport || this.sidebarCollapsed
          || this.bodyLockTop !== null || this.mediaContextMenu.open;
        if (appDestroyed || needed === listening) return;
        listening = needed;
        if (needed) document.addEventListener("wheel", wheel, { capture: true, passive: false });
        else document.removeEventListener("wheel", wheel, true);
      };
      syncWheel();
      this.$watch?.("compactViewport || narrowViewport || sidebarCollapsed || bodyLockTop !== null || mediaContextMenu.open", syncWheel);
      lifecycleCleanups.push(() => { if (listening) document.removeEventListener?.("wheel", wheel, true); });
      this.listenLifecycle(document, "touchstart", event => this.startRandomPull(event), { capture: true, passive: true });
      this.listenLifecycle(document, "touchmove", event => this.moveRandomPull(event), { capture: true, passive: false });
      this.listenLifecycle(document, "touchend", event => this.endRandomPull(event), { capture: true, passive: false });
      this.listenLifecycle(document, "touchcancel", () => this.cancelRandomPull(), { capture: true, passive: true });
      const fullscreenChanged = () => {
        this.videoNoteFullscreen = !!this.currentFullscreenElement()?.classList?.contains('xhs-video-shell');
        this.cancelTouchBack();
        this.syncModalAccessibility();
      };
      this.listenLifecycle(document, "fullscreenchange", fullscreenChanged);
      this.listenLifecycle(document, "webkitfullscreenchange", fullscreenChanged);
      this.listenLifecycle(document, "webkitbeginfullscreen", event => {
        webkitFullscreenVideo = event.target;
        fullscreenChanged();
      }, true);
      this.listenLifecycle(document, "webkitendfullscreen", () => {
        webkitFullscreenVideo = null;
        fullscreenChanged();
      }, true);
      // Capture sees gestures even inside drawers that stop touchmove propagation.
      this.listenLifecycle(document, "touchstart", event => this.startTouchBack(event), { capture: true, passive: true });
      this.listenLifecycle(document, "touchmove", event => this.moveTouchBack(event), { capture: true, passive: false });
      this.listenLifecycle(document, "touchend", event => this.endTouchBack(event), { capture: true, passive: false });
      this.listenLifecycle(document, "touchcancel", () => this.cancelTouchBack(), { capture: true, passive: true });
      this.listenLifecycle(document, "click", event => {
        if (Date.now() >= this.touchBackClickUntil || event.detail === 0 || event.target?.closest?.(".media-context-menu")) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
    },

    touchGestureAxis(dx, dy) {
      const x = Math.abs(dx), y = Math.abs(dy);
      if (Math.max(x, y) < 10) return "";
      if (x >= y * 1.2) return "x";
      if (y >= x * 1.2) return "y";
      // Do not reject a deliberate swipe because its first few pixels were diagonal.
      return Math.max(x, y) >= 24 ? (x > y ? "x" : "y") : "";
    },

    trackTouchGesture(gesture, touch) {
      const now = Date.now();
      const samples = gesture.samples || (gesture.samples = []);
      const sample = { x: touch.clientX, y: touch.clientY, at: now };
      const previous = samples[samples.length - 1];
      if (!previous || previous.x !== sample.x || previous.y !== sample.y) gesture.lastMotionAt = now;
      if (previous?.at === now) samples[samples.length - 1] = sample;
      else samples.push(sample);
      while (samples.length > 12 || (samples.length > 1 && samples[0].at < now - 120)) samples.shift();
    },

    touchGestureVelocity(gesture, axis, touch) {
      this.trackTouchGesture(gesture, touch);
      const now = Date.now();
      if (now - gesture.lastMotionAt >= 120) return 0;
      const samples = gesture.samples;
      if (samples.length < 2) return 0;
      const last = samples[samples.length - 1];
      let first = last, direction = 0;
      for (let index = samples.length - 2; index >= 0; index -= 1) {
        const sample = samples[index];
        if (last.at - sample.at > 100) break;
        const step = Math.sign(first[axis] - sample[axis]);
        if (step && direction && step !== direction) break;
        if (step) direction = step;
        first = sample;
      }
      const elapsed = last.at - first.at;
      return elapsed > 0 ? (last[axis] - first[axis]) / Math.max(8, elapsed) : 0;
    },

    wheelGestureStep(event, field, context) {
      const now = Date.now();
      let gesture = this[field];
      if (!gesture || now - gesture.lastAt > (gesture.backCommitted ? 600 : 240)) {
        gesture = { x: 0, y: 0, axis: "", fired: false, context, lastAt: now };
        this[field] = gesture;
      }
      gesture.lastAt = now;
      // Consume the remainder of a burst even if its action changed the active layer.
      if (gesture.context !== context) { gesture.fired = true; return this[field]; }
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
      gesture.x += (event.deltaX || 0) * unit;
      gesture.y += (event.deltaY || 0) * unit;
      if (!gesture.axis && Math.max(Math.abs(gesture.x), Math.abs(gesture.y)) >= 12) {
        if (Math.abs(gesture.x) > Math.abs(gesture.y) * 1.4) gesture.axis = "x";
        else if (Math.abs(gesture.y) > Math.abs(gesture.x) * 1.4) gesture.axis = "y";
      }
      return this[field];
    },

    compactTrackpadWheel(event) {
      if (event.ctrlKey || event.metaKey) return;
      const layer = this.topOverlayLayer();
      if (layer === "viewer") return;
      const target = event.target;
      if (target.closest?.('input, textarea, select, audio, iframe, [contenteditable]:not([contenteditable="false"]), [role="slider"], [data-gesture-ignore]')) return;
      const player = target.closest?.("video");
      if (player && event.clientY > player.getBoundingClientRect().bottom - 72) return;
      for (let element = target; element && element !== document.body; element = element.parentElement) {
        if (element.scrollWidth > element.clientWidth + 2 && /^(auto|scroll)$/.test(window.getComputedStyle(element).overflowX)) return;
      }
      const newBurst = !this.trackpadGesture || Date.now() - this.trackpadGesture.lastAt > 240;
      const gesture = this.wheelGestureStep(event, "trackpadGesture", this.touchBackContextKey());
      if (newBurst) {
        gesture.pullAllowed = this.randomPullAllowed(true);
        for (let element = target; element && element !== document.body; element = element.parentElement) {
          if (element.scrollTop > 2) gesture.pullAllowed = false;
        }
      }
      if (gesture.fired) { if (event.cancelable) event.preventDefault(); return; }
      if (gesture.axis === "x" && this.touchBackLayer()) {
        if (event.cancelable) event.preventDefault();
        this.updateTrackpadBackHint(-gesture.x / this.touchBackThreshold(), this.touchBackLayer());
      } else if (gesture.axis === "y" && layer === "video-note" && this.videoFeed.active
          && !target.closest?.('button, a, header, .video-feed-caption')) {
        if (event.cancelable) event.preventDefault();
        if (Math.abs(gesture.y) >= 72) {
          gesture.fired = true;
          this.stepVideoFeed(gesture.y > 0 ? 1 : -1);
        }
      } else if (gesture.axis === "y" && gesture.y < 0 && gesture.pullAllowed && this.randomPullAllowed(true)
          && target.closest?.(".workspace") && !target.closest?.('button:not(.card-open-button), a, video')) {
        for (let element = target; element && element !== document.body; element = element.parentElement) {
          if (element.scrollTop > 2) return;
        }
        if (event.cancelable) event.preventDefault();
        if (-gesture.y >= this.randomPullThreshold()) {
          gesture.fired = true;
          this.refreshRandomGallery({clientX: event.clientX, clientY: event.clientY});
        }
      }
    },

    startTouchBack(event) {
      this.cancelTouchBack();
      if (event.touches.length !== 1) return;
      const layer = this.touchBackLayer();
      const target = event.target;
      if (!layer || target.closest?.('button:not(.card-open-button):not(.detail-content-toggle), a, input, textarea, select, audio, iframe, [contenteditable]:not([contenteditable="false"]), [role="slider"], [data-gesture-ignore]')
          || window.getSelection()?.toString()) return;
      const touch = event.touches[0];
      const video = target.closest?.("video");
      if (video && touch.clientY > video.getBoundingClientRect().bottom - 72) return;
      for (let element = target; element && element !== document.body; element = element.parentElement) {
        if (element.scrollWidth > element.clientWidth + 2
            && /^(auto|scroll)$/.test(window.getComputedStyle(element).overflowX)) return;
      }
      this.touchBackGesture = { id: touch.identifier, x: touch.clientX, y: touch.clientY,
        startedAt: Date.now(), layer, location: this.touchBackContextKey(), locked: false };
      this.trackTouchGesture(this.touchBackGesture, touch);
    },

    moveTouchBack(event) {
      const gesture = this.touchBackGesture;
      if (!gesture) return;
      if (event.touches.length !== 1 || this.touchBackLayer() !== gesture.layer
          || this.touchBackContextKey() !== gesture.location) { this.cancelTouchBack(); return; }
      const touch = event.touches[0];
      if (touch.identifier !== gesture.id) { this.cancelTouchBack(); return; }
      const dx = touch.clientX - gesture.x, dy = touch.clientY - gesture.y;
      this.trackTouchGesture(gesture, touch);
      if (!gesture.locked) {
        const axis = this.touchGestureAxis(dx, dy);
        if (!axis) return;
        if (axis !== "x" || dx <= 0) { this.cancelTouchBack(); return; }
        if (event.cancelable === false) { this.cancelTouchBack(); return; }
        gesture.locked = true;
        this.cancelRandomPull();
        this.cancelVideoFeedGesture();
        this.cancelMediaLongPress();
      }
      if (event.cancelable) event.preventDefault();
      if (gesture.layer === "open-sidebar") gesture.dragX = Math.max(0, dx);
      this.touchBackProgress = Math.max(0, Math.min(1, dx / this.touchBackThreshold()));
    },

    touchBackThreshold() {
      return Math.max(72, Math.min(112, window.innerWidth * 0.22));
    },

    backGestureProgress() {
      return Math.max(this.touchBackProgress, this.trackpadBackProgress);
    },

    backGestureLayer() {
      return this.touchBackGesture?.layer || this.trackpadBackLayer;
    },

    updateTrackpadBackHint(progress, layer) {
      if (this.trackpadBackHintTimer !== null) window.clearTimeout(this.trackpadBackHintTimer);
      this.trackpadBackProgress = Math.max(0, Math.min(1, progress));
      this.trackpadBackLayer = layer;
      const gesture = this.trackpadGesture;
      const context = this.touchBackContextKey();
      this.trackpadBackHintTimer = window.setTimeout(() => {
        this.trackpadBackHintTimer = null;
        // Wheel events expose no finger-up event; finish after the event stream settles.
        if (gesture && gesture === this.trackpadGesture && !gesture.fired
            && context === this.touchBackContextKey() && this.trackpadBackProgress >= 1
            && (layer === "viewer" ? this.viewer.open && this.viewerZoom <= 1.02 : this.touchBackLayer() === layer)) {
          gesture.fired = true;
          gesture.backCommitted = true;
          gesture.lastAt = Date.now();
          if (layer === "viewer") this.closeViewer(); else this.navigateTouchBack();
        }
        this.trackpadBackProgress = 0;
      }, 90);
    },

    endTouchBack(event) {
      const gesture = this.touchBackGesture;
      this.cancelTouchBack();
      if (!gesture) return;
      if (gesture.locked) {
        // Also suppress synthetic clicks after an abandoned horizontal drag.
        this.touchBackClickUntil = Date.now() + 450;
        if (event.cancelable) event.preventDefault();
      }
      const touch = Array.from(event.changedTouches).find(item => item.identifier === gesture.id);
      if (!touch || event.touches.length
          || this.touchBackLayer() !== gesture.layer || this.touchBackContextKey() !== gesture.location) return;
      const dx = touch.clientX - gesture.x;
      if (!gesture.locked) {
        const dy = touch.clientY - gesture.y;
        // A short native-video contact can deliver only touchstart/touchend.
        // Recover its direction at release without taking ambiguous diagonals.
        if (!["video-note", "open-sidebar"].includes(gesture.layer) || event.cancelable === false || dx <= 0
            || this.touchGestureAxis(dx, dy) !== "x" || dx < Math.abs(dy) * 1.2) return;
        this.cancelRandomPull();
        this.cancelVideoFeedGesture();
        this.cancelMediaLongPress();
        this.touchBackClickUntil = Date.now() + 450;
        if (event.cancelable) event.preventDefault();
      }
      const velocity = this.touchGestureVelocity(gesture, "x", touch);
      if ((dx >= this.touchBackThreshold() || (dx >= 30 && velocity >= 0.5))
          && velocity > -0.2) {
        this.cancelVideoFeedGesture();
        this.navigateTouchBack();
      }
    },

    cancelTouchBack() {
      if (this.touchBackGesture?.locked) this.touchBackClickUntil = Date.now() + 450;
      if (this.touchBackGesture?.layer) this.trackpadBackLayer = this.touchBackGesture.layer;
      this.touchBackGesture = null;
      this.touchBackProgress = 0;
    },

    mediaMenuTarget(target) {
      if (target.closest?.(".deleted-placeholder-card")) return null;
      if (!this.compactViewport || target.closest?.('button:not(.card-open-button):not(.detail-content-toggle), a, input, textarea, select, [contenteditable="true"], [data-gesture-ignore]')) return null;
      const element = target.closest?.("[data-media-menu-folder]");
      return element?.dataset.mediaMenuFolder ? element : null;
    },

    installMediaContextMenu() {
      this.listenLifecycle(document, "contextmenu", event => {
        const element = this.mediaMenuTarget(event.target);
        if (!element) return;
        const video = event.target.closest?.("video");
        if (video && event.clientY > video.getBoundingClientRect().bottom - 72) return;
        event.preventDefault();
        this.openMediaContextMenu(element, event.clientX, event.clientY);
      }, true);
      this.listenLifecycle(document, "touchstart", event => {
        this.cancelMediaLongPress();
        mediaLongPressOpened = false;
        if (event.touches.length !== 1) return;
        const element = this.mediaMenuTarget(event.target);
        if (!element) return;
        const touch = event.touches[0];
        const video = event.target.closest?.("video");
        if (video && touch.clientY > video.getBoundingClientRect().bottom - 72) return;
        mediaLongPressStart = { id: touch.identifier, x: touch.clientX, y: touch.clientY,
          folder: element.dataset.mediaMenuFolder, pair: element.dataset.mediaMenuPair,
          context: this.touchBackContextKey() };
        mediaLongPressTimer = window.setTimeout(() => {
          mediaLongPressTimer = null;
          if (!element.isConnected || !mediaLongPressStart
              || mediaLongPressStart.context !== this.touchBackContextKey()
              || mediaLongPressStart.folder !== element.dataset.mediaMenuFolder
              || mediaLongPressStart.pair !== element.dataset.mediaMenuPair) return;
          mediaLongPressOpened = true;
          this.openMediaContextMenu(element, touch.clientX, touch.clientY);
        }, 550);
      }, { capture: true, passive: true });
      this.listenLifecycle(document, "touchmove", event => {
        if (!mediaLongPressStart) return;
        const touch = event.touches[0];
        if (event.touches.length !== 1 || touch.identifier !== mediaLongPressStart.id
            || Math.hypot(touch.clientX - mediaLongPressStart.x, touch.clientY - mediaLongPressStart.y) > 10) this.cancelMediaLongPress();
      }, { capture: true, passive: true });
      // Pointer movement can arrive even when no intermediate touchmove does.
      // It only cancels the hold timer; touch handlers retain gesture ownership.
      this.listenLifecycle(document, "pointermove", event => {
        if (event.pointerType === "touch" && mediaLongPressStart
            && Math.hypot(event.clientX - mediaLongPressStart.x, event.clientY - mediaLongPressStart.y) > 10) this.cancelMediaLongPress();
      }, { capture: true, passive: true });
      this.listenLifecycle(document, "pointercancel", event => {
        if (event.pointerType === "touch") this.cancelMediaLongPress();
      }, { capture: true, passive: true });
      this.listenLifecycle(document, "touchend", event => {
        this.cancelMediaLongPress();
        if (mediaLongPressOpened) {
          this.touchBackClickUntil = Date.now() + 450;
          if (event.cancelable) event.preventDefault();
          mediaLongPressOpened = false;
        }
      }, { capture: true, passive: false });
      this.listenLifecycle(document, "touchcancel", () => this.cancelMediaLongPress(), { capture: true, passive: true });
      this.listenLifecycle(document, "scroll", () => this.cancelMediaLongPress(), { capture: true, passive: true });
      const dismissMovedMenu = () => {
        if (this.mediaContextMenu.open) this.closeMediaContextMenu();
      };
      this.listenLifecycle(window.visualViewport, "resize", dismissMovedMenu, { passive: true });
      this.listenLifecycle(window.visualViewport, "scroll", dismissMovedMenu, { passive: true });
    },

    cancelMediaLongPress() {
      if (mediaLongPressTimer !== null) window.clearTimeout(mediaLongPressTimer);
      mediaLongPressTimer = null;
      mediaLongPressStart = null;
    },

    openMediaContextMenu(element, x, y) {
      if (!this.compactViewport || !element?.dataset.mediaMenuFolder) return;
      this.cancelMediaLongPress();
      this.cancelTouchBack();
      this.cancelVideoFeedGesture();
      const request = ++mediaMenuOpenRequest;
      sourcePreviewRequestToken += 1;
      if (this.currentFullscreenElement()) {
        const context = this.touchBackContextKey();
        const folderName = element.dataset.mediaMenuFolder;
        const pairIndex = element.dataset.mediaMenuPair;
        return this.exitFullscreenForOverlay().then(() => {
          if (request !== mediaMenuOpenRequest || context !== this.touchBackContextKey()
              || !element.isConnected || element.dataset.mediaMenuFolder !== folderName
              || element.dataset.mediaMenuPair !== pairIndex) return;
          this.openMediaContextMenu(element, x, y);
        }, () => {
          if (request === mediaMenuOpenRequest && context === this.touchBackContextKey() && this.videoNote.open) {
            this.videoNote.error = "无法退出全屏，请先退出全屏再打开内容操作。";
          }
        });
      }
      this.touchBackClickUntil = Date.now() + 800;
      mediaMenuAnchor = element;
      const rect = element.getBoundingClientRect();
      this.cancelDeleteViewerPair();
      this.cancelTrashCurrentFolder();
      this.mediaContextMenu = { open: true, positioned: false, confirming: "", folderName: element.dataset.mediaMenuFolder,
        pairIndex: Number(element.dataset.mediaMenuPair) || null,
        x: Number.isFinite(x) ? x : rect.left + 16,
        y: Number.isFinite(y) ? y : rect.top + 16 };
      const menu = this.mediaContextMenu;
      // x-show becomes measurable on its display frame. Keep the panel hidden
      // until its actual wrapped size has been fitted inside the visible viewport.
      this.$nextTick(() => window.requestAnimationFrame(() => {
        if (this.mediaContextMenu !== menu || !menu.open) return;
        if (!element.isConnected || element.dataset.mediaMenuFolder !== menu.folderName
            || (Number(element.dataset.mediaMenuPair) || null) !== menu.pairIndex) {
          this.closeMediaContextMenu();
          return;
        }
        this.positionMediaContextMenu();
        this.$nextTick(() => {
          if (this.mediaContextMenu === menu && menu.open && menu.positioned) {
            this.$refs.mediaContextDelete?.focus({ preventScroll: true });
          }
        });
      }));
    },

    positionMediaContextMenu() {
      const panel = this.$refs.mediaContextPanel;
      if (!this.mediaContextMenu.open || !panel) return;
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft || 0;
      const top = viewport?.offsetTop || 0;
      const width = viewport?.width || document.documentElement.clientWidth || window.innerWidth;
      const height = viewport?.height || window.innerHeight;
      panel.style.maxWidth = `${Math.max(0, width - 24)}px`;
      panel.style.maxHeight = `${Math.max(0, height - 24)}px`;
      const size = panel.getBoundingClientRect();
      this.mediaContextMenu.x = Math.max(left + 12, Math.min(this.mediaContextMenu.x, left + width - size.width - 12));
      this.mediaContextMenu.y = Math.max(top + 12, Math.min(this.mediaContextMenu.y, top + height - size.height - 12));
      this.mediaContextMenu.positioned = true;
    },

    closeMediaContextMenu() {
      mediaMenuOpenRequest += 1;
      this.cancelMediaLongPress();
      this.mediaContextMenu.open = false;
      this.mediaContextMenu.positioned = false;
      this.mediaContextMenu.confirming = "";
      mediaMenuAnchor = null;
    },

    cancelMediaContextDelete() {
      if (!this.mediaContextMenu.confirming) return this.closeMediaContextMenu();
      this.mediaContextMenu.confirming = "";
      this.$refs.mediaContextDelete?.focus({ preventScroll: true });
    },

    mediaContextFolder() {
      const name = this.mediaContextMenu.folderName;
      if (mediaMenuAnchor?.matches?.(".recent-update-card")) {
        for (const group of this.recentUpdates.groups || []) {
          const item = group.items?.find(card => card.folder_name === name);
          if (item) return item;
        }
        return null;
      }
      if (this.videoNote.open && this.videoNote.folder?.folder_name === name) return this.videoNote.folder;
      if (this.detail.open && this.detail.folder?.folder_name === name) return this.detail.folder;
      return this.galleryFolderCard(name);
    },

    mediaContextDeleteLabel() {
      const { open, folderName, pairIndex } = this.mediaContextMenu;
      if (!open) return "";
      if (!pairIndex) return this.folderTrashLabel(this.mediaContextFolder());
      return this.linkedForFolder(folderName) ? "这组图片移入 Immich 回收站" : "永久删除这组图片";
    },

    chooseMediaContextDelete() {
      const menu = this.mediaContextMenu;
      const { folderName, pairIndex } = menu;
      const element = mediaMenuAnchor;
      // A virtualized card may have disappeared or been reused while the menu was open.
      if (!menu.open || !element?.isConnected || element.dataset.mediaMenuFolder !== folderName
          || (Number(element.dataset.mediaMenuPair) || null) !== pairIndex) return this.closeMediaContextMenu();
      const card = this.mediaContextFolder();
      if (!card || card.archive_state === "archiving" || this.deletedFolders[folderName] || this.stagedTrash.has(folderName)
          || (this.videoNote.open && (this.videoNote.loading || this.videoFeed.busy || this.videoFeedAnimating))) {
        return this.closeMediaContextMenu();
      }
      if (pairIndex && element.matches?.(".detail-card") && this.detail.open
          && this.detail.folder?.folder_name === folderName) {
        const pair = this.detail.pairs.find(entry => Number(entry.pair_index) === pairIndex);
        this.closeMediaContextMenu();
        return this.trashDetailPair(pair, element);
      }
      if (!pairIndex && this.trashCardSource(folderName)) {
        this.closeMediaContextMenu();
        return this.trashFolderCard(folderName, card, element);
      }
      // Actions without an undo card still require explicit confirmation.
      const action = this.mediaContextDeleteLabel();
      if (menu.confirming !== action) {
        menu.confirming = action;
        return;
      }
      this.closeMediaContextMenu();
      if (pairIndex) {
        this.askDeletePair(folderName, pairIndex);
        return this.confirmDeletePair(folderName, pairIndex);
      }
      this.askTrashFolder(folderName);
      return this.trashFolderCard(folderName, card);
    },

    layerMotionEngine() {
      return typeof window !== "undefined" ? window.galleryLayerMotion : null;
    },

    layerMotionElements(key) {
      const selectors = {
        detail: [".detail-shell", '[data-modal-layer="detail"]'],
        viewer: [".viewer-shell", '[data-modal-layer="viewer"]'],
        video: [".xhs-video-shell", '[data-modal-layer="video-note"]'],
        source: [".source-preview-shell", '[data-modal-layer="source"]'],
        task: [".inspector-shell", '[data-modal-layer="task"]'],
      };
      const pair = selectors[key];
      return pair ? { element: document.querySelector(pair[0]), backdrop: document.querySelector(pair[1]) } : {};
    },

    visibleMotionSource(selector, matches, preferred = null) {
      const width = window.innerWidth || document.documentElement?.clientWidth || 0;
      const height = window.innerHeight || document.documentElement?.clientHeight || 0;
      const visible = element => {
        if (!matches(element) || element.isConnected === false) return false;
        const rect = element.getBoundingClientRect?.();
        if (!rect || rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0
            || (width && rect.left >= width) || (height && rect.top >= height)) return false;
        const style = window.getComputedStyle?.(element);
        return style?.visibility !== "hidden" && style?.display !== "none";
      };
      if (preferred && visible(preferred)) return preferred;
      for (const element of document.querySelectorAll?.(selector) || []) {
        if (element !== preferred && visible(element)) return element;
      }
      return null;
    },

    folderMotionSource(folderName, preferred = null) {
      if (!folderName || this.deletedFolders[folderName]) return null;
      return this.visibleMotionSource("[data-motion-folder]", element => element.dataset.motionFolder === folderName, preferred);
    },

    viewerMotionSource(entry) {
      const folderName = entry?.folder?.folder_name;
      const pairIndex = entry?.pair?.pair_index;
      if (!folderName || !pairIndex || this.isGalleryItemDeleted({ folder_name: folderName, pair_index: pairIndex })) return null;
      if (this.viewerSource === "detail") {
        if (!this.detail.open || this.detailClosing || this.detail.folder?.folder_name !== folderName) return null;
        const card = this.visibleMotionSource("[data-detail-key]", element => element.dataset.detailKey === `${folderName}::${pairIndex}`);
        return card?.querySelector(".detail-thumb") || card;
      }
      return this.visibleMotionSource("[data-gallery-key]", element => element.dataset.galleryKey === this.viewerEntryKey(entry));
    },

    rememberFolderMotionOrigin(key, folderName, trigger = null) {
      const motion = this.layerMotionEngine();
      if (!motion) return;
      const control = trigger?.currentTarget || trigger;
      const source = this.folderMotionSource(folderName, control?.closest?.("[data-motion-folder]"));
      layerMotionOrigins.set(key, motion.capture(source, {
        resolve: () => {
          const currentFolder = (key === "video" ? this.videoNote.folder : this.detail.folder)?.folder_name || folderName;
          if (source && currentFolder === folderName) {
            return source.dataset.motionFolder === currentFolder && !this.deletedFolders[currentFolder] ? source : null;
          }
          return this.folderMotionSource(currentFolder);
        },
      }));
    },

    rememberViewerMotionOrigin(entry) {
      const motion = this.layerMotionEngine();
      if (!motion) return;
      layerMotionOrigins.set("viewer", motion.capture(this.viewerMotionSource(entry), {
        resolve: () => this.viewerMotionSource(this.viewer.pair ? this.viewer : entry),
      }));
    },

    rememberControlMotionOrigin(key, trigger = null) {
      const motion = this.layerMotionEngine();
      if (!motion) return;
      const control = trigger?.currentTarget || trigger;
      const source = control?.matches?.('button, a[href], input, [role="button"]') ? control : null;
      layerMotionOrigins.set(key, motion.capture(source));
    },

    motionLayerState(key) {
      return this[{ video: "videoNote", source: "sourcePreview", task: "taskInspector" }[key] || key];
    },

    prepareLayerEntrance(key) {
      const generation = (layerMotionGenerations[key] || 0) + 1;
      layerMotionGenerations[key] = generation;
      this.layerMotionPending[key] = !!this.layerMotionEngine();
      return generation;
    },

    enterGalleryLayer(key, generation) {
      if (!generation || !this.layerMotionEngine()) return;
      const enter = () => {
        if (layerMotionGenerations[key] !== generation) return;
        const state = this.motionLayerState(key);
        if (!state?.open) { this.layerMotionPending[key] = false; return; }
        const motion = this.layerMotionEngine();
        try {
          Promise.resolve(motion.enter({ key, ...this.layerMotionElements(key), origin: layerMotionOrigins.get(key) })).catch(() => {});
        } catch (_) {
          motion.cancel(key);
        } finally {
          this.layerMotionPending[key] = false;
          // Alpine drains nested nextTick callbacks in the same turn. Wait for
          // its promise so the visibility binding has flushed before focusing.
          this.$nextTick().then(() => {
            if (layerMotionGenerations[key] === generation && this.motionLayerState(key)?.open) {
              this.syncModalAccessibility();
            }
          });
        }
      };
      this.$nextTick(() => {
        // Alpine's x-show makes the surface visible in its own animation frame.
        // Keep the pending guard until that frame has mounted a measurable shell.
        if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(enter);
        else enter();
      });
    },

    prepareLayerExit(key) {
      const generation = (layerMotionGenerations[key] || 0) + 1;
      layerMotionGenerations[key] = generation;
      this.layerMotionPending[key] = false;
      return generation;
    },

    finishGalleryLayer(key, generation, finalize, skipAnimation = false) {
      const motion = this.layerMotionEngine();
      const finish = () => {
        if (layerMotionGenerations[key] !== generation) return;
        const state = this.motionLayerState(key);
        if (state?.open) return;
        finalize();
      };
      if (skipAnimation) { motion?.cancel(key); finish(); return true; }
      if (!motion) return false;
      try {
        Promise.resolve(motion.exit({ key, ...this.layerMotionElements(key), origin: layerMotionOrigins.get(key) }))
          .then(completed => { if (completed) finish(); }, finish);
      } catch (_) {
        motion.cancel(key);
        finish();
      }
      return true;
    },

    closeGalleryLayers() {
      this.closeMediaContextMenu();
      this.closeVideoNote(true);
      this.closeViewer(true);
      this.closeDetail(true);
    },

    scrollViewTop() {
      if (this.currentView !== 'settings') {
        settingsGroupToken += 1;
        settingsGroupAnimation?.cancel();
        settingsGroupAnimation = null;
      }
      this.navigationView = this.currentView;
      const workspace = document.querySelector(".workspace");
      if (workspace) {
        workspace.scrollTop = 0;
      }
      this.resetGalleryWindowToTop();
      window.scrollTo({ top: 0, behavior: "instant" });
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
      this.updateHeaderState(0);
      this.scheduleFixedLayoutMetrics();
    },

    resetGalleryWindowToTop() {
      gridAtEnd = false;
      pendingGridResize = null;
      const token = ++galleryWindowShiftToken;
      this.galleryWindowShiftLock = false;
      if (this.galleryWindowShiftRaf) {
        window.cancelAnimationFrame(this.galleryWindowShiftRaf);
        this.galleryWindowShiftRaf = null;
      }
      const items = this.gallery.items || [];
      const nextEnd = Math.min(items.length, this.galleryWindowSize());
      const needsReset = (this.galleryRenderStart || 0) > 0 || (this.galleryRenderEnd || 0) > nextEnd;
      if (!needsReset) {
        return;
      }
      document.querySelectorAll(".gallery-item-card").forEach((card) => this.stopHoverPreviewByCard(card));
      this.galleryTopPixels = null;
      this.galleryRenderStart = 0;
      this.galleryRenderEnd = nextEnd;
      this.$nextTick(() => {
        if (token !== galleryWindowShiftToken || this.currentView !== "gallery") return;
        this.observeGalleryLoadSentinel();
      });
    },

    updateDetailHeader(event) {
      const scrollTop = Number(event?.target?.scrollTop || 0);
      if (scrollTop > 160) this.detailHeaderCompact = true;
      else if (scrollTop < 100) this.detailHeaderCompact = false;
    },

    scrollDetailTop() {
      this.detailHeaderCompact = false;
      const detailShell = this.$refs?.detailShell || document.querySelector(".detail-shell");
      if (!detailShell) {
        return;
      }
      detailShell.scrollTop = 0;
      if (typeof detailShell.scrollTo === "function") {
        detailShell.scrollTo({ top: 0, behavior: "auto" });
      }
    },

    measureGalleryMinHeight() {
      const element = document.querySelector(".gallery-main");
      if (!element) {
        return 0;
      }
      return Math.max(0, Math.ceil(element.getBoundingClientRect().height || 0));
    },

    lockGalleryMinHeight() {
      const measured = this.measureGalleryMinHeight();
      if (measured > 0) {
        this.galleryMinHeight = measured;
      }
    },

    releaseGalleryMinHeight() {
      const token = this.galleryRenderToken;
      window.setTimeout(() => {
        if (token !== this.galleryRenderToken) return;
        if (this.galleryLoading || this.galleryBatchQueue.length) {
          this.releaseGalleryMinHeight();
          return;
        }
        this.galleryMinHeight = 0;
      }, 120);
    },

    galleryMainStyle() {
      return this.galleryMinHeight > 0 ? `min-height: ${this.galleryMinHeight}px;` : "";
    },

    async loadPanel(key, url, apply) {
      if (appDestroyed) return;
      const token = panelRequestTokens[key] = (panelRequestTokens[key] || 0) + 1;
      panelFetchControllers.get(key)?.abort();
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      panelFetchControllers.set(key, controller);
      this.panelLoading = { ...this.panelLoading, [key]: true };
      this.panelErrors = { ...this.panelErrors, [key]: '' };
      try {
        const payload = await this.api(url, { signal: controller?.signal });
        if (panelRequestTokens[key] !== token || appDestroyed) return;
        apply(payload);
        this.panelLoaded = { ...this.panelLoaded, [key]: true };
        return true;
      } catch (error) {
        if (panelRequestTokens[key] !== token || appDestroyed || error.name === "AbortError") return;
        if (panelRequestTokens[key] === token) {
          this.panelErrors = { ...this.panelErrors, [key]: error.message || '加载失败，请重试' };
        }
        throw error;
      } finally {
        if (panelRequestTokens[key] === token) {
          panelFetchControllers.delete(key);
          this.panelLoading = { ...this.panelLoading, [key]: false };
        }
      }
    },

    panelEmptyReady(key) {
      // An already loaded empty result is cached content too; keep it during refresh.
      return !!this.panelLoaded[key] && !this.panelErrors[key];
    },

    cancelInactiveViewReads() {
      if (this.currentView !== "duplicates") this.cancelDuplicateConfirmations();
      if (this.currentView !== "gallery") this.cancelGalleryRead();
      if (this.currentView !== "recent-updates") this.cancelRecentUpdatesRead();
      if (this.currentView !== "settings") {
        settingsReadToken += 1;
        settingsAuxController?.abort();
        settingsAuxController = null;
      }
      const visible = {
        review: ["review"], tasks: ["tasks", "settings"], trash: ["trash"], immichTrash: ["immichTrash"],
        logs: ["logs"], settings: ["settings"], siteLogs: ["subscriptions"],
      };
      for (const [key, controller] of panelFetchControllers) {
        if (!visible[key] || visible[key].includes(this.currentView)) continue;
        panelRequestTokens[key] = (panelRequestTokens[key] || 0) + 1;
        controller?.abort();
        panelFetchControllers.delete(key);
        this.panelLoading = { ...this.panelLoading, [key]: false };
      }
    },

    async api(url, options = {}) {
      const { silent = false, timeoutMs = (options.method || "GET").toUpperCase() === "GET" ? 30000 : 0, ...requestOptions } = options;
      // A confirmed delete must survive pagehide. Do not put keepalive delivery
      // requests in the set of cancellable reads that destroy() aborts.
      const controller = !requestOptions.keepalive && typeof AbortController === "function" ? new AbortController() : null;
      const callerSignal = requestOptions.signal;
      const cancel = () => controller?.abort();
      if (controller) {
        activeApiRequests.add(controller);
        if (callerSignal?.aborted || appDestroyed) controller.abort();
        else callerSignal?.addEventListener("abort", cancel, { once: true });
      }
      let timedOut = false;
      const timeout = controller && timeoutMs > 0 ? window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs) : null;
      try {
        const response = await fetch(url, {
          ...requestOptions,
          headers: { "Content-Type": "application/json", ...(requestOptions.headers || {}) },
          signal: controller?.signal || callerSignal,
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          if (payload.maintenance && !silent) window.location.reload();
          const error = new Error(payload.detail || payload.message || "请求失败");
          error.httpStatus = response.status;
          error.randomFeedExpired = !!payload.random_feed_expired;
          if (!silent) this.notify("error", "请求失败", error.message);
          throw error;
        }
        return await response.json();
      } catch (error) {
        if (timedOut) throw new Error("读取超时，请重试");
        throw error;
      } finally {
        if (timeout !== null) window.clearTimeout(timeout);
        callerSignal?.removeEventListener?.("abort", cancel);
        if (controller) activeApiRequests.delete(controller);
      }
    },

    setImmediateTaskFeedback(message, extras = {}) {
      this.pullStatus = {
        ...this.pullStatus,
        ...extras,
        message,
      };
    },

    setImmediateSiteTaskFeedback(message, extras = {}) {
      this.siteStatus = {
        ...this.siteStatus,
        ...extras,
        message,
      };
    },

    notify(tone, title, message) {
      if (this.toastTimer) {
        window.clearTimeout(this.toastTimer);
      }
      this.toast = { open: true, tone, title, message };
      this.toastTimer = window.setTimeout(() => {
        this.toast.open = false;
      }, 2600);
    },

    fadeLoadedImage(event) {
      const image = event?.target;
      if (!image || !image.classList) {
        return;
      }
      // A load event is not an instruction to hide an already visible image again.
      if (!image.classList.contains("image-loaded")) image.classList.add("image-loaded");
    },

    fadeDetailPreviewImage(event) {
      const image = event?.target;
      if (!image || !image.classList || image.classList.contains("image-loaded")) {
        return;
      }
      image.classList.add("image-loaded");
    },

    closeToast() {
      if (this.toastTimer) {
        window.clearTimeout(this.toastTimer);
      }
      this.toast.open = false;
    },

    handleSpaceBack(event) {
      if (!(event.code === "Space" || event.key === " " || event.key === "Spacebar")
          || event.defaultPrevented || event.isComposing || event.keyCode === 229
          || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
      const target = event.target;
      if (target?.isContentEditable || target?.closest?.('input, textarea, select, iframe, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"], [role="slider"]')) return false;
      event.preventDefault();
      // A held key must not dismiss several layers or trigger a focused button on keyup.
      if (!event.repeat) this.navigateTouchBack({ keyboard: true });
      return true;
    },

    handleKeydown(event) {
      // Holding Enter must not advance through multiple steps on a persistent button.
      if (event.repeat && event.key === "Enter" && event.target?.closest?.("button")) {
        event.preventDefault();
        return;
      }
      if (this.handleSpaceBack(event)) return;
      this.trapModalTab(event);
      if (event.key === "Escape") {
        this.handleEscape();
        return;
      }
      if (this.videoNote.open && this.videoFeed.active && !event.target?.closest?.('input, textarea, select')) {
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          this.stepVideoFeed(event.key === 'ArrowDown' ? 1 : -1);
          return;
        }
      }
      if (!this.viewer.open) {
        return;
      }
      if (event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) event.preventDefault();
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        // Coalesce key auto-repeat only. Distinct clicks and key presses are
        // deliberate navigation and should supersede even a very recent frame.
        const now = Date.now();
        if (event.repeat && now < this.viewerNavigationLockedUntil) return;
        this.viewerNavigationLockedUntil = now + 80;
        if (event.key === "ArrowUp") this.showPreviousPair(); else this.showNextPair();
      }
      if (event.key === "ArrowRight" && !event.repeat) this.closeViewer();
      if (event.key === "ArrowLeft") this.revealViewerToolbar();
    },

    handleEscape() {
      if (this.mediaContextMenu.open) {
        this.cancelMediaContextDelete();
        return;
      }
      if (this.deletePairConfirmStep) {
        this.cancelDeleteViewerPair();
        return;
      }
      if (this.pendingTrashFolder) {
        this.cancelTrashCurrentFolder();
        return;
      }
      if (this.currentFullscreenElement()) {
        this.exitCurrentFullscreen();
        return;
      }
      if (this.viewer.open || this.viewerPendingEntry) {
        this.closeViewer();
        return;
      }
      if (this.sourcePreview.open) {
        this.closeSourcePreview();
        return;
      }
      if (this.videoNote.open) {
        this.closeVideoNote();
        return;
      }
      if (this.resetSubscriptionIconsConfirmStep || this.resetSiteIconsConfirmStep || this.resetXhsIconsConfirmStep) {
        this.resetSubscriptionIconsConfirmStep = 0;
        this.resetSiteIconsConfirmStep = 0;
        this.resetXhsIconsConfirmStep = 0;
        return;
      }
      if (this.taskInspector.open) {
        this.closeTaskInspector();
        return;
      }
      if (this.detail.open) {
        this.closeDetail();
        return;
      }
      if (this.sidebarDrawerOpen) {
        this.closeSidebarDrawer();
        return;
      }
      if (this.duplicateTrashTarget || this.duplicateCleanupConfirmSignature || this.duplicateIgnoreConfirmSignature
          || Object.keys(this.duplicateKeepSelections).length) {
        this.cancelDuplicateConfirmations();
        return;
      }
      if (this.currentView === "subscriptions") this.cancelSubscriptionConfirmations();
      if (this.currentView === "settings") this.cancelSettingsConfirmations();
      if (this.currentView === "logs") this.cancelClearFilterLogs();
      if (this.currentView === "tasks") this.cancelTaskConfirmations();
      if (this.currentView === "trash") this.cancelRestoreTrash();
      this.closeToast();
    },

    currentSectionLabel() {
      if (this.currentView === "recent-updates") return "Smart Album";
      if (this.currentView === "duplicates") return "Duplicates";
      if (this.currentView === "review") return "Review";
      if (this.currentView === "logs") return "Filter Log";
      if (this.currentView === "tasks") return "Task Queue";
      if (this.currentView === "trash") return "Trash";
      if (this.currentView === "immichTrash") return "Immich";
      if (this.currentView === "settings") return "Settings";
      if (this.currentView === "subscriptions") return "Subscriptions";
      const subscription = this.activeSelectedSubscription();
      if (subscription) return subscription.is_site ? "Site Subscription" : "UP Subscription";
      return "Library";
    },

    currentSectionTitle() {
      if (this.currentView === "recent-updates") return "最近更新";
      if (this.currentView === "duplicates") return "重复内容";
      if (this.currentView === "review") return "待审核动态";
      if (this.currentView === "logs") return "过滤日志";
      if (this.currentView === "tasks") return "任务队列";
      if (this.currentView === "trash") return "内容垃圾桶";
      if (this.currentView === "immichTrash") return "Immich 回收站";
      if (this.currentView === "settings") return "设置";
      if (this.currentView === "subscriptions") return "订阅管理";
      const subscription = this.activeSelectedSubscription();
      if (subscription) return subscription.uname || subscription.name || subscription.uid;
      if (this.searchActive()) return this.searchQuery ? `搜索：${this.searchQuery}` : "搜索";
      if (this.currentView === "gallery" && this.sourceKind === "up") return "UP 订阅";
      if (this.currentView === "gallery" && this.sourceKind === "site") return "站点订阅";
      if (this.currentView === "gallery" && this.sourceKind === "xhs") return "小红书";
      return this.activeCategory().label;
    },

    currentSectionHeadline() {
      if (this.currentView === "immichTrash") return `跟随 Immich 保留 ${this.immichCache.days || '—'} 天`;
      if (this.currentView === "recent-updates") return "按 B 站拉取、站点同步与小红书同步回看刚刚加入图库的动态";
      if (this.currentView === "duplicates") return "把相似图片贴文放在一起集中处理";
      if (this.currentView === "review") return "把推广动态拦在相簿之前";
      if (this.currentView === "logs") return "知道每一条动态为什么被筛出去";
      if (this.currentView === "settings") return "同步、账号权限与过滤策略";
      if (this.currentView === "subscriptions") return "统一管理 UP 主、站点与小红书订阅";
      const subscription = this.activeSelectedSubscription();
      if (subscription) return `只浏览 ${subscription.uname || subscription.name || subscription.uid} 的内容`;
      if (this.searchActive()) return this.searchPlaceholder();
      return `${this.activeCategory().label}，按更像系统相册的方式浏览`;
    },

    activeCategory() {
      return this.navItems.find((item) => item.key === this.category) || this.navItems[0];
    },

    activeSelectedSubscription() {
      if (this.currentView !== "gallery" || this.selectedSubscriptionUids.length !== 1) {
        return null;
      }
      const uid = String(this.selectedSubscriptionUids[0]);
      return (this.subscriptions || []).find((item) => String(item.uid) === uid) || {
        uid,
        uname: uid,
        is_site: uid.startsWith("site:"),
      };
    },

    showGallerySourceKindSwitch() {
      // 搜索时同样展示来源页签：搜索请求会带上当前 sourceKind（动态/站点/小红书），
      // 页签一旦隐藏就无法切换，用户会遇到“结果被悄悄过滤掉”却无从排查的情况。
      if (this.currentView === "recent-updates") {
        // 最近更新的请求同样携带当前 sourceKind（按任务类型过滤 B站拉取/站点同步/小红书同步），
        // 与全部项目、搜索保持一致：页签必须常驻，可随手切换来源。
        return true;
      }
      return this.currentView === "gallery" && this.selectedSubscriptionUids.length === 0;
    },

    compactStats() {
      const counts = this.meta.counts || {};
      return [
        {
          label: "动态总数",
          value: counts.all || 0,
        },
        {
          label: "Live Photo",
          value: counts.livephoto || 0,
        },
        {
          label: "收藏",
          value: counts.favorites || 0,
        },
        {
          label: "待审核",
          value: this.sidebarCounts.review ?? (this.reviewItems.length || 0),
        },
      ];
    },

    searchSignature() {
      return JSON.stringify([this.searchQuery, this.effectiveSearchMode(), this.sourceKind, [...this.selectedSubscriptionUids].sort(),
        this.galleryViewMode, this.currentGallerySort(), this.timeFilterApplied.startMonth, this.timeFilterApplied.endMonth]);
    },

    searchResultText() {
      if (this.searchError) return this.searchError;
      if (this.galleryLoading || this.searchResultSignature !== this.searchSignature()) return "正在搜索…";
      const count = this.searchResultCount ?? 0;
      const unit = this.galleryViewMode === "pair" ? "组图片" : "条动态";
      const limits = [];
      const sourceLimited = this.sourceKind !== "all" && !this.selectedSubscriptionUids.length;
      if (sourceLimited) {
        const option = this.sourceKindOptions.find((item) => item.key === this.sourceKind);
        limits.push(`来源限定「${option?.label || this.sourceKind}」`);
      }
      if (this.timeFilterActive()) {
        limits.push(`时间限定「${this.timeFilterSummary()}」`);
      }
      if (!count && limits.length) {
        const tips = [];
        if (sourceLimited) tips.push("切换到「全部来源」");
        if (this.timeFilterActive()) tips.push("清空时间范围");
        limits.push(`试试${tips.join("或")}`);
      }
      if (this.effectiveSearchMode() !== "text" && this.gallery.smart_search?.message) limits.push(this.gallery.smart_search.message);
      return [`找到 ${count} ${unit}`, ...limits].join(" · ");
    },

    cardDateFormats(value) {
      const date = this.parseDateValue(value);
      if (!date) return ["未知时间", "未知时间", "未知时间", "未知"];
      const year = String(date.getFullYear()).padStart(4, "0");
      const month = String(date.getMonth() + 1).padStart(2, "0");
      const day = String(date.getDate()).padStart(2, "0");
      const hour = String(date.getHours()).padStart(2, "0");
      const minute = String(date.getMinutes()).padStart(2, "0");
      return [`${year}-${month}-${day} ${hour}:${minute}`, `${year}-${month}-${day}`,
        `${year.slice(-2)}-${month}-${day}`, `${year.slice(-2)}-${month}`];
    },

    displayDate(value, dateOnly = false) {
      const date = this.parseDateValue(value);
      if (!date) return "暂无记录";
      return (dateOnly || /00:00:00(?:[+Z]|$)/.test(String(value)) ? dayFormat : minuteFormat).format(date);
    },

    futureDate(value) {
      const date = this.parseDateValue(value);
      return !!date && date.getTime() > Date.now() + 86400000;
    },

    taskStatusText(value) {
      return ({success: "已完成", partial: "部分完成", failed: "失败", running: "未结束记录", cancelled: "已取消", paused: "已暂停", queued: "等待中"})[value] || value;
    },

    taskDuration(item) {
      const start = this.parseDateValue(item.created_at);
      const end = this.parseDateValue(item.finished_at);
      if (!start || !end) return "";
      const seconds = Math.max(0, Math.round((end - start) / 1000));
      return seconds < 60 ? `耗时 ${seconds} 秒` : `耗时 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
    },

    viewerPositionText() {
      const sequence = this.resolvedViewerSequence();
      // The displayed frame may still be the previous one during a swipe.
      const index = this.viewerSequenceIndexForKey(this.currentViewerEntryKey(), sequence);
      return `${Math.max(0, index) + 1} / ${sequence.length}`;
    },

    settingsFingerprint() {
      const {auth, intranet_config_error, ...values} = this.settings || {};
      return JSON.stringify([values, this.keywordText]);
    },

    settingsSaveLabel(status = false) {
      if (!this.lazyLoaded.settings) return this.panelErrors.settings ? "加载失败" : "加载中…";
      if (this.settingsSaving) return "保存中…";
      if (!this.settingsDirty() && !this.hasLocalInterfacePreferences) return "已保存";
      return status ? "未保存" : "保存";
    },

    settingsDirty() {
      return !!this.settingsBaseline && this.settingsFingerprint() !== this.settingsBaseline;
    },

    syncModalAccessibility() {
      const layer = this.topOverlayLayer(false) || (this.compactViewport && this.sidebarDrawerOpen ? "sidebar" : "");
      const name = layer === "fullscreen"
        ? this.currentFullscreenElement()?.closest?.("[data-modal-layer]")?.dataset.modalLayer || ""
        : layer;
      const active = name === "sidebar" ? document.querySelector(".sidebar")
        : name ? document.querySelector(`[data-modal-layer="${name}"]`) : null;
      const stack = this.modalFocusStack;
      let restore = null;
      if (stack.length && stack[stack.length - 1].element !== active) {
        const index = stack.findIndex((entry) => entry.element === active);
        if (index >= 0 || !active) {
          while (stack.length > Math.max(0, index + 1)) restore = stack.pop().opener;
        } else {
          stack.push({element: active, opener: document.activeElement});
        }
      } else if (active && !stack.length) {
        stack.push({element: active, opener: document.activeElement});
      }
      document.querySelectorAll("[data-modal-layer]").forEach((element) => {
        element.inert = element !== active;
        element.setAttribute("aria-modal", element === active ? "true" : "false");
      });
      const shell = document.querySelector(".shell");
      // Dialogs live inside .shell; making their ancestor inert disables the active dialog too.
      if (shell) {
        shell.inert = false;
        const main = shell.querySelector(":scope > main");
        if (main) main.inert = !!active && !main.contains(active);
        const sidebar = shell.querySelector(":scope > .sidebar");
        if (sidebar) sidebar.inert = (!!active && active !== sidebar) || (this.compactViewport && !this.sidebarDrawerOpen);
      }
      if (restore?.isConnected && !restore.closest("[inert]")) restore.focus({preventScroll: true});
      else if (restore && !active) document.querySelector('.sidebar-link.active')?.focus({preventScroll: true});
      if (active && !active.contains(document.activeElement)) {
        (name === 'sidebar' || name === 'viewer' ? active
          : active.querySelector('[data-modal-close]') || active).focus({preventScroll: true});
      }
    },

    trapModalTab(event) {
      if (event.key !== "Tab") return;
      const active = this.modalFocusStack[this.modalFocusStack.length - 1]?.element;
      if (!active) return;
      const elements = [...active.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]')]
        .filter((element) => !element.disabled && !element.closest("[inert]") && element.getClientRects().length
          && window.getComputedStyle(element).visibility !== 'hidden');
      const first = elements[0] || active;
      const last = elements[elements.length - 1] || active;
      if (!elements.includes(document.activeElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    },

    searchActive() {
      return this.currentView === "gallery" && this.category === "search";
    },

    effectiveSearchMode() {
      return this.immichCache.configured ? this.searchMode : "text";
    },

    searchPlaceholder() {
      switch (this.effectiveSearchMode()) {
        case "hybrid": return "搜索文字或描述画面";
        case "smart": return "描述画面，如海边的白猫";
        default: return "搜索标题、正文、订阅源或文件夹名";
      }
    },

    setSearchMode(mode) {
      if (mode === this.searchMode || !this.immichCache.configured) return;
      this.searchMode = mode;
      localStorage.setItem("gallery_search_mode", mode);
      this.searchOrderedSort = "relevance";
      this.searchRandom = false;
      // Re-run the submitted query without sending or discarding an unfinished draft.
      if (this.searchQuery) {
        this.closeGalleryLayers();
        this.scrollViewTop();
        this.refreshGalleryImmediately(true);
      }
    },

    applySearch(query = this.searchDraft) {
      if (!String(query || "").trim()) return this.clearSearch();
      this.cancelGalleryRead();
      this.searchDraft = String(query || "").trim();
      this.searchQuery = this.searchDraft;
      this.searchResultCount = null;
      this.galleryRequestId += 1;
      this.category = "search";
      this.selectedSubscriptionUids = [];
      this.closeGalleryLayers();
      this.scrollViewTop();
      localStorage.setItem("gallery_search_query", this.searchQuery);
      this.refreshGalleryImmediately(true);
    },

    clearSearch(animate = !!this.searchQuery || !!this.gallery.items.length) {
      return this.switchMediaList(() => this.resetSearchResults(), animate);
    },

    resetSearchResults() {
      this.cancelGalleryRead();
      this.searchDraft = "";
      this.searchQuery = "";
      this.searchResultCount = null;
      this.galleryRequestId += 1;
      this.galleryRenderToken += 1;
      this.galleryLoading = false;
      this.cancelGalleryBatchWork();
      localStorage.removeItem("gallery_search_query");
      this.category = "search";
      this.gallery = {
        ...this.gallery,
        items: [],
        total: 0,
        page: 1,
        total_pages: 1,
        view_mode: this.galleryViewMode,
      };
      this.gallerySkeletonCount = 0;
      this.displayedGalleryViewMode = this.galleryViewMode;
    },

    sidebarCount(key) {
      if (key === "search") {
        return this.searchActive() && this.searchQuery && this.searchResultSignature === this.searchSignature() ? (this.searchResultCount ?? "") : "";
      }
      if (key in (this.sidebarCounts || {})) {
        return this.sidebarCounts[key] || 0;
      }
      return this.meta.counts?.[key] || 0;
    },

    applySidebarCounts(payload) {
      const counts = payload?.counts || {};
      this.sidebarCounts = { ...this.sidebarCounts, ...counts };
      this.sidebarCountUpdatedAt = { ...this.sidebarCountUpdatedAt, ...(payload?.updated_at || {}) };
      this.meta = {
        ...this.meta,
        counts: {
          ...(this.meta.counts || {}),
          all: counts.all ?? this.meta.counts?.all ?? 0,
          favorites: counts.favorites ?? this.meta.counts?.favorites ?? 0,
          livephoto: counts.livephoto ?? this.meta.counts?.livephoto ?? 0,
          video: counts.video ?? this.meta.counts?.video ?? 0,
        },
      };
      if (counts.sites !== undefined) {
        this.siteStats = { ...this.siteStats, source_count: counts.sites };
      }
    },

    async loadSidebarCounts() {
      const payload = await this.api("/api/sidebar-counts");
      this.applySidebarCounts(payload);
    },

    async loadBootstrap() {
      if (appDestroyed) return;
      await Promise.allSettled([
        this.api("/api/settings").then(settings => {
          // The settings page may already have loaded and accepted edits while
          // another bootstrap request is still pending.
          if (this.lazyLoaded.settings || this.panelLoading.settings || this.settingsDirty()) return;
          this.settings = interfaceSettings(settings || {});
          this.savedGalleryDefaultRandom = settings?.gallery_default_random === true;
          this.settingsError = settings?.intranet_config_error || "";
        }),
        this.refreshStatus(),
        this.refreshMeta(),
        this.loadSubscriptions(),
      ]);
    },

    scheduleStatusRefresh() {
      if (this.statusRefreshTimer) {
        window.clearTimeout(this.statusRefreshTimer);
      }
      this.statusRefreshTimer = null;
      if (appDestroyed || document.hidden) return;
      const running = !!this.pullStatus?.running || !!this.siteStatus?.running || !!this.pullStatus?.queue?.length;
      const delay = running ? 3000 : 20000;
      this.statusRefreshTimer = window.setTimeout(async () => {
        this.statusRefreshTimer = null;
        try {
          await this.refreshStatus();
        } catch (_) {
          // The next poll retries; an unavailable background read must not
          // leave an unhandled rejection or stall navigation.
        } finally {
          this.scheduleStatusRefresh();
        }
      }, delay);
    },

    async refreshSidebarCounts(keys = null) {
      const payload = await this.api("/api/sidebar-counts/refresh", {
        method: "POST",
        body: JSON.stringify({ keys }),
      });
      this.applySidebarCounts(payload);
    },

    applyMutationSidebarCounts(result, fallbackKeys = null) {
      if (result?.sidebar_counts) {
        this.applySidebarCounts(result.sidebar_counts);
        return Promise.resolve();
      }
      return this.refreshSidebarCounts(fallbackKeys);
    },

    schedulePostMutationRefresh(result, fallbackKeys = null, extras = {}) {
      // A burst of deletes needs one fresh count read, not out-of-order snapshots
      // and a full set of background reads for every response.
      this.postMutationRefreshExtras = { ...this.postMutationRefreshExtras, ...extras };
      window.clearTimeout(this.postMutationRefreshTimer);
      this.postMutationRefreshTimer = window.setTimeout(() => {
        this.postMutationRefreshTimer = null;
        if (activeFolderMutations.size) {
          this.schedulePostMutationRefresh(null);
          return;
        }
        const extras = this.postMutationRefreshExtras;
        this.postMutationRefreshExtras = {};
        const tasks = [
          this.refreshMeta().catch(() => {}),
          this.refreshSidebarCounts().catch(() => {}),
        ];
        if (extras.trash || this.currentView === "trash") {
          tasks.push(this.refreshTrash().catch(() => {}));
        }
        if (this.immichCache.linked) tasks.push(this.refreshStatus().catch(() => {}));
        if (extras.tasks || this.currentView === "tasks") {
          tasks.push(this.refreshTasks().catch(() => {}));
        }
        if (extras.recentUpdates || this.currentView === "recent-updates") {
          tasks.push(this.refreshRecentUpdates().catch(() => {}));
        }
        if (this.currentView === "duplicates") {
          tasks.push(this.refreshDuplicates().catch(() => {}));
        }
        Promise.all(tasks).catch(() => {});
      }, 1200);
    },

    linkedForFolder(name) {
      if (!this.immichCache?.linked || !name) return false;
      const card = [this.detail.folder, this.viewer.folder, this.videoNote?.folder,
        this.detailCache[name]?.folder].find(item => item?.folder_name === name)
        || this.galleryFolderCard(name);
      return !card?.waiting;
    },

    async runFolderMutation(folderName, callback, linked = this.linkedForFolder(folderName)) {
      // Submit immediately. The server owns execution order. These sets only
      // protect optimistic edits from stale reads while receipts are in flight.
      const task = Symbol(folderName);
      activeFolderMutations.add(task);
      if (linked) linkedWrites.add(task);
      try {
        const result = await callback(linked);
        if (linked && result?.trash_revision) {
          linkedWriteGeneration += 1;
          // Only acknowledge the exact change already applied optimistically.
          // A gap means another client changed the trash and needs reconciliation.
          if (this.immichCache.linked && this.immichCache.trash_revision === result.previous_trash_revision) {
            this.immichCache.trash_revision = result.trash_revision;
            this.immichCache.trash_count = result.trash_count;
          }
        }
        return result;
      } finally {
        activeFolderMutations.delete(task);
        linkedWrites.delete(task);
      }
    },

    newDeletion(folder, pair, linked, expectedPost) {
      const token = globalThis.crypto?.randomUUID?.() ||
        Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      return { token, folder, pair, linked, expectedPost, created: Date.now() };
    },

    submitDeletion(folder, pair, linked) {
      return this.sendDeletion(this.newDeletion(folder, pair, linked));
    },

    sendDeletion(entry) {
      // Only unacknowledged deliveries live here. The server deduplicates the
      // same token if the response was lost after the SQLite commit. An undo
      // supersedes the first POST even if the first response is still in flight.
      try { localStorage.setItem(deliveryPrefix + entry.token, JSON.stringify(entry)); } catch (_) {}
      return this.deliverDeletion(entry);
    },

    resumeDeletionDeliveries() {
      const entries = [];
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key?.startsWith(deliveryPrefix)) entries.push(key);
        }
      } catch (_) { return; }
      for (const key of entries) {
        let entry;
        try { entry = JSON.parse(localStorage.getItem(key)); } catch (_) {}
        if (!entry || key !== deliveryPrefix + entry.token || typeof entry.folder !== "string"
            || typeof entry.linked !== "boolean" || !Number.isFinite(entry.created)
            || (entry.pair !== null && !(Number.isInteger(entry.pair) && entry.pair > 0))
            || Date.now() - entry.created > 86400000) {
          try { localStorage.removeItem(key); } catch (_) {}
          this.notify("error", "有未送达的删除已过期", "请核对后重新确认。");
          continue;
        }
        if (!entry.undo) this.beginGalleryDeletion(entry.folder, entry.pair);
        this.runFolderMutation(entry.folder, () => this.deliverDeletion(entry), entry.linked)
          .then(result => {
            if (result?.state === "cancelled") {
              if (entry.pair === null) delete this.deletedFolders[entry.folder];
              else delete this.deletedPairs[this.pairDeleteKey(entry.folder, entry.pair)];
              this.reloadAfterRemoteDeletion();
            } else this.schedulePostMutationRefresh(null, null, { tasks: true, trash: true });
          })
          .catch(error => {
            if (entry.pair === null) delete this.deletedFolders[entry.folder];
            else delete this.deletedPairs[this.pairDeleteKey(entry.folder, entry.pair)];
            this.notify("error", "删除未完成", error.message);
            this.reloadAfterRemoteDeletion();
          });
      }
    },

    async deliverDeletion(entry) {
      const {token, folder, pair, linked, expectedPost, created, undoable, undo} = entry;
      const action = pair === null ? "trash" : "pairs/" + pair + "/delete";
      const url = undo ? "/api/gallery/deletions/undo" : "/api/gallery/folders/" + encodeURIComponent(folder) + "/" + action;
      const forget = () => {
        try {
          const key = deliveryPrefix + token;
          if (undo || !JSON.parse(localStorage.getItem(key))?.undo) localStorage.removeItem(key);
        } catch (_) {}
      };
      let receipt;
      for (let attempt = 0; ; attempt++) {
        if (entry.cancelled) return {state: "cancelled"};
        try {
          receipt = await this.api(url, {
            method: "POST", keepalive: true,
            body: JSON.stringify(undo ? {request_id: token, folder_name: folder, pair_index: pair} : {
              linked, request_id: token, expected_post: expectedPost, undoable,
              ...(pair === null ? {reason: "不喜欢"} : {}) }),
          });
          break;
        } catch (error) {
          const retryable = error instanceof TypeError || error instanceof SyntaxError || error.httpStatus >= 500;
          if (!retryable || Date.now() - created > 86400000) {
            forget();
            throw error;
          }
          if (appDestroyed) return {};
          if (!attempt) this.notify("info", undo ? "等待服务器确认撤销" : "等待服务器接收删除", "连接恢复后会自动重试。");
          await new Promise(resolve => window.setTimeout(resolve, Math.min(15000, 1000 * 2 ** attempt)));
          if (appDestroyed) return {};
        }
      }
      forget();
      if (receipt?.state === "failed") throw new Error(receipt.message);
      if (receipt?.state === "cancelled") {
        this.pendingDeletions = this.pendingDeletions.filter(job => job.task_id !== receipt.job_id);
        for (const waiter of deletionWaiters.get(receipt.job_id) || []) waiter.resolve(receipt);
        deletionWaiters.delete(receipt.job_id);
        return receipt;
      }
      if (undo) throw new Error("未收到撤销确认");
      if (entry.cancelled) return {state: "cancelled"};
      if (!receipt?.queued || !receipt.job_id || appDestroyed) return receipt;
      if (!this.pendingDeletions.some(job => job.task_id === receipt.job_id)) {
        this.pendingDeletions = [...this.pendingDeletions, {
          task_id: receipt.job_id, folder_name: folder, pair_index: pair, state: receipt.state || "queued",
        }];
      }
      if (!undoable && !deletionWaiters.size) this.notify("info", "已加入后台删除队列", "可关闭页面，在任务队列查看进度。");
      return new Promise((resolve, reject) => {
        const listeners = deletionWaiters.get(receipt.job_id) || [];
        listeners.push({resolve, reject});
        deletionWaiters.set(receipt.job_id, listeners);
        this.scheduleDeletionPoll(undoable ? Math.max(0, Number(receipt.undo_remaining_ms) || 0) : 650);
      });
    },

    scheduleDeletionPoll(delay = 650) {
      if (appDestroyed || document.hidden || readingDeletions
          || (!deletionWaiters.size && !this.pendingDeletions.length)) return;
      const at = Date.now() + delay;
      if (deletionTimer !== null && deletionPollAt <= at) return;
      window.clearTimeout(deletionTimer);
      deletionPollAt = at;
      deletionTimer = window.setTimeout(() => {
        deletionTimer = null;
        this.pollDeletions();
      }, delay);
    },

    async pollDeletions() {
      if (readingDeletions || appDestroyed) return;
      readingDeletions = true;
      let delay = 650;
      try {
        const known = new Set(this.pendingDeletions.map(job => job.task_id));
        const ids = [...new Set([...deletionWaiters.keys(), ...known])].slice(0, 200);
        const data = await this.api("/api/gallery/deletions/status", {
          method: "POST", body: JSON.stringify({ids}), timeoutMs: 10000,
        });
        if (appDestroyed) return;
        // An undo may have been acknowledged after this read began.
        // A late snapshot must not hide the restored card again.
        const stillKnown = new Set(this.pendingDeletions.map(job => job.task_id));
        const pending = new Map((data.pending || []).filter(job => !known.has(job.task_id) || stillKnown.has(job.task_id))
          .map(job => [job.task_id, job]));
        for (const job of this.pendingDeletions) {
          if (!known.has(job.task_id) && !pending.has(job.task_id)) pending.set(job.task_id, job);
        }
        this.pendingDeletions = [...pending.values()];
        const jobs = new Map(data.jobs.map(job => [job.job_id, job]));
        let outside = false;
        for (const id of ids) {
          if (known.has(id) && !stillKnown.has(id) && !deletionWaiters.has(id)) continue;
          const job = jobs.get(id);
          if (job?.queued) continue;
          const listeners = deletionWaiters.get(id);
          const failure = !job || job.state === "failed";
          const reason = job?.message || "任务记录已过期，请刷新后核对。";
          if (listeners) {
            deletionWaiters.delete(id);
            for (const waiter of listeners) failure ? waiter.reject(new Error(reason)) : waiter.resolve(job);
          } else {
            outside = true;
            if (failure) this.notify("error", "后台删除未完成", reason);
          }
        }
        if (outside) this.reloadAfterRemoteDeletion();
        if (this.currentView === "tasks") this.refreshTasks().catch(() => {});
      } catch (_) {
        // Status reads can be retried. They must never resubmit a mutation.
        delay = 3000;
      } finally {
        readingDeletions = false;
        this.scheduleDeletionPoll(delay);
      }
    },

    reloadAfterRemoteDeletion() {
      this.clearLocalGalleryCaches();
      if (this.currentView === "gallery" && !this.stagedTrash.size) this.refreshGallery(true).catch(() => {});
      this.schedulePostMutationRefresh(null, null, {tasks: true, trash: true});
    },

    beginGalleryDeletion(folderName, pairIndex = null) {
      this.galleryHasLocalEdits = true;
      if (this.deletedGalleryTimer !== null) this.schedulePlaceholderCollapse();
      if (pairIndex === null) this.deletedFolders[folderName] = true;
      else this.deletedPairs[this.pairDeleteKey(folderName, pairIndex)] = true;
      this.clearLocalGalleryCaches();
    },

    isGalleryItemDeleted(item) {
      if (indexedDeletions !== this.pendingDeletions) {
        indexedDeletions = this.pendingDeletions;
        pendingFolders.clear();
        pendingPairs.clear();
        for (const job of indexedDeletions) {
          if (job.pair_index === null) pendingFolders.add(job.folder_name);
          else pendingPairs.add(this.pairDeleteKey(job.folder_name, job.pair_index));
        }
      }
      const folder = item?.folder_name;
      const pair = this.pairDeleteKey(folder, item?.pair_index);
      return !!this.deletedFolders[folder] || !!this.deletedPairs[pair]
        || pendingFolders.has(folder) || pendingPairs.has(pair);
    },

    filterDeletedGalleryItems(items) {
      return (items || []).filter(item => item.__deleted_placeholder || !this.isGalleryItemDeleted(item));
    },

    restoreDeletedGalleryItems(snapshot, matches, requestId) {
      // Navigation and later operations own the current page. Undo only this
      // target, preserving every unrelated item object and its loaded image.
      if (requestId !== this.galleryRequestId) return;
      const items = (this.gallery.items || []).filter(item => !(item.__deleted_placeholder && matches(item)));
      let restored = 0;
      snapshot.forEach((item, index) => {
        if (item.__deleted_placeholder || !matches(item) || this.isGalleryItemDeleted(item)) return;
        if (items.some(current => this.galleryItemKey(current) === this.galleryItemKey(item))) return;
        const next = snapshot.slice(index + 1).find(candidate => items.some(current => this.galleryItemKey(current) === this.galleryItemKey(candidate)));
        const at = next ? items.findIndex(current => this.galleryItemKey(current) === this.galleryItemKey(next)) : items.length;
        items.splice(at, 0, item);
        restored += 1;
      });
      this.gallery = { ...this.gallery, items, total: Number(this.gallery.total || 0) + restored };
    },

    restoreDeletedDetailPair(payload, pair, delta) {
      if (!payload?.folder || !pair || this.isGalleryItemDeleted({ folder_name: payload.folder.folder_name, pair_index: pair.pair_index })) return payload;
      if ((payload.pairs || []).some(item => Number(item.pair_index) === Number(pair.pair_index))) return payload;
      return {
        ...payload,
        pairs: [...(payload.pairs || []), pair].sort((a, b) => Number(a.pair_index) - Number(b.pair_index)),
        folder: {
          ...payload.folder,
          image_count: Number(payload.folder.image_count || 0) + delta.images,
          livephoto_count: Number(payload.folder.livephoto_count || 0) + delta.livephotos,
          asset_count: Number(payload.folder.asset_count || 0) + delta.total,
        },
      };
    },

    refreshGalleryAfterTask() {
      // Keep the user's deletion session and scroll window stable. Explicit
      // navigation/refresh still loads current server data.
      if (this.currentView !== "gallery" || this.galleryHasLocalEdits || this.stagedTrash.size) return Promise.resolve();
      return this.refreshGallery(true);
    },

    installFixedLayoutObservers() {
      if (this.layoutResizeObserver) {
        this.layoutResizeObserver.disconnect();
        this.layoutResizeObserver = null;
      }
      const targets = [this.$refs.shell, this.$refs.sidebar, this.$refs.workspace, this.$refs.topbar, this.$refs.galleryStage].filter(Boolean);
      if (typeof ResizeObserver === "function") {
        this.layoutResizeObserver = new ResizeObserver(() => {
          const width = this.$refs.galleryStage?.clientWidth || 0;
          if (width > 0 && width !== this.galleryStageWidth) {
            this.galleryStageWidth = width;
            this.updateGalleryBlockSize();
          }
          this.scheduleFixedLayoutMetrics();
          this.scheduleRecentUpdatesMeasure();
        });
        targets.forEach((target) => this.layoutResizeObserver.observe(target));
      }
      this.scheduleFixedLayoutMetrics();
    },

    scheduleFixedLayoutMetrics() {
      if (this.layoutMetricRaf) {
        return;
      }
      this.layoutMetricRaf = window.requestAnimationFrame(() => {
        this.layoutMetricRaf = null;
        this.updateFixedLayoutMetrics();
      });
    },

    setRootStyleVar(name, value) {
      const root = document.documentElement;
      if (root.style.getPropertyValue(name) !== value) {
        root.style.setProperty(name, value);
      }
    },

    updateFixedLayoutMetrics() {
      const root = document.documentElement;
      const header = this.$refs.topbar;
      const pinned = window.matchMedia("(min-width: 1101px) and (min-aspect-ratio: 11/10)").matches;
      if (!pinned) {
        root.classList.remove("layout-pinned");
        if (header) {
          const top = Number.parseFloat(getComputedStyle(header).top) || 0;
          this.setRootStyleVar('--page-toolbar-top', `${Math.ceil(header.getBoundingClientRect().height + top + 6)}px`);
        }
        this.layoutTopbarReserve = 0;
        [
          "--layout-sidebar-left",
          "--layout-sidebar-top",
          "--layout-sidebar-width",
          "--layout-sidebar-height",
          "--layout-topbar-left",
          "--layout-topbar-top",
          "--layout-topbar-width",
          "--layout-topbar-reserve",
        ].forEach((name) => root.style.removeProperty(name));
        return;
      }

      const shell = this.$refs.shell || document.querySelector(".shell");
      const workspace = this.$refs.workspace || document.querySelector(".workspace");
      const topbar = this.$refs.topbar || document.querySelector(".topbar");
      if (!shell || !workspace || !topbar) {
        return;
      }

      const lengthValue = (value, fallback = 0) => {
        const parsed = Number.parseFloat(value);
        return Number.isFinite(parsed) ? parsed : fallback;
      };
      const rootStyle = getComputedStyle(root);
      const shellStyle = getComputedStyle(shell);
      const shellRect = shell.getBoundingClientRect();
      const workspaceRect = workspace.getBoundingClientRect();
      const sidebarFallback = lengthValue(
        rootStyle.getPropertyValue(this.sidebarCollapsed ? "--sidebar-collapsed" : "--sidebar-width"),
        this.sidebarCollapsed ? 72 : 236,
      );
      const sidebarWidth = lengthValue((shellStyle.gridTemplateColumns || "").split(" ")[0], sidebarFallback);
      const insetTop = Math.round(Math.max(12, lengthValue(shellStyle.paddingTop, 20)));
      const insetLeft = Math.round(shellRect.left + lengthValue(shellStyle.paddingLeft, 20));
      const insetRight = Math.round(Math.max(12, lengthValue(shellStyle.paddingRight, 20)));
      const columnGap = lengthValue(shellStyle.columnGap, 20);
      const sidebarHeight = Math.max(0, Math.round(window.innerHeight - insetTop * 2));
      // The workspace already excludes the scrollbar gutter and any modal body
      // width adjustment. Share its actual edges, including fractional pixels.
      const topbarLeft = Number.isFinite(workspaceRect.left)
        ? workspaceRect.left : insetLeft + sidebarWidth + columnGap;
      const topbarWidth = Math.max(0, workspaceRect.width
        || shellRect.left + shellRect.width - insetRight - topbarLeft);
      const topbarHeight = Math.ceil(topbar.getBoundingClientRect().height || 0);

      this.setRootStyleVar("--layout-sidebar-left", `${insetLeft}px`);
      this.setRootStyleVar("--layout-sidebar-top", `${insetTop}px`);
      this.setRootStyleVar("--layout-sidebar-width", `${Math.round(sidebarWidth)}px`);
      this.setRootStyleVar("--layout-sidebar-height", `${sidebarHeight}px`);
      this.setRootStyleVar("--layout-topbar-left", `${topbarLeft}px`);
      this.setRootStyleVar("--layout-topbar-top", `${insetTop}px`);
      this.setRootStyleVar("--layout-topbar-width", `${topbarWidth}px`);
      root.classList.add("layout-pinned");

      this.setRootStyleVar("--page-toolbar-top", `${insetTop + topbarHeight + 6}px`);
      const measuredReserve = Math.max(44, topbarHeight + 10);
      const reserve = this.headerCompact && this.layoutTopbarReserve
        ? Math.max(this.layoutTopbarReserve, measuredReserve)
        : measuredReserve;
      this.layoutTopbarReserve = reserve;
      this.setRootStyleVar("--layout-topbar-reserve", `${reserve}px`);
    },

    updateHeaderState(scrollTop = window.scrollY || window.pageYOffset || 0) {
      const previous = this.headerCompact;
      const compactEnter = 112;
      const compactExit = 18;
      if (this.headerCompact) {
        this.headerCompact = scrollTop > compactExit;
      } else {
        this.headerCompact = scrollTop > compactEnter;
      }
      if (previous !== this.headerCompact) {
        this.scheduleFixedLayoutMetrics();
      }
    },

    resolveGalleryColumns() {
      const width = this.galleryStageWidth || this.$refs?.galleryStage?.clientWidth || window.innerWidth || 1280;
      if (this.compactViewport || this.narrowViewport) {
        return Math.max(2, Math.min(4, Math.floor((width + 8) / 184)));
      }
      const target = Math.max(1, Number(this.galleryColumnCount) || 1);
      if (this.galleryColumnCache && Math.abs(width - this.galleryColumnCacheWidth) < 24) {
        return Math.min(target, this.galleryColumnCache);
      }
      const minItemWidth = this.galleryViewMode === "pair" ? 150 : 210;
      const gap = 18;
      const fit = Math.max(1, Math.floor((width + gap) / (minItemWidth + gap)));
      this.galleryColumnCache = fit;
      this.galleryColumnCacheWidth = width;
      return Math.min(target, fit);
    },

    galleryMasonryStyle() {
      return `--gallery-columns: ${this.resolveGalleryColumns()};`;
    },

    resolveDetailColumns() {
      const target = Math.max(1, Number(this.detailColumnCount) || 1);
      const width = this.$refs.detailGrid?.clientWidth || this.$refs.detailShell?.clientWidth || window.innerWidth || 1280;
      if (this.detailColumnCache && Math.abs(width - this.detailColumnCacheWidth) < 24) {
        return Math.min(target, this.detailColumnCache);
      }
      const minItemWidth = 132;
      const gap = 16;
      const fit = Math.max(1, Math.floor((width + gap) / (minItemWidth + gap)));
      this.detailColumnCache = fit;
      this.detailColumnCacheWidth = width;
      return Math.min(target, fit);
    },

    detailGridStyle() {
      return `--detail-columns: ${this.resolveDetailColumns()};`;
    },

    detailWindowSize() {
      const columns = Math.max(1, this.resolveDetailColumns());
      const viewportHeight = this.$refs?.detailShell?.clientHeight || 0;
      const visibleRows = Math.ceil(viewportHeight / Math.max(1, this.detailEstimatedRowHeight));
      return columns * Math.max(this.detailWindowRowCount, visibleRows + 6);
    },

    detailWindowItems() {
      const pairs = this.detail.pairs || [];
      if (pairs.length <= this.detailWindowRowCount) return pairs;
      const start = Math.max(0, Math.min(this.detailRenderStart || 0, Math.max(0, pairs.length - 1)));
      const end = Math.min(pairs.length, Math.max(start, this.detailRenderEnd || start + this.detailWindowSize()));
      return pairs.slice(start, end);
    },

    detailVirtualSpacerStyle(position) {
      const pairs = this.detail.pairs || [];
      if (pairs.length <= this.detailWindowRowCount) return "display: none;";
      const columns = Math.max(1, this.resolveDetailColumns());
      const start = Math.max(0, this.detailRenderStart || 0);
      const end = Math.min(pairs.length, Math.max(start, this.detailRenderEnd || start + this.detailWindowSize()));
      const rowsBefore = Math.floor(start / columns);
      const rowsAfter = Math.ceil(pairs.length / columns) - Math.ceil(end / columns);
      const rows = position === "top" ? rowsBefore : rowsAfter;
      const rowHeight = Math.max(1, this.detailEstimatedRowHeight || 270);
      const height = rows > 0 ? Math.max(0, rows * rowHeight - Math.max(0, this.detailGridGap || 0)) : 0;
      return height > 0 ? `height: ${height}px;` : "display: none;";
    },

    stopDetailPreview() {
      if (this.hoverPreviewCard?.closest?.(".detail-card")) {
        window.clearTimeout(this.hoverPreviewTimer);
        this.hoverPreviewTimer = null;
        this.hoverPreviewCard = null;
      }
      const active = this.hoverPreviewLoadCard;
      if (active?.closest?.(".detail-card")) this.stopHoverPreviewByCard(active);
    },

    resetDetailWindow() {
      this.detailRenderStart = 0;
      // Small posts fit even with a single column. Avoid measuring a drawer
      // that has not opened yet while the background page is being locked.
      const count = this.detail.pairs?.length || 0;
      this.detailRenderEnd = count <= this.detailWindowRowCount ? count : Math.min(count, this.detailWindowSize());
      this.detailEstimatedRowHeight = 270;
      this.detailGridGap = 14;
      this.detailWindowShiftLock = false;
      if (this.detailWindowShiftRaf) {
        window.cancelAnimationFrame(this.detailWindowShiftRaf);
        this.detailWindowShiftRaf = null;
      }
      this.$nextTick(() => {
        this.measureDetailWindow();
        if (!detailResizeObserver && typeof ResizeObserver === "function") {
          detailResizeObserver = new ResizeObserver(() => this.scheduleDetailWindowShift());
          [this.$refs?.detailGrid, this.$refs?.detailShell].filter(Boolean)
            .forEach(element => detailResizeObserver.observe(element));
        }
        this.scheduleDetailWindowShift();
        this.refreshDetailTextOverflow();
      });
    },

    measureDetailWindow() {
      const grid = this.$refs?.detailGrid || document.querySelector(".detail-grid");
      const card = grid?.querySelector(".detail-card[data-detail-key]");
      if (!card) {
        return;
      }
      const styles = window.getComputedStyle(grid);
      const gap = Number.parseFloat(styles.rowGap || styles.gap || 0) || 0;
      // Detail cards are square. Use the actual fractional track width, unaffected by
      // drawer/hover transforms, instead of clamping small cards to a 180px estimate.
      const rowHeight = Number.parseFloat(styles.gridTemplateColumns) + gap;
      if (Number.isFinite(rowHeight) && rowHeight > gap) {
        this.detailGridGap = gap;
        this.detailEstimatedRowHeight = rowHeight;
      }
    },

    stopDetailHoverPreviews() {
      document.querySelectorAll(".detail-card").forEach((card) => this.stopHoverPreviewByCard(card));
    },

    scheduleDetailWindowShift() {
      if (!this.detail.open) {
        return;
      }
      if (this.detailWindowShiftRaf || this.detailWindowShiftLock) {
        return;
      }
      this.detailWindowShiftRaf = window.requestAnimationFrame(() => {
        this.detailWindowShiftRaf = null;
        this.measureDetailWindow();
        this.shiftDetailWindowIfNeeded();
      });
    },

    shiftDetailWindowIfNeeded() {
      if (this.detailWindowShiftLock || !this.detail.open) {
        return;
      }
      const shell = this.$refs?.detailShell || document.querySelector(".detail-shell");
      const pairs = this.detail.pairs || [];
      if (!shell || !pairs.length) return;
      const columns = Math.max(1, this.resolveDetailColumns());
      const size = this.detailWindowSize();
      const start = Math.max(0, this.detailRenderStart || 0);
      const end = Math.min(pairs.length, Math.max(start, this.detailRenderEnd || start + size));
      if (!start && end === pairs.length && pairs.length <= size) return;
      const shellRect = shell.getBoundingClientRect();
      const grid = this.$refs?.detailGrid || document.querySelector(".detail-grid");
      if (!grid) return;
      const pitch = Math.max(1, this.detailEstimatedRowHeight);
      const offset = Math.max(0, shellRect.top + shell.clientTop - grid.getBoundingClientRect().top);
      const firstVisibleRow = Math.floor(offset / pitch);
      const lastVisibleRow = Math.ceil((offset + shell.clientHeight) / pitch);
      const totalRows = Math.ceil(pairs.length / columns);
      const windowRows = size / columns;
      const nextRow = Math.min(Math.max(0, firstVisibleRow - 3), Math.max(0, totalRows - windowRows));
      const nextStart = nextRow * columns;
      const nextEnd = Math.min(pairs.length, nextStart + size);
      const nearEdge = firstVisibleRow < start / columns + 2 || lastVisibleRow > Math.ceil(end / columns) - 2;
      if ((!nearEdge && end - start === size && start % columns === 0) || (nextStart === start && nextEnd === end)) {
        return;
      }
      this.stopDetailHoverPreviews();
      this.detailWindowShiftLock = true;
      this.detailRenderStart = nextStart;
      this.detailRenderEnd = nextEnd;
      // Exact row spacers keep the total height and retained card positions stable.
      // Do not write scrollTop here: it interrupts native touch/trackpad momentum.
      this.$nextTick(() => {
        this.detailWindowShiftLock = false;
      });
    },

    tinyThumbBackground(url) {
      const value = String(url || "").trim();
      if (!value) {
        return "";
      }
      return `background-image: url("${value.replace(/["\\\n\r]/g, "\\$&")}");`;
    },

    galleryTileUrl(tile) {
      return pickThumbUrl([tile]);
    },

    galleryPairImageUrl(item) {
      return pickThumbUrl([item, item?.image, item?.livephoto]);
    },

    assetVisualStyle(item) {
      return `aspect-ratio: ${item.display_ratio || "1 / 1"}`;
    },

    galleryDensityCaption() {
      const count = this.resolveGalleryColumns();
      if (this.compactViewport || this.narrowViewport) return `按内容宽度自动适配，每行 ${count} 张（2～4 张）`;
      return `期望 ${this.galleryColumnCount} 列，当前窗口 ${count} 列`;
    },

    creatorName(item) {
      if (!item) return "未知作者";
      if (item.creator_name) return String(item.creator_name);
      if (String(item.folder_name || "").startsWith("xhs_")) {
        return item.author_name || (item.author_id ? `作者 ${item.author_id}` : "未知作者");
      }
      return item.subscription_name || "默认订阅";
    },

    creatorSourceKind(item) {
      if (["up", "xhs", "site"].includes(item?.source_kind)) return item.source_kind;
      if (String(item?.folder_name || "").startsWith("xhs_")) return "xhs";
      const uid = String(item?.subscription_uid || "");
      const subscription = (this.subscriptions || []).find(entry => String(entry.uid) === uid);
      if (subscription?.source_type === "xhs_likes") return "xhs";
      return uid.startsWith("site:") ? "site" : "up";
    },

    creatorSubscriptionUid(item) {
      return String(item?.subscription_uid || (this.creatorSourceKind(item) === "up" ? this.settings.host_mid || "" : ""));
    },

    openCreatorSubscription(item) {
      const uid = this.creatorSubscriptionUid(item);
      if (uid) this.selectSubscription(uid, this.creatorSourceKind(item));
    },

    creatorProfileUrl(item) {
      const raw = item?.creator_url || (item?.author_id
        ? `https://www.xiaohongshu.com/user/profile/${encodeURIComponent(item.author_id)}`
        : /^\d+$/.test(String(item?.subscription_uid || "")) ? `https://space.bilibili.com/${item.subscription_uid}` : "");
      try {
        const url = new URL(raw);
        return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
      } catch (_) { return ""; }
    },

    detailContentText() {
      const folder = this.detail?.folder || {};
      if (this.isSiteGalleryItem(folder)) {
        return String(folder.title || folder.text_prefix || "动态内容").trim();
      }
      return String(folder.title || folder.text_prefix || "动态内容").trim();
    },

    detailTextExpandable() {
      return this.detailTextOverflowing || this.detailTextExpanded || this.detailContentText().length > 36;
    },

    refreshDetailTextOverflow() {
      if (!this.detail.open) {
        this.detailTextOverflowing = false;
        return;
      }
      const element = this.$refs?.detailContentText || document.querySelector(".detail-content-text");
      if (!element || this.detailTextExpanded) {
        return;
      }
      this.detailTextOverflowing = element.scrollWidth > element.clientWidth + 1;
    },

    toggleDetailText() {
      if (!this.detailTextExpandable()) {
        return;
      }
      this.detailTextExpanded = !this.detailTextExpanded;
      if (!this.detailTextExpanded) {
        this.$nextTick(() => this.refreshDetailTextOverflow());
      }
    },

    setGalleryColumnCount(value) {
      this.galleryColumnCount = Number(value);
      this.galleryColumnCache = null;
      this.updateGalleryBlockSize();
      this.setInteracting(220);
      this.scheduleIdleWork(() => localStorage.setItem("gallery_column_count", String(this.galleryColumnCount)), 500, "gallery-columns");
    },

    setDetailColumnCount(value) {
      this.detailColumnCount = Number(value);
      this.detailColumnCache = null;
      this.setInteracting(220);
      this.scheduleIdleWork(() => localStorage.setItem("detail_column_count", String(this.detailColumnCount)), 500, "detail-columns");
      this.detailRenderEnd = Math.min(
        (this.detail.pairs || []).length,
        this.detailRenderStart + this.detailWindowSize(),
      );
      this.$nextTick(() => {
        this.measureDetailWindow();
        this.scheduleDetailWindowShift();
      });
    },

    searchSortActive() {
      return this.category === "search" && this.immichCache.configured;
    },

    currentOrderedSort() {
      if (!this.searchSortActive()) return this.orderedSortMode;
      return this.searchMode === "text" && this.searchOrderedSort === "relevance"
        ? this.orderedSortMode : this.searchOrderedSort;
    },

    currentGallerySort() {
      if (!this.searchSortActive()) return this.sortOrder;
      return this.searchRandom ? "random" : this.currentOrderedSort();
    },

    displayedOrderedSort() {
      if (this.searchSortActive() && !this.galleryLoading && this.gallery.smart_search?.status === "fallback"
          && this.searchResultSignature === this.searchSignature() && this.gallery.sort_order) {
        return this.gallery.sort_order;
      }
      return this.currentOrderedSort();
    },

    setSortGroup(random) {
      this.setTimeSortMode(random ? "random" : this.currentOrderedSort());
    },

    setTimeSortMode(mode) {
      const canRank = this.searchSortActive() && this.searchMode !== "text";
      if (!["desc", "asc", "random", "imported"].includes(mode) && !(canRank && mode === "relevance")) return;
      if (this.currentGallerySort() === mode && (mode === "random" || this.displayedOrderedSort() === mode)) return;
      if (this.searchSortActive()) {
        this.searchRandom = mode === "random";
        if (!this.searchRandom) this.searchOrderedSort = mode;
      } else {
        if (mode !== "random") this.orderedSortMode = mode;
        this.timeSortMode = this.sortOrder = mode;
        localStorage.setItem("gallery_time_sort_mode", mode);
        localStorage.setItem("gallery_sort_order", mode);
      }
      this.closeGalleryLayers();
      this.scrollViewTop();
      this.refreshGalleryImmediately(true);
    },

    async refreshMeta() {
      if (appDestroyed) return;
      const token = ++metaRequestToken;
      metaFetchController?.abort();
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      metaFetchController = controller;
      try {
        const payload = await this.api("/api/gallery/meta", { signal: controller?.signal });
        if (token !== metaRequestToken || appDestroyed) return;
        this.meta = {
          ...payload,
          counts: { ...(this.meta.counts || {}), ...(payload.counts || {}) },
        };
        this.sidebarCounts = { ...this.sidebarCounts, ...(payload.counts || {}) };
        if (!this.selectedSubscriptionUids.length) {
          const byUid = new Map();
          for (const entry of this.meta.subscriptions || []) {
            if (!byUid.has(entry.uid)) byUid.set(entry.uid, entry);
          }
          this.subscriptions = (this.subscriptions || []).map((item) => {
            const metaItem = byUid.get(item.uid);
            return metaItem ? { ...item, folder_count: metaItem.count } : item;
          });
        }
      } catch (error) {
        if (token !== metaRequestToken || appDestroyed || error.name === "AbortError") return;
        throw error;
      } finally {
        if (metaFetchController === controller) metaFetchController = null;
      }
    },

    async loadSubscriptions() {
      return this.loadPanel("subscriptions", "/api/subscriptions", (payload) => {
        const previousExpanded = { ...(this.subscriptionExpanded || {}) };
        this.latestSubscriptionPullAt = payload.latest_pull_at || this.latestSubscriptionPullAt || "";
        const saved = (payload.items || []).map((item) => this.normalizeSubscriptionItem(item));
        const pending = pendingSubscriptionUids.size
          ? this.subscriptions.filter((item) => item.pendingUid && !saved.some((row) => String(row.uid) === item.pendingUid))
          : [];
        const removed = new Set(this.subscriptions.filter((item) => !item.is_site).map((item) => String(item.uid)));
        for (const item of saved) removed.delete(String(item.uid));
        if (removed.size) {
          this.selectedSubscriptionUids = this.selectedSubscriptionUids.filter((uid) => !removed.has(String(uid)));
          if (removed.has(this.subscriptionDeleteConfirmUid)) this.cancelSubscriptionDelete();
        }
        this.subscriptions = [...pending, ...saved];
        this.sidebarCounts = { ...this.sidebarCounts, subscriptions: saved.length };
        this.subscriptionExpanded = Object.fromEntries(
          this.subscriptions.map((item) => [String(item.uid), !!previousExpanded[String(item.uid)]]),
        );
      });
    },

    normalizeSubscriptionItem(item) {
      return {
        ...item,
        is_site: !!item.is_site || String(item.uid || "").startsWith("site:"),
        avatar_url: item.avatar_url || "",
        avatar_tiny_url: item.avatar_tiny_url || "",
        icon_url: item.icon_url || item.avatar_url || "",
        icon_tiny_url: item.icon_tiny_url || item.avatar_tiny_url || "",
        pull_images: !!item.pull_images,
        pull_livephoto: !!item.pull_livephoto,
        include_forwarded: !!item.include_forwarded,
      };
    },

    upSubscriptions() {
      return (this.subscriptions || []).filter((item) => !item.is_site && !String(item.uid || "").startsWith("site:"));
    },

    siteSubscriptions() {
      return (this.subscriptions || []).filter((item) => (item.is_site || String(item.uid || "").startsWith("site:")) && item.source_type !== 'xhs_likes');
    },

    async submitSubscriptionAction(key, submit) {
      if (this.subscriptionSubmitting[key]) return;
      this.subscriptionSubmitting[key] = true;
      try {
        await submit();
      } finally {
        delete this.subscriptionSubmitting[key];
      }
    },

    cancelSubscriptionConfirmations() {
      this.cancelFullReload();
      this.cancelSubscriptionReload();
      this.cancelSubscriptionDelete();
      this.cancelSiteValidate();
      this.cancelSiteClearDelete();
      this.cancelClearSiteLogs();
      this.siteDeleteConfirmId = null;
      this.xhsRevokeConfirm = false;
      this.xhsResetSteps = {};
    },

    setSubscriptionPanel(panel) {
      if (!["overview", "up", "site", "xhs"].includes(panel) || this.subscriptionPanel === panel) {
        return;
      }
      this.subscriptionPanel = panel;
      this.cancelSubscriptionConfirmations();
      localStorage.setItem("subscription_panel", panel);
      this.scrollViewTop();
      if (panel === "xhs") {
        this.loadXhsSources();
      } else if (panel === "site") {
        this.refreshSites().catch(() => {});
        this.refreshSidebarCounts(["sites", "subscriptions"]).catch(() => {});
      } else if (panel === "overview") {
        this.loadSubscriptions().catch(() => {});
        this.refreshSites().catch(() => {});
        this.refreshSidebarCounts(["sites", "subscriptions"]).catch(() => {});
      } else {
        this.loadSubscriptions().catch(() => {});
        this.refreshSidebarCounts(["subscriptions"]).catch(() => {});
      }
    },

    cancelSettingsConfirmations() {
      this.cancelValidateContent();
      this.cancelClearAllData();
      this.cancelRebuildGalleryIndex();
      this.cancelThumbnailRebuild();
      this.cancelResetSubscriptionIcons();
      this.cancelResetSiteIcons();
      this.cancelResetXhsIcons();
      this.cancelResetTheme();
      this.immichProfileReset = false;
      this.immichLinkConfirmed = false;
      this.immichConfirmed = false;
      this.immichCleanupPlan = null;
    },

    cancelTaskConfirmations() {
      this.cancelClearTaskLogs();
      this.cancelQueuedTaskPrompt();
      this.cancelRunningKey = "";
    },

    async setSettingsGroup(group) {
      if (this.settingsGroup !== group) this.cancelSettingsConfirmations();
      if (group === "media") this.readImmichProfile();
      if (group !== "media") {
        this.discardImmichProfile();
        this.immichLinkConfirmed = false;
        this.immichCleanupPlan = null;
        this.immichConfirmed = false;
      }
      const token = ++settingsGroupToken;
      const grid = document.querySelector('.settings-grid');
      const sampled = Number.parseFloat(grid && window.getComputedStyle?.(grid).opacity);
      const opacity = Number.isFinite(sampled) ? Math.max(0, Math.min(1, sampled)) : 1;
      settingsGroupAnimation?.cancel();
      settingsGroupAnimation = null;
      if (this.settingsGroup === group) {
        if (opacity < 1) settingsGroupAnimation = this.fadeContent(grid, opacity);
        return;
      }
      if (grid?.animate && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches && this.resolvedPerformanceMode !== 'low') {
        try {
          const animation = grid.animate([{ opacity }, { opacity: 0 }], { duration: 90, fill: 'forwards' });
          settingsGroupAnimation = animation;
          await new Promise(resolve => {
            const timeout = window.setTimeout(resolve, 180);
            const finish = () => { window.clearTimeout(timeout); resolve(); };
            Promise.resolve(animation.finished).then(finish, finish);
          });
        } catch (_) { /* Commit the requested group when animation is unavailable. */ }
        if (token !== settingsGroupToken) return;
      }
      this.settingsGroup = group;
      this.scrollViewTop();
      await this.$nextTick();
      if (token !== settingsGroupToken) return;
      settingsGroupAnimation?.cancel();
      settingsGroupAnimation = null;
      settingsGroupAnimation = this.fadeContent(grid, 0);
    },

    fadeContent(element, from = 0.35) {
      if (!element?.animate || document.hidden || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || this.resolvedPerformanceMode === 'low') return null;
      try {
        const animation = element.animate([{ opacity: from }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
        animation.finished?.catch(() => {});
        return animation;
      } catch (_) { return null; }
    },

    subscriptionPanelIndex() {
      return ["overview", "up", "site", "xhs"].indexOf(this.subscriptionPanel);
    },

    subscriptionPanelIndicatorStyle() {
      const index = Math.max(0, this.subscriptionPanelIndex());
      return `width: calc(25% - 4px); transform: translateX(${index * 100}%);`;
    },

    isSitePanelActive() {
      return this.currentView === "subscriptions" && this.subscriptionPanel === "site";
    },

    setSubscriptionOverviewSort(value) {
      this.subscriptionOverviewSort = value;
      localStorage.setItem("subscription_overview_sort", value);
    },

    setSubscriptionOverviewGroup(value) {
      this.subscriptionOverviewGroup = value;
      localStorage.setItem("subscription_overview_group", value);
    },

    subscriptionOverviewItems() {
      const query = String(this.subscriptionSearch || "").trim().toLowerCase();
      const items = (this.subscriptions || []).filter((item) => {
        if (!query) return true;
        const haystack = [
          item.uid,
          item.uname,
          item.name,
          item.slug,
          item.status,
          item.is_site ? "站点" : "up",
        ].join(" ").toLowerCase();
        return haystack.includes(query);
      });
      const valueFor = (item, key) => {
        if (key === "recent") return this.parseDateValue(item.latest_content_at || item.latest_content_ts)?.getTime() || 0;
        if (key === "posts") return Number(item.folder_count || item.post_count || 0);
        if (key === "assets") return this.subscriptionImageTotal(item);
        return String(item.uname || item.name || item.uid || "").toLowerCase();
      };
      const mode = this.subscriptionOverviewSort;
      const numeric = mode === "posts" || mode === "assets" || mode === "recent";
      // Parse each date/count once, rather than again for every sort comparison.
      return items.map(item => ({ item, value: valueFor(item, numeric ? mode : "name") }))
        .sort((left, right) => numeric ? right.value - left.value
          : subscriptionNameCollator.compare(left.value, right.value))
        .map(entry => entry.item);
    },

    subscriptionOverviewGroups() {
      const items = this.subscriptionOverviewItems();
      if (this.subscriptionOverviewGroup === "status") {
        return [
          { key: "active", title: "订阅中", items: items.filter((item) => item.status !== "paused") },
          { key: "paused", title: "已暂停", items: items.filter((item) => item.status === "paused") },
        ].filter((group) => group.items.length);
      }
      if (this.subscriptionOverviewGroup === "none") {
        return [{ key: "all", title: "全部订阅", items }];
      }
      return [
        { key: "up", title: "UP 主动态", items: items.filter((item) => !item.is_site) },
        { key: "site", title: "站点订阅", items: items.filter((item) => item.is_site && item.source_type !== 'xhs_likes') },
        { key: "xhs", title: "小红书", items: items.filter((item) => item.source_type === 'xhs_likes') },
      ].filter((group) => group.items.length);
    },

    subscriptionOverviewPostText(item) {
      const posts = Number(item.folder_count || item.post_count || 0);
      return `${posts}贴`;
    },

    subscriptionOverviewImageText(item) {
      return `${this.subscriptionImageTotal(item)}张`;
    },

    subscriptionOverviewDateText(item) {
      return `最新内容：${this.formatDateYMD(item?.latest_content_at || item?.latest_content_ts) || "暂无"}`;
    },

    subscriptionOverviewDateStyle(item) {
      return this.futureDate(item?.latest_content_at || item?.latest_content_ts) ? "color: #934112" : "color: var(--muted)";
    },

    subscriptionSyncText(item) {
      if (item.status === "paused" || item.enabled === false) return "已暂停";
      const value = item.latest_pull_at || item.last_sync_at;
      return value ? `最近同步：${this.displayDate(value)}` : "单源同步时间未记录";
    },

    subscriptionImageTotal(item) {
      const explicit = Number(item?.image_total);
      if (Number.isFinite(explicit)) {
        return Math.max(0, explicit);
      }
      const images = Number(item?.image_count);
      if (Number.isFinite(images)) {
        return Math.max(0, images);
      }
      const assets = Number(item?.asset_count);
      return Number.isFinite(assets) ? Math.max(0, assets) : 0;
    },

    openSubscriptionOverviewItem(item) {
      if (!item?.uid) {
        return;
      }
      this.selectSubscription(item.uid);
    },

    subscriptionIconUrl(item) {
      const key = String(item?.uid || "");
      if (!key || this.iconLoadFailures[key]) {
        return "";
      }
      return this.versionedIconUrl(
        item?.icon_url || item?.avatar_url || item?.site_icon_url || "",
        this.iconRefreshVersions[key] || item?.updated_at,
      );
    },

    subscriptionIconTinyUrl(item) {
      const key = String(item?.uid || "");
      if (!key || this.iconLoadFailures[key]) {
        return "";
      }
      return this.versionedIconUrl(
        item?.icon_tiny_url || item?.avatar_tiny_url || item?.site_icon_tiny_url || "",
        this.iconRefreshVersions[key] || item?.updated_at,
      );
    },

    subscriptionIconTinyStyle(item) {
      return this.tinyThumbBackground(this.subscriptionIconTinyUrl(item));
    },

    handleSubscriptionIconError(item) {
      const key = String(item?.uid || "");
      if (!key) {
        return;
      }
      this.iconLoadFailures = { ...this.iconLoadFailures, [key]: true };
    },

    siteSourceIconUrl(source) {
      const key = `site:${source?.id || ""}`;
      if (!source?.icon_url || this.iconLoadFailures[key]) {
        return "";
      }
      return this.versionedIconUrl(source.icon_url, this.iconRefreshVersions[key] || source.updated_at);
    },

    siteSourceIconTinyUrl(source) {
      const key = `site:${source?.id || ""}`;
      if (!source?.icon_tiny_url || this.iconLoadFailures[key]) {
        return "";
      }
      return this.versionedIconUrl(source.icon_tiny_url, this.iconRefreshVersions[key] || source.updated_at);
    },

    siteSourceIconTinyStyle(source) {
      return this.tinyThumbBackground(this.siteSourceIconTinyUrl(source));
    },

    versionedIconUrl(url, version) {
      const value = String(url || "").trim();
      if (!value || !value.startsWith("/storage/") || !version) {
        return value;
      }
      const separator = value.includes("?") ? "&" : "?";
      return `${value}${separator}v=${encodeURIComponent(String(version))}`;
    },

    isSubscriptionExpanded(uid) {
      return !!this.subscriptionExpanded[String(uid)];
    },

    cancelUpConfirmation(uid) {
      const key = String(uid);
      if (this.subscriptionDeleteConfirmUid === key && !this.unsubscribingUid) this.cancelSubscriptionDelete();
      if (this.subscriptionReloadConfirmUid === key) this.cancelSubscriptionReload();
    },

    toggleSubscriptionExpanded(uid) {
      const key = String(uid);
      this.cancelUpConfirmation(uid);
      this.subscriptionExpanded = {
        ...this.subscriptionExpanded,
        [key]: !this.subscriptionExpanded[key],
      };
    },

    toggleSubscriptionSection() {
      this.subscriptionSectionCollapsed = !this.subscriptionSectionCollapsed;
    },

    subscriptionThresholdSummary(item) {
      const value = Number(item.image_min_count);
      if (value === -1) {
        return "图片关闭";
      }
      return `阈值 ${Number.isFinite(value) ? value : 6}`;
    },

    subscriptionLivePhotoSummary(item) {
      return item.pull_livephoto ? "Live Photo 开" : "Live Photo 关";
    },

    subscriptionBadgeText(item) {
      if (String(item?.uid || "").startsWith("site:")) {
        return "站";
      }
      const source = String(item?.uname || item?.uid || "").trim();
      const chinese = source.match(/[\u4e00-\u9fff]/g);
      if (chinese && chinese.length) {
        return chinese[0];
      }
      const letters = source.replace(/[^a-zA-Z]/g, "").slice(0, 2);
      if (letters) {
        return letters.toUpperCase();
      }
      return source.slice(0, 1).toUpperCase() || "?";
    },

    cancelGalleryRead() {
      galleryFetchController?.abort();
      galleryFetchController = null;
      this.galleryRequestId += 1;
      this.galleryRenderToken += 1;
      this.cancelGalleryBatchWork();
      window.clearTimeout(this.deferredGalleryRefreshTimer);
      this.deferredGalleryRefreshTimer = null;
      this.galleryLoading = false;
      this.galleryFetching = false;
      this.gallerySkeletonCount = 0;
      this.galleryMinHeight = 0;
    },

    galleryRequestParams(viewMode, pageSize, page = null) {
      const params = new URLSearchParams({
        category: this.category === "search" ? "all" : this.category,
        view_mode: viewMode,
        sort_order: this.currentGallerySort(),
        ...(page === null ? {} : { page: String(page) }),
        page_size: String(pageSize),
      });
      if (this.randomModeActive()) params.set("random_seed", this.currentRandomSeed());
      if (this.timeFilterApplied.startMonth) params.set("start_month", this.timeFilterApplied.startMonth);
      if (this.timeFilterApplied.endMonth) params.set("end_month", this.timeFilterApplied.endMonth);
      if (this.selectedSubscriptionUids.length) params.set("subscription_uids", this.selectedSubscriptionUids.join(","));
      else if (this.sourceKind !== "all") params.set("source_kind", this.sourceKind);
      if (this.category === "search" && this.searchQuery) {
        params.set("search_query", this.searchQuery);
        // Continue a fallback page in the same local order, including in the video feed.
        const fallback = page !== 1 && this.gallery.smart_search?.status === "fallback"
          && this.searchResultSignature === this.searchSignature();
        params.set("search_mode", fallback ? "text" : this.effectiveSearchMode());
        if (fallback && this.gallery.sort_order) params.set("sort_order", this.gallery.sort_order);
      }
      return params;
    },

    async refreshGallery(reset = false, targetPage = null, direction = "replace", anchor = null, cachedReady = null) {
      if (appDestroyed) return;
      if (this.category === "search" && !this.searchActive()) return;
      const mutationRevision = this.galleryMutationRevision;
      if (reset) this.galleryHasLocalEdits = false;
      galleryFetchController?.abort();
      galleryFetchController = typeof AbortController !== "undefined" ? new AbortController() : null;
      const fetchSignal = galleryFetchController?.signal;
      const requestId = ++this.galleryRequestId;
      this.galleryFetching = true;
      const renderToken = ++this.galleryRenderToken;
      this.cancelGalleryBatchWork();
      if (this.searchActive() && !String(this.searchQuery || "").trim()) {
        this.galleryLoading = false;
        this.galleryFetching = false;
        this.gallerySkeletonCount = 0;
        this.gallery = {
          ...this.gallery,
          items: [],
          total: 0,
          page: 1,
          total_pages: 1,
          view_mode: this.galleryViewMode,
        };
        this.displayedGalleryViewMode = this.galleryViewMode;
        this.$nextTick(() => this.observeGalleryLoadSentinel());
        return;
      }
      this.galleryLoading = reset;
      const pageSize = reset
        ? Math.max(Number(this.gallery.page_size || 0), this.preferredGalleryPageSize())
        : (Number(this.gallery.page_size) || this.preferredGalleryPageSize());
      const page = Math.max(1, Number(targetPage || (reset ? 1 : this.gallery.page) || 1));
      if (reset) {
        if (this.gallery.items.length) this.lockGalleryMinHeight();
        this.gallerySkeletonCount = 0;
        this.galleryEstimatedPageHeight = 980;
        this.gallery = { ...this.gallery, page: 1, page_size: pageSize, total_pages: 1 };
      } else if (direction === "next") {
        this.gallerySkeletonCount = 0;
      }
      if (this.randomModeActive() && !this.currentRandomSeed()) {
        this.rotateRandomSeed();
        this.galleryRandomExpired = false;
      } else if (!this.randomModeActive()) {
        this.galleryRandomExpired = false;
      }
      const params = this.galleryRequestParams(this.galleryViewMode, pageSize, page);
      const searchSignature = this.searchActive() ? this.searchSignature() : "";
      this.searchError = "";
      const localCacheKey = this.galleryLocalCacheKey(params);
      if (reset && page === 1) {
        const cached = this.readLocalGalleryCache(localCacheKey);
        if (cached) {
          if (searchSignature) {
            this.searchResultSignature = searchSignature;
            this.searchResultCount = Number(cached.total || 0);
          }
          this.applyGalleryPagePayload({ ...cached, cache_pending_refresh: true }, page, "replace", renderToken);
          this.galleryLoading = false;
          cachedReady?.();
        }
      }
      // A cache hit or a quick LAN response should paint cards directly.
      // Only build skeletons if there is still no content after a short wait.
      const skeletonTimer = reset && this.galleryLoading && !this.gallery.items.length
        ? window.setTimeout(() => {
          if (appDestroyed || requestId !== this.galleryRequestId || !this.galleryLoading || this.gallery.items.length) return;
          this.gallerySkeletonCount = Math.min(pageSize, this.galleryBlockSize || 12);
        }, 120) : null;
      try {
        const payload = await this.api(`/api/gallery/items?${params.toString()}`, { signal: fetchSignal });
        if (appDestroyed || requestId !== this.galleryRequestId || ((this.galleryHasLocalEdits || this.stagedTrash.size) && mutationRevision !== this.galleryMutationRevision)) {
          return;
        }
        if (searchSignature && this.searchActive() && searchSignature === this.searchSignature()) {
          if (page > 1 && payload.smart_search?.status === "fallback") {
            this.searchError = "画面搜索暂不可用，已保留当前结果，请重新搜索";
            return;
          }
          if (page > 1 && this.effectiveSearchMode() !== "text" && params.get("search_mode") === "text") {
            payload.smart_search = this.gallery.smart_search;
          }
          this.searchResultSignature = searchSignature;
          this.searchResultCount = Number(payload.total || 0);
        }
        // Only the first page is ever restored. Caching later pages evicts
        // useful filters and repeatedly parses large localStorage entries.
        if (page === 1) this.writeLocalGalleryCache(localCacheKey, payload);
        this.applyGalleryPagePayload(payload, page, reset ? "replace" : direction, renderToken);
        this.$nextTick(() => {
          if (anchor && direction !== "next") {
            this.restoreGalleryAnchor(anchor);
          }
          if (this.autoLoadEnabled()) {
            this.handleScroll();
          }
        });
      } catch (error) {
        if (error.randomFeedExpired && requestId === this.galleryRequestId) this.galleryRandomExpired = true;
        if (searchSignature && requestId === this.galleryRequestId && error.name !== "AbortError") {
          this.searchError = page > 1 ? "加载更多失败，请重新搜索" : "搜索失败，请重试";
        }
        if (error.name !== "AbortError") throw error;
      } finally {
        if (skeletonTimer !== null) window.clearTimeout(skeletonTimer);
        if (requestId === this.galleryRequestId) {
          galleryFetchController = null;
          this.galleryLoading = false;
          this.galleryFetching = false;
          if (reset && this.galleryMinHeight) this.releaseGalleryMinHeight();
          if (!this.galleryBatchQueue.length) {
            this.gallerySkeletonCount = 0;
          }
        }
      }
    },

    galleryItemKey(item) {
      if (!item) {
        return "";
      }
      if (item.__deleted_placeholder) {
        return String(item.item_key || `deleted:${item.folder_name || item.__placeholder_id || "item"}`);
      }
      return String(item.item_key || item.folder_name || `${item.folder_name || "item"}::${item.pair_index || ""}`);
    },

    mergeGalleryItems(existingItems, incomingItems) {
      const output = [];
      const seen = new Set();
      [...existingItems, ...incomingItems].forEach((item) => {
        const key = this.galleryItemKey(item);
        if (!key || seen.has(key)) {
          return;
        }
        seen.add(key);
        output.push(item);
      });
      return output;
    },

    appendGalleryItems(incomingItems) {
      if (!this.gallery.items) this.gallery.items = [];
      let items = this.gallery.items;
      let index = galleryIndex(this, items);
      if (index.keys.size !== items.length) {
        this.gallery.items = this.mergeGalleryItems([], items);
        items = this.gallery.items;
        index = galleryIndex(this, items);
      }
      const additions = [];
      for (const item of incomingItems || []) {
        const key = this.galleryItemKey(item);
        if (!key || index.keys.has(key)) continue;
        index.keys.add(key);
        indexGalleryFolder(index, item, items.length + additions.length);
        additions.push(item);
      }
      // Alpine tracks array length/index writes. Retain existing item objects and
      // avoid copying or re-keying the full browsing history on every small batch.
      if (additions.length) items.push(...additions);
      index.length = items.length;
      return additions.length;
    },

    galleryPageNumbers() {
      const page = Number(this.gallery.page || 1);
      return Number.isFinite(page) && page > 0 ? [page] : [1];
    },

    firstLoadedGalleryPage() {
      return 1;
    },

    lastLoadedGalleryPage() {
      return Math.max(1, Number(this.gallery.page || 1));
    },

    galleryTotalPages() {
      const explicit = Number(this.gallery.total_pages);
      if (Number.isFinite(explicit) && explicit > 0) {
        return explicit;
      }
      const pageSize = Math.max(1, Number(this.gallery.page_size || 24));
      return Math.max(1, Math.ceil((Number(this.gallery.total) || 0) / pageSize));
    },

    flattenGalleryPages(pages = null) {
      return this.gallery.items || [];
    },

    visibleGalleryBatchSize() {
      return this.compactViewport ? 8 : 12;
    },

    preferredGalleryPageSize() {
      return Math.max(24, this.visibleGalleryBatchSize() * 3);
    },

    cancelGalleryBatchWork() {
      if (this.galleryBatchTimer) {
        window.clearTimeout(this.galleryBatchTimer);
        this.galleryBatchTimer = null;
      }
      this.galleryBatchQueue = [];
    },

    prepareGalleryItems(items, page) {
      const pageSize = Math.max(1, Number(this.gallery.page_size || 36));
      return (items || []).map((item, index) => ({
        ...item,
        __gallery_page: page,
        __gallery_index: Math.max(0, (Number(page) - 1) * pageSize + index),
      }));
    },

    claimCardAppearance(item) {
      // The flag lives on the data item, so even an early virtual unmount consumes it.
      item.__appearing = !!item.__appearing && !item.__appearanceClaimed;
      item.__appearanceClaimed = true;
    },

    queueGalleryBatch(items, token) {
      if (token !== this.galleryRenderToken) {
        return;
      }
      this.galleryBatchQueue = [...(items || [])];
      this.gallerySkeletonCount = 0;
      const flush = () => {
        if (token !== this.galleryRenderToken) {
          this.galleryBatchQueue = [];
          this.galleryBatchTimer = null;
          return;
        }
        const oldEnd = this.galleryRenderEnd;
        const windowEnd = this.galleryRenderStart + this.galleryWindowSize();
        const batchSize = oldEnd >= windowEnd ? this.galleryBatchQueue.length : this.visibleGalleryBatchSize();
        const batch = this.filterDeletedGalleryItems(this.galleryBatchQueue.splice(0, batchSize));
        if (batch.length) {
          this.appendGalleryItems(batch);
          this.galleryRenderEnd = Math.min(this.gallery.items.length, windowEnd);
        }
        if (this.galleryRenderEnd !== oldEnd || !this.$refs?.galleryPage) this.$nextTick(() => {
          this.measureGalleryWindow();
          this.observeGalleryLoadSentinel();
        });
        this.scheduleGalleryWindowShift();
        if (this.galleryBatchQueue.length) {
          this.galleryBatchTimer = window.setTimeout(flush, 16);
        } else {
          this.galleryBatchTimer = null;
        }
      };
      flush();
    },

    mountGalleryWindow() {
      if (this.galleryMountRaf !== null) {
        window.cancelAnimationFrame(this.galleryMountRaf);
        this.galleryMountRaf = null;
      }
      const items = this.gallery.items;
      const end = Math.min(items.length, this.galleryWindowSize());
      if (this.currentView !== "gallery" || !listSweep?.covers(this.$refs?.galleryStage) || window.scrollY > 0) {
        this.galleryRenderEnd = end;
        return;
      }
      // Publish metadata and the complete item array atomically, but let the
      // first visible row start its downloads before mounting the next row.
      // The existing virtual spacer reserves the unmounted rows' height.
      const columns = Math.max(1, this.galleryGridColumns || this.resolveGalleryColumns());
      this.galleryRenderEnd = Math.min(columns, end);
      const advance = () => {
        if (items === this.gallery.items && !this.galleryRenderStart && this.galleryRenderEnd < end
            && (!this.galleryGridColumns || columns === this.galleryGridColumns)) {
          this.galleryRenderEnd = Math.min(this.galleryRenderEnd + columns, end);
          if (this.galleryRenderEnd < end) {
            this.galleryMountRaf = window.requestAnimationFrame(advance);
            return;
          }
        }
        this.galleryMountRaf = null;
        this.$nextTick(() => {
          this.measureGalleryWindow();
          this.scheduleGalleryWindowShift();
          this.handleScroll();
        });
      };
      if (this.galleryRenderEnd < end) this.galleryMountRaf = window.requestAnimationFrame(advance);
    },

    applyGalleryPagePayload(payload, page, direction, token = this.galleryRenderToken) {
      const incomingItems = this.filterDeletedGalleryItems(payload.items);
      const sameMode = this.displayedGalleryViewMode === this.galleryViewMode;
      const { items: _items, ...metadata } = payload;
      const updatePage = () => Object.assign(this.gallery, metadata, { page, smart_search: payload.smart_search, cache_pending_refresh: !!payload.cache_pending_refresh });
      if (direction === "next" && sameMode) {
        // Preserve the reactive root as well as the items. Pagination and the
        // bottom spacer can change without diffing an unchanged visible grid.
        this.cancelGalleryBatchWork();
        updatePage();
        this.queueGalleryBatch(this.prepareGalleryItems(incomingItems, page), token);
        return;
      }
      const fingerprint = JSON.stringify(incomingItems);
      const currentItems = this.gallery.items || [];
      if (sameMode && fingerprint && fingerprint === this.galleryPayloadFingerprint
          && (currentItems.length === incomingItems.length || this.galleryBatchQueue.length)) {
        // An identical network refresh must leave cached cards and in-flight fades intact.
        updatePage();
        return;
      }
      this.galleryPayloadFingerprint = fingerprint;
      this.cancelGalleryBatchWork();
      // Preserve keyed nodes across a replacement, including in-flight image decodes.
      const initialItems = this.prepareGalleryItems(incomingItems, page);
      this.gallery = {
        ...payload,
        page,
        page_size: payload.page_size || this.gallery.page_size || 24,
        total_pages: payload.total_pages || this.gallery.total_pages || 1,
        items: initialItems,
      };
      this.displayedGalleryViewMode = this.galleryViewMode;
      gridAtEnd = false;
      pendingGridResize = null;
      this.galleryTopPixels = null;
      this.galleryRenderStart = 0;
      this.mountGalleryWindow();
      this.$nextTick(() => {
        this.measureGalleryWindow();
        this.observeGalleryLoadSentinel();
      });
    },

    galleryLocalCacheKey(params) {
      if (this.immichCache?.enabled || this.randomModeActive() || (this.searchSortActive() && this.searchMode !== "text")) {
        return "";
      }
      return `gallery-page:creators-v1:${params.toString()}`;
    },

    readLocalGalleryCache(key) {
      if (!key) {
        return null;
      }
      try {
        const cached = JSON.parse(localStorage.getItem(key) || "null");
        return cached?.payload?.items && Date.now() - Number(cached.saved_at || 0) < 86400000 ? cached.payload : null;
      } catch (_error) {
        return null;
      }
    },

    writeLocalGalleryCache(key, payload) {
      if (!key || this.randomModeActive() || !payload?.items) {
        return;
      }
      const lightPayload = {
        ...payload,
        items: this.filterDeletedGalleryItems(payload.items).slice(0, Math.max(24, Number(payload.page_size || 24))),
      };
      const revision = this.galleryMutationRevision;
      this.scheduleIdleWork(() => {
        if (revision !== this.galleryMutationRevision) return;
        try {
          localStorage.setItem(key, JSON.stringify({ payload: lightPayload, saved_at: Date.now() }));
          const entries = [];
          for (let index = 0; index < localStorage.length; index++) {
            const candidate = localStorage.key(index);
            if (candidate?.startsWith("gallery-page:")) {
              try { entries.push([candidate, JSON.parse(localStorage.getItem(candidate)).saved_at || 0]); }
              catch (_) { localStorage.removeItem(candidate); }
            }
          }
          entries.sort((a, b) => b[1] - a[1]).slice(12).forEach(([candidate]) => localStorage.removeItem(candidate));
        } catch (_error) {
          return;
        }
      }, 1200, `gallery-cache:${key}`);
    },

    clearLocalGalleryCaches() {
      this.galleryMutationRevision += 1;
      try {
        for (let index = localStorage.length - 1; index >= 0; index -= 1) {
          const key = localStorage.key(index);
          if (key && key.startsWith("gallery-page:")) {
            localStorage.removeItem(key);
          }
        }
      } catch (_error) {
        return;
      }
    },

    cssEscape(value) {
      if (window.CSS && typeof window.CSS.escape === "function") {
        return window.CSS.escape(value);
      }
      return String(value).replace(/["\\]/g, "\\$&");
    },

    captureGalleryAnchor() {
      const viewportHeight = window.innerHeight || 0;
      let fallback = null;
      // Only mounted cards can anchor the current view. Searching every loaded
      // record performs thousands of selector queries after a long scroll.
      for (const element of document.querySelectorAll(".gallery-item-card[data-gallery-key]")) {
        if (element.isConnected === false || element.classList.contains("deleted-placeholder-card")) continue;
        const key = element.getAttribute("data-gallery-key");
        if (!key) continue;
        const rect = element.getBoundingClientRect();
        const anchor = { key, top: rect.top };
        if (!fallback) fallback = anchor;
        if (rect.top + rect.height >= 0 && rect.top <= viewportHeight) return anchor;
      }
      return fallback;
    },

    restoreGalleryAnchor(anchor) {
      if (!anchor?.key) {
        return;
      }
      this.$nextTick(() => {
        const element = document.querySelector(`[data-gallery-key="${this.cssEscape(anchor.key)}"]`);
        if (!element) {
          return;
        }
        const delta = element.getBoundingClientRect().top - Number(anchor.top || 0);
        if (Math.abs(delta) > 1) {
          window.scrollBy({ top: delta, left: 0, behavior: "instant" });
        }
      });
    },

    observeGalleryLoadSentinel() {
      if (typeof IntersectionObserver === "undefined") {
        return;
      }
      const sentinel = document.querySelector("[data-gallery-load-sentinel]");
      if (!sentinel) {
        return;
      }
      if (this.galleryLoadObserver) return;
      this.galleryLoadObserver = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          this.scheduleGalleryLoadMore();
        }
      }, { root: null, rootMargin: "520px 0px", threshold: 0 });
      this.galleryLoadObserver.observe(sentinel);
    },

    scheduleGalleryLoadMore() {
      if (!this.autoLoadEnabled() || !this.galleryReadyForLoad() || !this.hasMoreItems()) {
        return;
      }
      if (this.galleryLoadTimer || this.loadingMore) {
        return;
      }
      const requestId = this.galleryRequestId;
      this.galleryLoadTimer = window.setTimeout(() => {
        this.galleryLoadTimer = null;
        if (requestId !== this.galleryRequestId || !this.autoLoadEnabled() || !this.galleryReadyForLoad() || !this.hasMoreItems()) {
          return;
        }
        this.loadMore().catch(() => {});
      }, 0);
    },

    async loadMore() {
      if (this.loadingMore || this.galleryFetching || !this.hasMoreItems()) {
        return;
      }
      const targetPage = this.lastLoadedGalleryPage() + 1;
      this.loadingMore = true;
      try {
        await this.refreshGallery(false, targetPage, "next", null);
      } finally {
        this.loadingMore = false;
      }
    },

    openGallery(category) {
      const changing = this.currentView !== "gallery" || this.category !== category || this.selectedSubscriptionUids.length > 0;
      const previousSort = this.currentGallerySort();
      this.currentView = "gallery";
      this.category = category;
      if (category === "all") {
        this.timeSortMode = this.savedGalleryDefaultRandom ? "random" : this.orderedSortMode;
        this.sortOrder = this.timeSortMode;
      }
      if (category === "video") this.galleryViewMode = "folder";
      this.selectedSubscriptionUids = [];
      this.queuedCancelConfirmId = null;
      this.closeSidebarDrawer();
      this.closeGalleryLayers();
      this.timeFilterOpen = false;
      this.scrollViewTop();
      if (category === "search" && !this.searchQuery) {
        this.clearSearch(changing);
        this.displayedGalleryViewMode = this.galleryViewMode;
        return;
      }
      this.refreshGalleryImmediately(true, changing || previousSort !== this.currentGallerySort());
      this.scheduleIdleWork(() => this.refreshSidebarCounts([category]).catch(() => {}), 800, "navigation-counts");
    },

    openSubscriptions(panel = null) {
      this.closeGalleryLayers();
      this.cancelSubscriptionConfirmations();
      this.currentView = "subscriptions";
      if (["overview", "up", "site", "xhs"].includes(panel)) {
        this.subscriptionPanel = panel;
        localStorage.setItem("subscription_panel", panel);
      }
      this.closeSidebarDrawer();
      this.scrollViewTop();
      if (this.subscriptionPanel === "xhs") {
        this.loadXhsSources();
      } else if (this.subscriptionPanel === "site") {
        this.refreshSites().catch(() => {});
        this.refreshSidebarCounts(["subscriptions", "sites"]).catch(() => {});
      } else if (this.subscriptionPanel === "overview") {
        this.loadSubscriptions().catch(() => {});
        this.refreshSites().catch(() => {});
        this.refreshSidebarCounts(["subscriptions", "sites"]).catch(() => {});
      } else {
        this.loadSubscriptions().catch(() => {});
        this.refreshSidebarCounts(["subscriptions"]).catch(() => {});
      }
    },

    openSites() {
      this.openSubscriptions("site");
    },

    openSettings() {
      this.closeGalleryLayers();
      this.currentView = "settings";
      if (this.settingsGroup === "media") this.readImmichProfile();
      this.closeSidebarDrawer();
      this.scrollViewTop();
      this.loadSettings().catch(() => {});
      this.refreshTasks().catch(() => {});
    },

    openReview() {
      this.closeGalleryLayers();
      this.currentView = "review";
      this.closeSidebarDrawer();
      this.scrollViewTop();
      this.refreshReview().catch(() => {});
      this.refreshSidebarCounts(["review"]).catch(() => {});
    },

    openDuplicates() {
      if (this.immichCache.enabled) return;
      const changing = this.currentView !== "duplicates";
      this.closeGalleryLayers();
      this.currentView = "duplicates";
      this.closeSidebarDrawer();
      this.scrollViewTop();
      this.switchMediaList(() => this.refreshDuplicates().catch(() => {}), changing);
    },

    openLogs() {
      this.closeGalleryLayers();
      this.currentView = "logs";
      this.closeSidebarDrawer();
      this.scrollViewTop();
      this.refreshLogs().catch(() => {});
      this.refreshSidebarCounts(["logs"]).catch(() => {});
    },

    openRecentUpdates() {
      const changing = this.currentView !== "recent-updates";
      this.closeGalleryLayers();
      this.currentView = "recent-updates";
      this.closeSidebarDrawer();
      this.scrollViewTop();
      this.switchMediaList(() => this.refreshRecentUpdates().catch(() => {}), changing);
      this.$nextTick(() => this.scheduleRecentUpdatesMeasure());
    },

    selectSubscription(uid, sourceKindHint = null) {
      const normalized = String(uid);
      const subscription = (this.subscriptions || []).find((item) => String(item.uid) === normalized);
      const sourceKind = ["up", "site", "xhs"].includes(sourceKindHint) ? sourceKindHint
        : subscription?.source_type === "xhs_likes" ? "xhs" : normalized.startsWith("site:") ? "site" : "up";
      const changing = this.currentView !== "gallery" || this.category !== "all" || this.sourceKind !== sourceKind
        || this.selectedSubscriptionUids.length !== 1 || this.selectedSubscriptionUids[0] !== normalized;
      this.currentView = "gallery";
      this.category = "all";
      this.selectedSubscriptionUids = [normalized];
      this.sourceKind = sourceKind;
      localStorage.setItem("gallery_source_kind", this.sourceKind);
      this.queuedCancelConfirmId = null;
      this.closeSidebarDrawer();
      this.closeGalleryLayers();
      this.timeFilterOpen = false;
      this.scrollViewTop();
      this.refreshGalleryImmediately(true, changing);
      this.scheduleIdleWork(() => this.refreshSidebarCounts(["all"]).catch(() => {}), 800, "navigation-counts");
    },

    toggleSubscriptionFilter(uid) {
      const normalized = String(uid);
      if (this.selectedSubscriptionUids.includes(normalized)) {
        this.selectedSubscriptionUids = this.selectedSubscriptionUids.filter((item) => item !== normalized);
      } else {
        this.selectedSubscriptionUids = [...this.selectedSubscriptionUids, normalized];
      }
      this.queuedCancelConfirmId = null;
      this.refreshGalleryImmediately(true);
    },

    subscriptionFilterActive(uid) {
      return this.selectedSubscriptionUids.includes(String(uid));
    },

    setSourceKind(kind) {
      if (!["all", "up", "site", "xhs"].includes(kind) || this.sourceKind === kind) {
        return;
      }
      this.sourceKind = kind;
      this.selectedSubscriptionUids = [];
      localStorage.setItem("gallery_source_kind", kind);
      this.closeGalleryLayers();
      this.scrollViewTop();
      if (this.currentView === "recent-updates") {
        this.switchMediaList(() => this.refreshRecentUpdates().catch(() => {}));
        return;
      }
      this.refreshGalleryImmediately(true);
    },

    setSortOrder(order) {
      if (order !== "asc" && order !== "desc") {
        return;
      }
      this.setTimeSortMode(order);
    },

    stopLivePhotoPreviews() {
      document.querySelectorAll(".hover-preview-video").forEach((video) => {
        const card = video.closest(".asset-card, .detail-card");
        if (card) this.stopHoverPreviewByCard(card);
      });
    },

    galleryPreloadDistance() {
      return Math.max(560, Math.round((window.innerHeight || 720) * 0.85));
    },

    galleryPageElement(page) {
      if (typeof document === "undefined" || !document.querySelector) {
        return null;
      }
      return this.$refs?.galleryPage?.parentElement || document.querySelector(".gallery-virtual-page") || document.querySelector(".gallery-page");
    },

    isNearLoadedBottom() {
      const element = this.galleryPageElement(this.lastLoadedGalleryPage());
      if (!element) {
        return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 96;
      }
      const rect = element.getBoundingClientRect();
      return rect.bottom <= (window.innerHeight || 0) + this.galleryPreloadDistance();
    },

    hasMoreItems() {
      return !(this.searchActive() && this.searchError) && !this.galleryRandomExpired && this.lastLoadedGalleryPage() < this.galleryTotalPages();
    },

    galleryReadyForLoad() {
      return (
        this.currentView === "gallery" &&
        !this.galleryFetching &&
        !this.detail.open &&
        !this.detailClosing &&
        !this.viewer.open &&
        !this.viewerClosing &&
        !this.taskInspector.open &&
        !this.galleryBatchQueue.length &&
        !this.galleryBatchTimer &&
        this.galleryMountRaf === null &&
        this.bodyLockTop === null &&
        this.hasMoreItems()
      );
    },

    newRandomSeed() {
      return typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    },

    currentRandomSeed() {
      return this.searchSortActive() ? this.searchRandomSeed : this.galleryRandomSeed;
    },

    rotateRandomSeed() {
      if (this.searchSortActive()) this.searchRandomSeed = this.newRandomSeed();
      else {
        this.galleryRandomSeed = this.newRandomSeed();
        localStorage.setItem("gallery_random_seed", this.galleryRandomSeed);
      }
    },

    mobileRandomRefresh() {
      return (this.compactViewport || this.narrowViewport) && window.matchMedia("(pointer: coarse)").matches;
    },

    async refreshRandomGallery(origin) {
      if (!this.randomModeActive() || this.galleryFetching || this.randomRefreshing) return;
      this.rotateRandomSeed();
      this.galleryRandomExpired = false;
      this.randomRefreshing = true;
      this.scrollViewTop();
      try {
        await this.refreshGalleryImmediately(true, true, origin);
      } finally {
        this.randomRefreshing = false;
      }
    },

    randomPullAllowed(trackpad = false) {
      return (this.mobileRandomRefresh() || (trackpad && (this.compactViewport || this.narrowViewport))) && this.currentView === "gallery" && this.randomModeActive()
        && !this.topOverlayLayer() && !this.sidebarDrawerOpen && !this.timeFilterOpen
        && !this.galleryFetching && !this.randomRefreshing && (window.scrollY || 0) <= 2;
    },

    randomPullThreshold() {
      return Math.max(88, Math.min(112, (window.innerHeight || 800) * 0.14));
    },

    randomPullVisualProgress() {
      return this.mobileRandomRefresh() && this.randomModeActive()
        ? (this.randomRefreshing ? 1 : this.randomPullProgress) : 0;
    },

    startRandomPull(event) {
      this.cancelRandomPull();
      if (!this.randomPullAllowed() || event.touches.length !== 1
          || !event.target.closest?.(".workspace")
          || event.target.closest?.('button:not(.card-open-button), a, input, textarea, select, video, audio, iframe, [contenteditable]:not([contenteditable="false"]), [data-gesture-ignore]')
          || window.getSelection()?.toString()) return;
      for (let element = event.target; element && element !== document.body; element = element.parentElement) {
        if (element.scrollTop > 2) return;
        if (element.scrollHeight > element.clientHeight + 2
            && /^(auto|scroll)$/.test(window.getComputedStyle(element).overflowY)) return;
      }
      const touch = event.touches[0];
      this.randomPullGesture = { id: touch.identifier, x: touch.clientX, y: touch.clientY, locked: false,
        location: this.touchBackContextKey() };
    },

    moveRandomPull(event) {
      const gesture = this.randomPullGesture;
      if (!gesture) return;
      if (!this.randomPullAllowed() || event.touches.length !== 1
          || gesture.location !== this.touchBackContextKey()) { this.cancelRandomPull(); return; }
      const touch = event.touches[0];
      if (touch.identifier !== gesture.id) { this.cancelRandomPull(); return; }
      const dx = touch.clientX - gesture.x, dy = touch.clientY - gesture.y;
      if (!gesture.locked) {
        const axis = this.touchGestureAxis(dx, dy);
        if (!axis) return;
        if (axis !== "y" || dy <= 0) { this.cancelRandomPull(); return; }
        if (event.cancelable === false) { this.cancelRandomPull(); return; }
        gesture.locked = true;
        this.cancelTouchBack();
        this.cancelMediaLongPress();
      }
      if (event.cancelable) event.preventDefault();
      this.randomPullProgress = Math.max(0, Math.min(1, dy / this.randomPullThreshold()));
    },

    endRandomPull(event) {
      const gesture = this.randomPullGesture;
      const touch = Array.from(event.changedTouches || []).find(item => item.identifier === gesture?.id);
      const ready = gesture?.locked && !event.touches.length && this.randomPullProgress >= 1 && touch?.identifier === gesture.id
        && touch.clientY - gesture.y >= this.randomPullThreshold() && this.randomPullAllowed()
        && gesture.location === this.touchBackContextKey();
      this.cancelRandomPull();
      if (gesture?.locked) {
        this.touchBackClickUntil = Date.now() + 450;
        if (event.cancelable) event.preventDefault();
      }
      if (!ready) return;
      this.refreshRandomGallery();
    },

    cancelRandomPull() {
      if (this.randomPullGesture?.locked) this.touchBackClickUntil = Date.now() + 450;
      this.randomPullGesture = null;
      this.randomPullProgress = 0;
    },

    randomModeActive() {
      return this.searchSortActive() ? this.searchRandom : this.timeSortMode === "random";
    },

    autoLoadEnabled() {
      return !!this.settings.auto_load_enabled;
    },

    showManualLoadMore() {
      return this.galleryReadyForLoad() && this.hasMoreItems() && !this.autoLoadEnabled();
    },

    handleScroll() {
      if (!this.autoLoadEnabled() || !this.galleryReadyForLoad()) {
        return;
      }
      const nearLoadedBottom = this.hasMoreItems() && this.isNearLoadedBottom();
      if (nearLoadedBottom) {
        this.scheduleGalleryLoadMore();
      }
    },

    galleryLoadFinished() {
      return !this.galleryRandomExpired && this.gallery.items.length > 0 && !this.hasMoreItems();
    },

    isStandaloneVideoFolder(folder, folderName = "") {
      return Number(folder?.video_count || folder?.videos?.length || 0) > 0;
    },

    desktopHoverAvailable() {
      return this.coverHoverPointer && !this.compactViewport && !this.narrowViewport;
    },

    videoHoverEnabled() {
      return this.videoHoverPreviewEnabled && this.desktopHoverAvailable();
    },

    coverHoverAvailable() {
      return this.settings.wide_single_cover && this.desktopHoverAvailable();
    },

    coverHoverEnabled() {
      return this.settings.hover_multi_cover && this.coverHoverAvailable();
    },

    coverTooltip(text, item) {
      return this.coverHoverEnabled() || (this.videoHoverEnabled() && this.isStandaloneVideoFolder(item)) ? null : text;
    },

    async previewVideoSource(state, signal) {
      // Mixed posts can have only photos in the browse index. Resolve the
      // first playable video on demand, only after the mouse has settled.
      if (state.url) return state.url;
      const cached = this.detailCache[state.folderName]?.videos?.[0]?.url;
      if (cached) return cached;
      const payload = await this.api(`/api/gallery/folders/${encodeURIComponent(state.folderName)}`, {
        signal, silent: true, timeoutMs: 8000,
      });
      return payload.videos?.[0]?.url;
    },

    installCoverHover() {
      const pointer = window.matchMedia("(hover: hover) and (pointer: fine)");
      const syncPointer = () => { this.coverHoverPointer = pointer.matches; };
      syncPointer();
      this.listenLifecycle(pointer, "change", syncPointer);
      let card, cover, preview, timer, request;
      const stop = () => {
        if (!card) return;
        window.clearTimeout(timer);
        request?.abort();
        request = null;
        cover.__cancelCoverHover = null;
        if (preview.video) {
          if (this.hoverPreviewLoadCard === card) this.stopHoverPreviewByCard(card);
        } else preview.expanded = false;
        card = cover = preview = null;
      };
      const blocked = () => document.hidden || this.detail.open || this.videoNote.open || this.viewer.open;
      const track = (next, target, state) => {
        card = next;
        cover = target;
        cover.__cancelCoverHover = stop;
        preview = state;
      };
      restoreExpandedPreview = host => {
        if (!host?.matches(":hover") || blocked() || !this.coverHoverEnabled()) return;
        const target = host.querySelector('.photo-collage[data-cover-hover="open"]');
        if (!target) return;
        // This hover already passed its dwell timer before the delete.
        // Hand the same expanded layout back until the pointer really leaves.
        stop();
        const state = window.Alpine.reactive({expanded: true});
        coverPreviews.set(target, state);
        track(host, target, state);
      };
      // The open button covers the full card. Delegate once and ignore moves
      // between its children, even when a collage adds new image elements.
      this.listenLifecycle(document, "pointerover", event => {
        if (event.pointerType !== "mouse" || event.buttons || blocked() || !this.desktopHoverAvailable()) return;
        const next = event.target.closest?.(".photo-card");
        if (next === card) return;
        stop();
        if (!next) return;
        const target = next.querySelector(".photo-collage");
        const state = coverPreviews.get(target);
        if (!state) return;
        track(next, target, state);
        const current = () => next === card && next.isConnected && next.matches(":hover")
          && !blocked() && coverPreviews.get(target) === state;
        timer = window.setTimeout(async () => {
          if (!current()) return stop();
          if (!state.video) {
            if (this.coverHoverEnabled()) state.expanded = true;
            return;
          }
          if (!this.videoHoverEnabled()) return stop();
          const controller = request = new AbortController();
          try {
            const url = await this.previewVideoSource(state, controller.signal);
            if (!url || controller.signal.aborted || !current() || !this.videoHoverEnabled()) return;
            this.loadHoverPreview(next, url);
          } catch (_) {
            // A cancelled or unavailable preview leaves the original cover in place.
          } finally {
            if (request === controller) request = null;
          }
        }, coverHoverDelayMs);
      });
      this.listenLifecycle(document, "pointerout", event => {
        if (card && !card.contains(event.relatedTarget)) stop();
      });
      this.listenLifecycle(document, "pointercancel", stop);
      this.listenLifecycle(document, "pointerdown", event => {
        // Arming/cancelling deletion swaps controls under the pointer, not
        // the hovered post. Keep the same player, dwell timer and collage.
        if (card?.contains(event.target) && event.target.closest?.(".card-trash-zone")) return;
        stop();
      }, true);
      this.listenLifecycle(document, "visibilitychange", stop);
      this.listenLifecycle(window, "blur", stop);
      this.listenLifecycle(window, "pagehide", stop);
      this.$watch("currentView", stop);
      this.$watch("detail.open || videoNote.open || viewer.open", stop);
      this.$watch("coverHoverEnabled()", stop);
      this.$watch("videoHoverEnabled()", stop);
      lifecycleCleanups.push(stop);
    },

    galleryPreviewTiles(item) {
      const tiles = item?.preview_tiles || [];
      if (this.isStandaloneVideoFolder(item)) return tiles.slice(0, 1);
      if (!this.narrowViewport && !this.settings.wide_single_cover) return tiles.slice(0, 4);
      if (this.settings.random_cover_enabled !== false && item?.random_cover) return [item.random_cover];
      return tiles.slice(0, 1);
    },

    expandPreviewTiles(tiles, item) {
      const seen = new Set(tiles.map(tile => this.galleryTileUrl(tile)));
      for (const tile of item.preview_tiles || []) {
        if (tiles.length >= 4) break;
        const url = this.galleryTileUrl(tile);
        if (url && !seen.has(url)) {
          seen.add(url);
          tiles.push(tile);
        }
      }
    },

    galleryCoverData(item, element, title = item.title) {
      const trash = this.stagedTrash.get(item.folder_name);
      const removed = item.__deleted_placeholder || !!trash;
      if (trash && !trash.expired) {
        // Stop hover input without asking the directive to rebuild a single
        // cover. Only a newly mounted virtual row needs the stored sources.
        element?.__cancelCoverHover?.();
        coverPreviews.delete(element);
        return {hold: true, title, hoverPreview: !!trash.frame?.expanded, tiles: trash.frame?.front || []};
      }
      const tiles = item.__deleted_placeholder || trash?.expired ? [] : this.galleryPreviewTiles(item);
      const hoverPreview = !removed && !!element && tiles.length === 1 && item.preview_tiles?.length > 1
        && !this.isStandaloneVideoFolder(item) && this.coverHoverEnabled();
      if (element && !removed && this.isStandaloneVideoFolder(item) && this.videoHoverEnabled()) {
        const url = item.videos?.[0]?.url || item.preview_tiles?.find(tile => tile.media_type === "video")?.url;
        const previous = coverPreviews.get(element);
        if (!previous?.video || previous.folderName !== item.folder_name || previous.url !== url) {
          element.__cancelCoverHover?.();
          coverPreviews.set(element, {video: true, folderName: item.folder_name, url});
        }
      } else if (hoverPreview) {
        // Track only this cover. Hovering one card must not rerender the grid
        // or replace the first slot's already decoded (possibly random) image.
        if (!coverPreviews.has(element) || coverPreviews.get(element).video) {
          element.__cancelCoverHover?.();
          coverPreviews.set(element, window.Alpine.reactive({expanded: false}));
        }
        if (coverPreviews.get(element).expanded) this.expandPreviewTiles(tiles, item);
      } else if (element) {
        element.__cancelCoverHover?.();
        coverPreviews.delete(element);
      }
      return {
        title: title || "",
        hoverPreview,
        tiles: tiles.map(tile => ({
          url: this.galleryTileUrl(tile), thumbhash: tile.thumbhash, width: tile.width, height: tile.height,
        })),
      };
    },

    renderGalleryCard(card, item) {
      // Bind the read-only metadata in one effect. Favorite, confirmation and
      // image changes have independent lifetimes and do not rebuild the card.
      const attr = (name, value, node = card) => {
        if (value == null) node.removeAttribute(name);
        else node.setAttribute(name, value);
      };
      const folder = item.__deleted_placeholder || this.stagedTrash.has(item.folder_name) ? null : item.folder_name;
      attr("data-motion-folder", folder);
      attr("data-media-menu-folder", folder);
      attr("data-gallery-index", item.__gallery_index ?? "");
      attr("data-year-key", item.year_key);
      attr("data-month-key", item.month_key);
      if (item.__deleted_placeholder) return;

      const find = selector => card.querySelector(selector);
      card.classList.toggle("no-cover", !item.preview_tiles?.length);
      find(".date-warning").style.display = this.futureDate(item.pub_time) ? "" : "none";
      const heading = find(".photo-meta h4");
      const title = item.title || item.text_prefix || "";
      attr("title", this.coverTooltip(title, item), heading);
      heading.textContent = this.cardPrimaryText(item);
      const open = find(".card-open-button");
      open.setAttribute("aria-label", `打开动态：${title || folder}`);
      const creator = find(".card-creator");
      creator.textContent = this.creatorName(item);
      attr("title", this.coverTooltip(creator.textContent, item), creator);
      const date = find(".card-date");
      const published = item.pub_time || "未知时间";
      attr("title", this.coverTooltip(published, item), date);
      date.setAttribute("aria-label", published);
      this.cardDateFormats(item.pub_time).forEach((label, index) => { date.children[index].textContent = label; });
      const counts = [];
      if (item.image_count) counts.push(`${item.image_count} 张照片`);
      if (item.video_count) counts.push(`${item.video_count} 条视频`);
      if (item.livephoto_count) counts.push(`${item.livephoto_count} 条 Live Photo`);
      const badge = find(".photo-count-badge");
      badge.style.display = item.asset_count > 1 ? "" : "none";
      const summary = counts.join(" · ");
      badge.setAttribute("aria-label", summary);
      attr("title", this.coverTooltip([title, summary].filter(Boolean).join("\n"), item), open);
      badge.lastElementChild.textContent = item.asset_count || "";
    },

    prepareVideoFeed(folder) {
      if (this.currentView !== 'gallery') return;
      this.videoFeedToken += 1;
      this.cancelVideoFeedRead();
      this.videoFeedQueuedDirection = 0;
      const seen = new Set();
      const items = [...(this.gallery.items || []), ...(this.galleryBatchQueue || [])]
        .filter(item => !item.__deleted_placeholder && !this.stagedTrash.has(item.folder_name) && this.isStandaloneVideoFolder(item))
        .filter(item => !seen.has(item.folder_name) && seen.add(item.folder_name));
      if (!items.some(item => item.folder_name === folder.folder_name)) items.push(folder);
      const params = this.galleryRequestParams('folder', this.gallery.page_size || this.preferredGalleryPageSize());
      this.videoFeed = { active: true, items, index: items.findIndex(item => item.folder_name === folder.folder_name),
        page: this.lastLoadedGalleryPage(), totalPages: this.galleryTotalPages(), params: params.toString(), busy: false };
      this.videoFeedMessage = '';
    },

    async stepVideoFeed(direction, { fromGesture = false, dragY = 0 } = {}) {
      if ((direction !== 1 && direction !== -1) || !this.videoNote.open || this.videoNote.loading || !this.videoNote.video || !this.videoFeed.active) return;
      if (this.videoFeed.busy) {
        if (fromGesture) this.videoFeedQueuedDirection = direction;
        return;
      }
      this.cancelVideoFeedMotion();
      // Keep the released frame where the finger left it until the next frame
      // can render. Clearing it here caused a spring-back before every switch.
      if (fromGesture && this.videoFeedMotionPreference() === 'slide') this.videoFeedDragY = dragY;
      const token = ++this.videoFeedToken;
      this.cancelVideoFeedRead();
      const controller = new AbortController();
      videoFeedFetchController = controller;
      this.videoFeed.busy = true;
      this.videoFeedPositionTotal = this.videoFeed.items.length;
      this.videoFeedMessage = '';
      this.videoFeedDirection = direction;
      try {
        const index = this.videoFeed.index + direction;
        while (index >= this.videoFeed.items.length && this.videoFeed.page < this.videoFeed.totalPages) {
          const page = this.videoFeed.page + 1;
          const params = new URLSearchParams(this.videoFeed.params);
          params.set('page', String(page));
          const payload = await this.api(`/api/gallery/items?${params}`, { signal: controller.signal });
          if (token !== this.videoFeedToken || !this.videoNote.open) return;
          if (payload.smart_search?.status === "fallback") {
            this.videoFeedMessage = "画面搜索暂不可用，请返回后重新搜索";
            return;
          }
          const seen = new Set(this.videoFeed.items.map(item => item.folder_name));
          const items = (payload.items || []).filter(item => !this.stagedTrash.has(item.folder_name)
            && !this.isGalleryItemDeleted(item) && this.isStandaloneVideoFolder(item)
            && !seen.has(item.folder_name) && seen.add(item.folder_name));
          this.videoFeed.items.push(...items);
          this.videoFeed.page = page;
          this.videoFeed.totalPages = Number(payload.total_pages || page);
        }
        if (index < 0 || index >= this.videoFeed.items.length) {
          this.videoFeedMessage = direction > 0 ? '已经是最后一条视频' : '已经是第一条视频';
          return;
        }
        const item = this.videoFeed.items[index];
        const payload = this.cachedDetail(item.folder_name) || await this.api(`/api/gallery/folders/${encodeURIComponent(item.folder_name)}`, { signal: controller.signal });
        if (token !== this.videoFeedToken || !this.videoNote.open) return;
        if (!payload.videos?.length) {
          this.videoFeedMessage = '这条视频暂时无法播放，请重试或切换下一条';
          await this.fadeVideoFeedCaption(() => {
            this.videoFeed.items.splice(index, 1);
            if (direction < 0) this.videoFeed.index -= 1;
            this.videoFeedPositionTotal = null;
          }, token);
          return;
        }
        this.cacheDetailPayload(item.folder_name, payload);
        this.pendingTrashFolder = null;
        // Mount the next player behind the current frame. Commit only after it can render.
        this.videoFeedPending = { payload, index, token };
        this.videoFeedReadyTimer = window.setTimeout(() => this.failPendingVideo(token), 15000);
        this.$nextTick(() => {
          if (token !== this.videoFeedToken || !this.videoFeedPending) return;
          const video = document.querySelector('.xhs-video-shell video:not(.is-retiring):not(.is-current)');
          if (video?.readyState >= 2) this.videoNotePlayerReady({ key: this.videoNotePlayerKey(payload.folder, payload.videos[0]) });
        });
      } catch (error) {
        if (token === this.videoFeedToken && !controller.signal.aborted) this.videoFeedMessage = error.message || '读取视频失败，请重试';
      } finally {
        if (videoFeedFetchController === controller) videoFeedFetchController = null;
        if (token === this.videoFeedToken && !this.videoFeedPending && !this.videoFeedAnimating) {
          if (this.videoFeedPositionTotal !== null && this.videoFeedPositionTotal !== this.videoFeed.items.length) {
            await this.fadeVideoFeedCaption(() => { this.videoFeedPositionTotal = null; }, token);
          }
          if (token !== this.videoFeedToken) return;
          this.videoFeed.busy = false;
          this.videoFeedPositionTotal = null;
          this.videoFeedDragY = 0;
          this.flushVideoFeedGestureQueue();
        }
      }
    },

    cancelVideoFeedRead() {
      videoFeedFetchController?.abort();
      videoFeedFetchController = null;
    },

    flushVideoFeedGestureQueue() {
      const direction = this.videoFeedQueuedDirection;
      this.videoFeedQueuedDirection = 0;
      if (!direction || this.videoFeed.busy || !this.videoNote.open || document.hidden) return;
      const token = this.videoFeedToken;
      this.$nextTick(() => {
        const layer = this.topOverlayLayer();
        if (token !== this.videoFeedToken || !this.videoNote.open || this.videoFeed.busy
            || this.videoFeedGesture || this.videoFeedTouchContact
            || (layer !== 'video-note' && !(layer === 'fullscreen' && this.videoNoteFullscreen))) return;
        this.stepVideoFeed(direction);
      });
    },

    videoNotePlayerKey(folder = this.videoNote.folder, video = this.videoNote.video) {
      return `${folder?.folder_name || ''}::${video?.url || ''}`;
    },

    videoFeedPositionText() {
      const total = this.videoFeedPositionTotal ?? this.videoFeed.items.length;
      return `${this.videoFeed.index + 1} / ${total}${this.videoFeed.page < this.videoFeed.totalPages ? '+' : ''}`;
    },

    videoNotePlayers() {
      if (!this.videoNote.open && !this.videoNoteClosing) return [];
      const players = [];
      if (this.videoFeedRetiring) players.push(this.videoFeedRetiring);
      if (this.videoNote.video) players.push({ key: this.videoNotePlayerKey(), video: this.videoNote.video });
      const pending = this.videoFeedPending?.payload;
      if (pending) {
        const key = this.videoNotePlayerKey(pending.folder, pending.videos[0]);
        if (!players.some(player => player.key === key)) players.push({ key, video: pending.videos[0] });
      }
      return players;
    },

    currentVideoNotePlayer() {
      return document.querySelector('.xhs-video-shell video.is-current');
    },

    videoFeedMotionPreference() {
      if (document.hidden || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return 'none';
      return this.performanceMode === 'low' || document.documentElement?.dataset?.performanceMode === 'low'
        ? 'fade' : 'slide';
    },

    videoFeedPlayerOffset(player) {
      const transform = player && window.getComputedStyle?.(player).transform;
      if (!transform || transform === 'none') return this.videoFeedDragY;
      const match = transform.match(/^matrix(3d)?\(([^)]+)\)$/);
      if (!match) return this.videoFeedDragY;
      const values = match[2].split(',').map(Number);
      const offset = values[match[1] ? 13 : 5];
      return Number.isFinite(offset) ? offset : this.videoFeedDragY;
    },

    finishVideoFeedMotion(token, playerKey = null, event = null) {
      if (token !== this.videoFeedMotionToken || token !== this.videoFeedToken || !this.videoNote.open) return;
      if (playerKey && playerKey !== this.videoNotePlayerKey()) return;
      if (event && !['video-feed-current-in', 'video-feed-current-fade'].includes(event.animationName)) return;
      window.clearTimeout(this.videoFeedRetireTimer);
      this.videoFeedRetireTimer = null;
      this.videoFeedMotionToken = null;
      this.videoFeedAnimating = false;
      // TouchEvents keep the original start target. Retain that single paused,
      // invisible player until finger-up so its end event still reaches the shell.
      this.videoFeedRetiringTouchHeld = !!(this.videoFeedRetiring
        && this.videoFeedTouchContact?.playerKey === this.videoFeedRetiring.key);
      if (!this.videoFeedRetiringTouchHeld) this.videoFeedRetiring = null;
      if (this.videoFeedGesture) {
        const samples = this.videoFeedGesture.samples || [];
        this.videoFeedGesture.visualStartY = samples[samples.length - 1]?.y ?? this.videoFeedGesture.y;
      }
      this.videoFeedMotionFromY = 0;
      this.videoFeedDragY = 0;
      this.videoFeedSwitching = false;
      this.videoFeed.busy = false;
      this.flushVideoFeedGestureQueue();
    },

    cancelVideoFeedMotion() {
      this.releaseVideoFeedTouchContact();
      window.clearTimeout(this.videoFeedRetireTimer);
      this.videoFeedRetireTimer = null;
      this.videoFeedMotionToken = null;
      this.videoFeedAnimating = false;
      this.videoFeedRetiring = null;
      this.videoFeedRetiringTouchHeld = false;
      this.videoFeedMotionFromY = 0;
      this.videoFeedSwitching = false;
      this.cancelVideoFeedGesture();
    },

    async toggleVideoNoteFullscreen() {
      const shell = document.querySelector('.xhs-video-shell');
      if (!shell || !this.videoNote.open) return;
      if (this.currentFullscreenElement()) { this.exitCurrentFullscreen(); return; }
      try {
        if (shell.requestFullscreen) await shell.requestFullscreen();
        else if (shell.webkitRequestFullscreen) await shell.webkitRequestFullscreen();
        else this.videoNote.error = '此浏览器暂不支持整页全屏，可使用播放器的全屏按钮。';
      } catch (_error) {
        this.videoNote.error = '全屏未能打开，请再次点击全屏按钮。';
      }
    },

    async failPendingVideo(token) {
      if (token !== this.videoFeedToken || !this.videoFeedPending) return;
      window.clearTimeout(this.videoFeedReadyTimer);
      this.videoFeedReadyTimer = null;
      this.videoFeedPending = null;
      this.videoFeedMessage = '这条视频加载失败，请重试或切换其他视频';
      if (this.videoFeedPositionTotal !== null && this.videoFeedPositionTotal !== this.videoFeed.items.length) {
        await this.fadeVideoFeedCaption(() => { this.videoFeedPositionTotal = null; }, token);
      }
      if (token !== this.videoFeedToken) return;
      this.videoFeedSwitching = false;
      this.videoFeed.busy = false;
      this.videoFeedPositionTotal = null;
      this.videoFeedDragY = 0;
      this.flushVideoFeedGestureQueue();
    },

    async fadeVideoFeedCaption(update, token) {
      this.videoFeedSwitching = true;
      if (this.videoFeedMotionPreference() !== 'none') {
        await new Promise(resolve => window.setTimeout(resolve, 120));
      }
      if (token !== this.videoFeedToken || !this.videoNote.open) return false;
      update();
      await this.$nextTick();
      if (token !== this.videoFeedToken || !this.videoNote.open) return false;
      this.videoFeedSwitching = false;
      return true;
    },

    async videoNotePlayerReady(player, event = null) {
      const pending = this.videoFeedPending;
      if (!pending || pending.committing || player.key !== this.videoNotePlayerKey(pending.payload.folder, pending.payload.videos[0])) return;
      if (event?.currentTarget && event.currentTarget.readyState < 2) return;
      pending.committing = true;
      window.clearTimeout(this.videoFeedReadyTimer);
      this.videoFeedReadyTimer = null;
      let motion = this.videoFeedMotionPreference();
      this.videoFeedSwitching = motion !== 'none';
      if (motion !== 'none') await new Promise(resolve => window.setTimeout(resolve, 70));
      if (pending.token !== this.videoFeedToken || this.videoFeedPending !== pending || !this.videoNote.open) return;
      motion = this.videoFeedMotionPreference();
      const current = this.currentVideoNotePlayer();
      const activeGesture = this.videoFeedGesture;
      const gestureContext = this.touchBackContextKey();
      const previousPlayerKey = this.videoNotePlayerKey();
      this.videoFeedMotionFromY = motion === 'slide' ? this.videoFeedPlayerOffset(current) : 0;
      this.videoFeedDragY = 0;
      current?.pause();
      this.videoFeedRetiring = this.videoNote.video ? { key: this.videoNotePlayerKey(), video: this.videoNote.video } : null;
      this.videoFeedRetiringTouchHeld = false;
      this.videoFeedMotionKind = motion;
      this.videoFeedMotionMs = motion === 'slide' ? 360 : motion === 'fade' ? 160 : 0;
      this.videoFeedMotionToken = pending.token;
      this.videoFeedAnimating = motion !== 'none';
      this.videoFeed.index = pending.index;
      this.videoFeedPositionTotal = null;
      this.videoNote = { open: true, loading: false, folder: pending.payload.folder, video: pending.payload.videos[0], error: '' };
      // A second contact may already be waiting during decoding. Keep its axis
      // and samples so releasing it can request the next item after this handoff.
      if (activeGesture && activeGesture.context === gestureContext && activeGesture.playerKey === previousPlayerKey) {
        activeGesture.context = this.touchBackContextKey();
        activeGesture.playerKey = this.videoNotePlayerKey();
      }
      this.videoFeedPending = null;
      await this.$nextTick();
      if (pending.token !== this.videoFeedToken || !this.videoNote.open) return;
      this.videoFeedSwitching = false;
      if (motion === 'none') this.videoFeed.busy = false;
      if (!document.hidden) this.startVideoNote();
      if (this.videoFeedMotionToken !== pending.token) return;
      if (document.hidden || this.videoFeedMotionPreference() !== motion) {
        this.finishVideoFeedMotion(pending.token);
        return;
      }
      if (this.narrowViewport) this.showVideoFeedHint();
      window.clearTimeout(this.videoFeedRetireTimer);
      // Keep both keyed players until the slide ends; the timeout also covers
      // background tabs, preference changes and browsers that omit animationend.
      this.videoFeedRetireTimer = window.setTimeout(() => this.finishVideoFeedMotion(pending.token),
        motion === 'none' ? 0 : this.videoFeedMotionMs + 80);
    },

    videoNotePlayerFailed(player) {
      const pending = this.videoFeedPending;
      if (pending && player.key === this.videoNotePlayerKey(pending.payload.folder, pending.payload.videos[0])) {
        this.failPendingVideo(pending.token);
      } else if (player.key === this.videoNotePlayerKey()) {
        this.videoNote.error = '视频无法播放，请检查归档文件或重试媒体。';
      }
    },

    startVideoFeedGesture(event) {
      this.cancelVideoFeedGesture({ preserveOffset: this.videoFeed.busy });
      if (!(this.compactViewport || this.narrowViewport) || !this.videoNote.open || !this.videoFeed.active || this.videoNote.loading || event.touches.length !== 1) return;
      const touch = event.touches[0];
      const originPlayerKey = event.target.closest?.('video')?.dataset?.videoKey;
      if (originPlayerKey) {
        this.releaseVideoFeedTouchContact();
        this.videoFeedTouchContact = { id: touch.identifier, playerKey: originPlayerKey };
      }
      if (event.target.closest?.('button, a, input, textarea, select, header, .video-feed-caption, [contenteditable]:not([contenteditable="false"]), [role="slider"], [data-gesture-ignore]')) return;
      const player = this.currentVideoNotePlayer();
      if (player && touch.clientY > player.getBoundingClientRect().bottom - 72) return;
      this.videoFeedGesture = { id: touch.identifier, x: touch.clientX, y: touch.clientY, locked: false,
        visualStartY: touch.clientY, context: this.touchBackContextKey(), playerKey: this.videoNotePlayerKey() };
      this.trackTouchGesture(this.videoFeedGesture, touch);
    },

    cancelVideoFeedGesture({ preserveOffset = false } = {}) {
      if (this.videoFeedGesture?.locked) this.touchBackClickUntil = Date.now() + 450;
      this.videoFeedGesture = null;
      this.videoFeedQueuedDirection = 0;
      if (!preserveOffset) this.videoFeedDragY = 0;
    },

    releaseVideoFeedTouchContact(event = null) {
      const contact = this.videoFeedTouchContact;
      if (event && contact && Array.from(event.touches || []).some(touch => touch.identifier === contact.id)) return;
      this.videoFeedTouchContact = null;
      if (this.videoFeedRetiringTouchHeld) {
        this.videoFeedRetiring = null;
        this.videoFeedRetiringTouchHeld = false;
      }
    },

    moveVideoFeedGesture(event) {
      const gesture = this.videoFeedGesture;
      if (!gesture) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || touch.identifier !== gesture.id || gesture.context !== this.touchBackContextKey()
          || gesture.playerKey !== this.videoNotePlayerKey() || !this.videoNote.open) {
        this.cancelVideoFeedGesture({ preserveOffset: this.videoFeed.busy });
        return;
      }
      const dy = touch.clientY - gesture.y;
      const dx = touch.clientX - gesture.x;
      this.trackTouchGesture(gesture, touch);
      if (!gesture.locked) {
        const axis = this.touchGestureAxis(dx, dy);
        if (!axis) return;
        if (axis !== 'y' || event.cancelable === false) {
          this.cancelVideoFeedGesture({ preserveOffset: this.videoFeed.busy });
          return;
        }
        gesture.locked = true;
        this.cancelTouchBack();
        this.cancelMediaLongPress();
      }
      if (!this.videoFeed.busy && this.videoFeedMotionPreference() === 'slide') {
        const visualY = touch.clientY - gesture.visualStartY;
        const boundary = visualY > 0 ? this.videoFeed.index <= 0
          : this.videoFeed.index >= this.videoFeed.items.length - 1 && this.videoFeed.page >= this.videoFeed.totalPages;
        const limit = Math.min(320, (window.innerHeight || 720) * 0.46);
        this.videoFeedDragY = Math.sign(visualY) * (boundary
          ? Math.min(Math.abs(visualY) * 0.18, 64)
          : limit * (1 - Math.exp(-Math.abs(visualY) / limit)));
      }
      if (event.cancelable) event.preventDefault();
    },

    endVideoFeedGesture(event) {
      this.releaseVideoFeedTouchContact(event);
      const start = this.videoFeedGesture;
      if (!start) return;
      const dragY = this.videoFeedDragY;
      this.cancelVideoFeedGesture({ preserveOffset: this.videoFeed.busy });
      const touch = start && Array.from(event.changedTouches || []).find(item => item.identifier === start.id);
      if (!touch || event.touches?.length || start.context !== this.touchBackContextKey()
          || start.playerKey !== this.videoNotePlayerKey() || !this.videoNote.open) return;
      const dy = touch.clientY - start.y;
      if (!start.locked) {
        const dx = touch.clientX - start.x;
        // A short video contact can arrive without touchmove. Its final
        // coordinates still establish intent after ownership is checked.
        if (event.cancelable === false || this.touchGestureAxis(dx, dy) !== 'y'
            || Math.abs(dy) < Math.abs(dx) * 1.2) return;
        start.locked = true;
        this.cancelTouchBack();
        this.cancelMediaLongPress();
      }
      if (start.locked) {
        this.touchBackClickUntil = Date.now() + 450;
        if (event.cancelable) event.preventDefault();
      }
      const velocity = this.touchGestureVelocity(start, 'y', touch);
      const threshold = Math.max(48, Math.min(72, (window.innerHeight || 720) * 0.09));
      const projectedVelocity = velocity * Math.sign(dy);
      const committed = Math.abs(dy) >= threshold || (Math.abs(dy) >= 24 && projectedVelocity >= 0.45);
      if (start.locked && committed && projectedVelocity > -0.2) {
        this.stepVideoFeed(dy < 0 ? 1 : -1, { fromGesture: true, dragY });
      }
    },

    async openFolder(folderName, previewOverride = null, trigger = null) {
      if (this.deletedFolders[folderName] || this.stagedTrash.has(folderName)) return;
      this.cancelTrashCurrentFolder();
      this.releaseFinishedPairCards(folderName);
      const openingDetail = !this.detail.open;
      if (openingDetail) this.rememberFolderMotionOrigin("detail", folderName, trigger);
      this.rememberFolderMotionOrigin("video", folderName, trigger);
      this.cancelPendingViewerEntry();
      detailFetchController?.abort();
      detailFetchController = null;
      this.detailError = "";
      this.closeVideoNote(true);
      if (this.detailCloseTimer) {
        window.clearTimeout(this.detailCloseTimer);
        this.detailCloseTimer = null;
      }
      const resetDetailScroll = () => this.$nextTick(() => this.scrollDetailTop());
      this.detailTextExpanded = false;
      this.detailTextOverflowing = false;
      this.setInteracting(360);
      this.cancelDeleteViewerPair();
      this.pauseCurrentViewerMedia(true);
      this.detailClosing = false;
      this.detailRequestId += 1;
      const requestId = this.detailRequestId;
      const previewFolder = previewOverride
        || this.galleryFolderCard(folderName)
        || (this.recentUpdates.groups || []).flatMap((group) => group.items || []).find((item) => item.folder_name === folderName)
        || (this.duplicateGroups || []).flatMap((group) => group.items || []).find((item) => item.folder_name === folderName)
        || (this.detail.folder?.folder_name === folderName ? this.detail.folder : null);
      const likelyVideo = this.isStandaloneVideoFolder(previewFolder, folderName);
      const detailMotion = openingDetail && !likelyVideo ? this.prepareLayerEntrance("detail") : 0;
      if (likelyVideo) this.prepareVideoFeed(previewFolder);
      const cached = this.cachedDetail(folderName);
      if (cached && (cached.pairs?.length || cached.videos?.length)) {
        if (this.openVideoNote(cached)) return;
        if (!likelyVideo) {
          this.detailLoading = false;
          this.detail = {
            ...cached,
            open: true,
            folder: previewFolder ? { ...cached.folder, ...previewFolder } : cached.folder,
          };
          this.resetDetailWindow();
          this.syncBodyLock();
          resetDetailScroll();
          this.enterGalleryLayer("detail", detailMotion);
          return;
        }
      }

      this.detailLoading = true;
      if (likelyVideo) {
        this.openVideoNoteLoading(previewFolder || cached?.folder || { folder_name: folderName, title: folderName });
      } else {
        const previewPairs = this.detailPreviewPairs(folderName, previewFolder);
        this.detail = {
          open: true,
          pairs: this.detail.folder?.folder_name === folderName && this.detail.pairs?.length ? this.detail.pairs : previewPairs,
          folder: previewFolder || { folder_name: folderName, title: folderName },
          videos: this.detail.folder?.folder_name === folderName ? (this.detail.videos || []) : [],
        };
        this.resetDetailWindow();
        this.syncBodyLock();
        resetDetailScroll();
        this.enterGalleryLayer("detail", detailMotion);
      }
      if (requestId !== this.detailRequestId) {
        return;
      }
      const controller = new AbortController();
      detailFetchController = controller;
      const timeout = window.setTimeout(() => controller.abort(), 20000);
      try {
        const payload = await this.api(`/api/gallery/folders/${encodeURIComponent(folderName)}`, { signal: controller.signal });
        if (requestId !== this.detailRequestId) {
          return;
        }
        this.detailLoading = false;
        if (this.openVideoNote(payload)) {
          this.cacheDetailPayload(folderName, payload);
          return;
        }
        if (likelyVideo || this.isStandaloneVideoFolder(payload.folder, folderName)) {
          if (!this.videoNote.open || this.videoNote.folder?.folder_name !== folderName) {
            this.openVideoNoteLoading(payload.folder || previewFolder || { folder_name: folderName, title: folderName });
          }
          this.videoNote.folder = payload.folder || this.videoNote.folder;
          this.videoNote.loading = false;
          this.videoNote.error = "视频尚未成功归档，或详情中没有可播放的视频文件。请重试媒体后再打开。";
          this.syncBodyLock();
          return;
        }
        if (this.videoNote.open && this.videoNote.folder?.folder_name === folderName) {
          this.closeVideoNote();
        }
        const detailPairs = this.normalizeDetailPairs(
          (payload.pairs || []).filter(pair => this.stagedPairTrash.has(this.pairDeleteKey(folderName, pair.pair_index))
            || !this.isGalleryItemDeleted({ folder_name: folderName, pair_index: pair.pair_index })),
          false, this.detail.pairs || [],
        );
        if (!detailPairs.length) this.detailError = "当前动态没有可显示的图片。";
        const applyDetailPayload = () => {
          this.detail = {
            open: true,
            pairs: detailPairs,
            folder: payload.folder,
            videos: payload.videos || [],
          };
          this.cacheDetailPayload(folderName, this.detail);
          this.resetDetailWindow();
          this.syncBodyLock();
          resetDetailScroll();
        };
        if ((this.detail.pairs || []).length) {
          this.animateDetailReflow(applyDetailPayload);
        } else {
          applyDetailPayload();
        }
      } catch (error) {
        if (requestId !== this.detailRequestId) {
          return;
        }
        this.detailLoading = false;
        if (this.videoNote.open && this.videoNote.folder?.folder_name === folderName) {
          this.videoNote.loading = false;
          this.videoNote.error = "读取视频详情失败，请检查归档文件或重试媒体。";
          return;
        }
        this.detailError = controller.signal.aborted ? "详情加载超时，请重试。" : "详情加载失败，请重试。";
      } finally {
        window.clearTimeout(timeout);
        if (detailFetchController === controller) detailFetchController = null;
      }
    },

    openVideoNoteLoading(folder) {
      this.videoFeedQueuedDirection = 0;
      const motion = !this.videoNote.open ? this.prepareLayerEntrance("video") : 0;
      if (this.videoNoteClosing) this.cancelVideoFeedMotion();
      this.cancelVideoNoteClose();
      this.closeDetail(true);
      this.pauseCurrentViewerMedia(true);
      this.detail = { open: false, pairs: [], folder: folder || null, videos: [] };
      this.videoNote = { open: true, loading: true, folder: folder || null, video: null, error: '' };
      this.syncBodyLock();
      this.enterGalleryLayer("video", motion);
    },

    openVideoNote(payload) {
      const folder = payload?.folder;
      const isXhs = String(folder?.folder_name || '').startsWith('xhs_');
      const standalone = this.isStandaloneVideoFolder(folder)
        || (isXhs && payload?.videos?.length > 0 && !folder?.has_livephoto);
      if (!standalone || !payload?.videos?.length) return false;
      this.videoFeedQueuedDirection = 0;
      const motion = !this.videoNote.open ? this.prepareLayerEntrance("video") : 0;
      if (this.videoNoteClosing) this.cancelVideoFeedMotion();
      this.cancelVideoNoteClose();
      this.closeDetail(true);
      this.pauseCurrentViewerMedia(true);
      this.videoNote = { open: true, loading: false, folder, video: payload.videos[0], error: '' };
      if (this.narrowViewport && this.videoFeed.active && !this.videoFeed.hintShown) {
        this.videoFeed.hintShown = true;
        this.showVideoFeedHint();
      }
      this.syncBodyLock();
      this.enterGalleryLayer("video", motion);
      this.$nextTick(() => this.startVideoNote());
      return true;
    },

    showVideoFeedHint() {
      if (this.videoFeedHintTimer) window.clearTimeout(this.videoFeedHintTimer);
      this.videoFeedHintVisible = true;
      this.videoFeedHintTimer = window.setTimeout(() => {
        this.videoFeedHintVisible = false;
        this.videoFeedHintTimer = null;
      }, 2000);
    },

    startVideoNote() {
      const video = this.currentVideoNotePlayer();
      if (!video || !this.videoNote.open || document.hidden || appDestroyed) return;
      const configuredVolume = Number(this.settings?.video_default_volume);
      const volumePercent = Number.isFinite(configuredVolume) ? configuredVolume : 0;
      const volume = Math.max(0, Math.min(100, volumePercent)) / 100;
      video.loop = this.settings?.video_default_loop !== false;
      video.volume = volume;
      video.muted = volume <= 0;
      video.defaultMuted = video.muted;
      const playing = video.play();
      playing?.catch(() => {
        if (this.videoNote.open && video === this.currentVideoNotePlayer())
          this.videoNote.error = volume > 0
            ? '浏览器阻止了带声音的自动播放，请点击播放器中的播放按钮。'
            : '自动播放未能开始，请点击播放器中的播放按钮。';
      });
    },

    cancelVideoNoteClose() {
      window.clearTimeout(this.videoNoteCloseTimer);
      this.videoNoteCloseTimer = null;
      this.videoNoteClosing = false;
    },

    closeVideoNote(skipAnimation = false) {
      this.cancelVideoFeedRead();
      if (this.videoNote.loading) {
        detailFetchController?.abort();
        detailFetchController = null;
      }
      if (!this.videoNote.open && !this.videoNoteClosing) return;
      const motionGeneration = this.prepareLayerExit("video");
      this.cancelVideoNoteClose();
      if (this.videoNoteFullscreen) {
        // Native fullscreen resizes asynchronously; let the browser own that exit.
        skipAnimation = true;
        this.exitCurrentFullscreen();
      }
      this.videoNoteFullscreen = false;
      this.videoFeedQueuedDirection = 0;
      window.clearTimeout(this.videoFeedReadyTimer);
      window.clearTimeout(this.videoFeedRetireTimer);
      this.videoFeedReadyTimer = null;
      this.videoFeedRetireTimer = null;
      this.videoFeedPending = null;
      this.videoFeedSwitching = false;
      this.videoFeedPositionTotal = null;
      if (this.videoFeedHintTimer) window.clearTimeout(this.videoFeedHintTimer);
      this.videoFeedHintTimer = null;
      this.videoFeedHintVisible = false;
      this.pendingTrashFolder = null;
      this.detailRequestId += 1;
      this.videoFeedToken += 1;
      this.videoFeed.active = false;
      this.videoFeed.busy = false;
      this.cancelVideoFeedGesture({ preserveOffset: true });
      this.releaseVideoFeedTouchContact();
      this.videoFeedMessage = '';
      const video = this.currentVideoNotePlayer();
      const players = new Set([video, ...(document.querySelectorAll?.('.xhs-video-shell video[data-video-player]') || [])].filter(Boolean));
      players.forEach(player => player.pause());
      this.videoNoteClosing = !skipAnimation && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      this.videoNote = { ...this.videoNote, open: false, loading: false, error: '' };
      const finish = () => {
        if (this.videoNote.open || layerMotionGenerations.video !== motionGeneration) return;
        // Keep both slide participants and their transforms through the layer
        // exit; cancelling their motion earlier snaps the incoming frame to rest.
        this.cancelVideoFeedMotion();
        players.forEach(player => { player.removeAttribute('src'); player.load(); });
        this.videoNote = { open: false, loading: false, folder: null, video: null, error: '' };
        this.videoNoteClosing = false;
        this.videoNoteCloseTimer = null;
        this.syncBodyLock();
      };
      if (!this.finishGalleryLayer("video", motionGeneration, finish, skipAnimation || !this.videoNoteClosing)) {
        this.videoNoteCloseTimer = window.setTimeout(finish, 240);
      }
      this.syncBodyLock();
    },

    galleryFolderCard(name) {
      const items = this.gallery.items || [];
      const record = galleryIndex(this, items).folders.get(name);
      return record && items[record.offset];
    },

    galleryFolderSequence() {
      if (this.currentView === "duplicates" || this.currentView === "recent-updates") {
        const groups = this.currentView === "recent-updates" ? this.filteredRecentUpdates().groups : this.duplicateGroups;
        return [...new Set(
          (groups || [])
            .flatMap((group) => group.items || [])
            .map((item) => String(item?.folder_name || ""))
            .filter(name => name && !this.stagedTrash.has(name)),
        )];
      }
      const names = galleryIndex(this, this.gallery.items || []).names;
      return this.stagedTrash.size ? names.filter(name => !this.stagedTrash.has(name)) : names;
    },

    currentDetailFolderIndex(sequence = this.galleryFolderSequence()) {
      const folderName = this.detail.folder?.folder_name;
      if (!folderName) {
        return -1;
      }
      if (this.currentView === "gallery") {
        const index = galleryIndex(this, this.gallery.items || []);
        if (sequence === index.names) return index.folders.get(folderName)?.position ?? -1;
      }
      return sequence.indexOf(folderName);
    },

    canShowPreviousFolder() {
      return this.detail.open && !this.detailLoading && this.currentDetailFolderIndex() > 0;
    },

    canShowNextFolder() {
      if (!this.detail.open || this.detailLoading) return false;
      const sequence = this.galleryFolderSequence();
      const index = this.currentDetailFolderIndex(sequence);
      return index >= 0 && index < sequence.length - 1;
    },

    showPreviousFolder() {
      const sequence = this.galleryFolderSequence();
      const index = this.currentDetailFolderIndex(sequence);
      if (index <= 0) {
        return;
      }
      this.openFolder(sequence[index - 1]);
    },

    showNextFolder() {
      const sequence = this.galleryFolderSequence();
      const index = this.currentDetailFolderIndex(sequence);
      if (index < 0 || index >= sequence.length - 1) {
        return;
      }
      this.openFolder(sequence[index + 1]);
    },

    detailPreviewPairs(folderName, previewFolder) {
      if (this.galleryViewMode === "pair") {
        return (this.gallery.items || [])
          .filter((item) => item.folder_name === folderName)
          .map((item) => ({
            pair_index: Number(item.pair_index) || 0,
            image: item.image || {
              small_thumb_url: item.small_thumb_url,
              thumb_url: item.thumb_url,
              url: item.preview_url,
              width: item.width,
              height: item.height,
            },
            livephoto: item.livephoto || null,
            preview_url: this.galleryPairImageUrl(item),
            preview_kind: item.preview_kind || (item.has_livephoto ? "paired" : "image"),
            complete: !!(item.has_images && item.has_livephoto),
            display_ratio: item.display_ratio || "1 / 1",
            promote_preview: false,
          }));
      }
      const seenIndices = new Set();
      const tiles = (previewFolder?.preview_tiles || []).map((tile, index) => ({
        pair_index: Number(tile.pair_index) || index + 1,
        image: {
          ...tile,
          url: this.galleryTileUrl(tile),
        },
        livephoto: null,
        preview_url: this.galleryTileUrl(tile),
        preview_kind: "image",
        complete: false,
        display_ratio: this.assetRatio(tile),
        promote_preview: false,
        placeholder: !this.galleryTileUrl(tile),
      })).filter(tile => {
        if (seenIndices.has(tile.pair_index)) return false;
        seenIndices.add(tile.pair_index);
        return true;
      });
      const fallbackRatios = tiles.map((tile) => tile.display_ratio).filter(Boolean);
      const fallbackRatio = fallbackRatios[0] || "1 / 1";
      const expectedCount = Math.max(
        tiles.length,
        Number(previewFolder?.image_count || 0) || 0,
        Number(previewFolder?.livephoto_count || 0) || 0,
        Number(previewFolder?.asset_count || 0) || 0,
        previewFolder ? 0 : this.resolveDetailColumns(),
      );
      let nextIndex = 1;
      for (let index = tiles.length; index < expectedCount; index += 1) {
        while (seenIndices.has(nextIndex)) nextIndex += 1;
        const pairIndex = nextIndex++;
        seenIndices.add(pairIndex);
        const displayRatio = fallbackRatios[index % Math.max(1, fallbackRatios.length)] || fallbackRatio;
        tiles.push({
          pair_index: pairIndex,
          image: null,
          livephoto: null,
          preview_url: "",
          preview_kind: "placeholder",
          complete: false,
          display_ratio: displayRatio,
          promote_preview: false,
          placeholder: true,
        });
      }
      return tiles;
    },

    normalizeDetailPairs(pairs, promote = false, previousPairs = []) {
      const previousByIndex = new Map(
        (previousPairs || []).map((pair) => [Number(pair?.pair_index || 0), pair]),
      );
      return (pairs || []).map((pair) => {
        const previous = previousByIndex.get(Number(pair?.pair_index || 0));
        return {
          ...pair,
          promote_preview: !!promote || !!previous?.promote_preview,
          __appearing: !previous,
        };
      });
    },

    assetRatio(asset) {
      const width = Number(asset?.width || 0);
      const height = Number(asset?.height || 0);
      if (width > 0 && height > 0) {
        return `${width} / ${height}`;
      }
      return "1 / 1";
    },

    videoPoster(url) {
      if (!url || this.immichQuality === "save" || window.immichImages?.economical()) return url || "";
      return window.immichImages?.large(url) || url;
    },

    detailPairPreviewUrl(pair) {
      if (pair?.placeholder) {
        return "";
      }
      return pickThumbUrl([pair?.image, pair?.livephoto]);
    },

    openPair(pairIndex) {
      const sequence = this.buildDetailViewerSequence();
      const key = `${this.detail.folder?.folder_name || ""}::${pairIndex}`;
      const index = sequence.findIndex(item => item.pair.item_key === key);
      if (index < 0) return;
      this.viewerSource = "detail";
      if (!this.viewer.open) this.rememberViewerMotionOrigin(sequence[index]);
      this.viewerSequence = sequence;
      this.viewerIndex = index;
      this.openViewerEntry(sequence[index]);
    },

    async openViewerEntry(entry, preservePlayback = false, startImmediately = true, switchDirection = "", swipeDirection = 0) {
      this.stopDetailPreview();
      if (!entry?.pair) return;
      this.cancelPendingViewerEntry();
      const requestId = this.viewerEntryRequestId;
      const resources = typeof window !== "undefined" ? window.galleryImageResources : null;
      const previews = this.viewerImageCandidates(entry.pair);
      const videoUrl = entry.pair.livephoto?.url;
      // Reuse actual decoded pixels before publishing a pending entry to Alpine.
      // A warm switch can update the whole stage in the same input turn.
      const recent = recentViewerOriginals.get(entry.pair.image?.url);
      const sizes = globalThis.window?.immichImages;
      const canReuseOriginal = recent && (sizes?.mode === "original"
        || !sizes?.managed?.(this.detailPairPreviewUrl(entry.pair)));
      let readyUrl = canReuseOriginal ? recent.src : previews.find(url => resources?.ready?.(url)) || "";
      if (!readyUrl && resources?.prepare && (previews.length || videoUrl)) {
        this.viewerPendingEntry = entry;
        // Keep the displayed nodes and blob URL alive while preparing the next frame.
        for (const url of previews) {
          const task = resources.prepare(url);
          this.viewerEntryCancel = task.cancel;
          const ready = await task.promise;
          if (requestId !== this.viewerEntryRequestId) return;
          if (ready) {
            readyUrl = url;
            break;
          }
        }
        if (!readyUrl && videoUrl) {
          // Unpaired videos may have no cover, or preview_url may be the video itself.
          const frame = this.prepareViewerVideoFrame(videoUrl);
          this.viewerEntryCancel = frame.cancel;
          const url = await frame.promise;
          if (requestId !== this.viewerEntryRequestId) return;
          if (url) {
            const task = resources.prepare(url);
            this.viewerEntryCancel = task.cancel;
            const ready = await task.promise;
            if (requestId !== this.viewerEntryRequestId) return;
            if (ready) readyUrl = url;
          }
        }
        this.viewerEntryCancel = null;
        if (!readyUrl) {
          this.viewerPendingEntry = null;
          if (swipeDirection && this.viewer.open && !this.viewerGesture.active) {
            this.viewerVerticalDragging = false;
            this.springViewerEdge();
          }
          this.notify("error", videoUrl ? "媒体加载失败" : "图片加载失败", "当前画面已保留，请重试或切换其他图片。");
          return;
        }
      }
      if (swipeDirection && readyUrl) {
        // A second pointer can settle this animated handoff synchronously,
        // including when the neighbor was already decoded at release.
        this.viewerPendingEntry = entry;
        this.viewerEntryCancel = () => this.cancelViewerSwipe();
        await this.animatePreparedViewerSwipe(swipeDirection, readyUrl);
        if (requestId !== this.viewerEntryRequestId) return;
        this.viewerEntryCancel = null;
      }
      this.viewerPendingEntry = null;
      const index = this.viewerSequenceIndexForKey(this.viewerEntryKey(entry));
      if (index < 0 && this.resolvedViewerSequence().length) return;
      if (index >= 0) this.viewerIndex = index;
      this.viewerPreparedPreview = readyUrl;
      this.viewerHandoff = readyUrl ? {key: this.viewerEntryKey(entry), url: readyUrl} : null;
      this.commitViewerEntry(entry, preservePlayback, startImmediately, swipeDirection && readyUrl ? "" : switchDirection);
    },

    viewerImageCandidates(pair) {
      const videoUrl = pair?.livephoto?.url;
      const url = this.detailPairPreviewUrl(pair);
      const sizes = typeof window !== "undefined" && window.immichImages;
      const large = sizes?.managed?.(url) && !sizes.economical() ? sizes.large(url) : url;
      const resources = typeof window !== "undefined" && window.galleryImageResources;
      const first = large !== url && !resources?.ready?.(large)
        && (resources?.ready?.(url) || !(this.viewer.open || this.detail?.open)) ? url : large;
      return [...new Set([first, large, url, pair?.preview_url, pair?.image?.url]
        .filter(url => url && url !== videoUrl && !/\.(mp4|webm|mov|m4v)(?:[?#]|$)/i.test(url)))];
    },

    prepareViewerVideoFrame(url) {
      const video = document.createElement("video");
      let resolve, settled = false, timer = null;
      const promise = new Promise(done => { resolve = done; });
      const finish = (frame = "") => {
        if (settled) return;
        settled = true;
        if (timer !== null) window.clearTimeout(timer);
        video.onloadeddata = video.onerror = null;
        video.pause();
        video.removeAttribute("src");
        video.load();
        resolve(frame);
      };
      video.preload = "auto";
      video.muted = true;
      video.playsInline = true;
      video.crossOrigin = "anonymous";
      video.onloadeddata = () => {
        if (settled || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        try {
          const canvas = document.createElement("canvas");
          const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
          canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
          canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
          canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
          finish(canvas.toDataURL("image/jpeg", 0.88));
        } catch (_) { finish(); }
      };
      video.onerror = () => finish();
      timer = window.setTimeout(() => finish(), 12000);
      video.src = url;
      video.load();
      return {promise, cancel: () => finish()};
    },

    commitViewerEntry(entry, preservePlayback = false, startImmediately = true, switchDirection = "") {
      if (!entry?.pair) {
        return;
      }
      const opening = !this.viewer.open;
      const layerMotion = opening ? this.prepareLayerEntrance("viewer") : 0;
      if (opening) {
        this.cancelTrashCurrentFolder();
        this.viewerToolbarOpen = false;
        if (!layerMotionOrigins.has("viewer")) this.rememberViewerMotionOrigin(entry);
      }
      if (this.viewerCloseTimer) {
        window.clearTimeout(this.viewerCloseTimer);
        this.viewerCloseTimer = null;
      }
      this.viewerClosing = false;
      this.pauseCurrentViewerMedia(true);
      const pair = entry.pair;
      if (this.viewerHandoff?.key !== this.viewerEntryKey(entry)) this.viewerHandoff = null;
      this.viewerToken += 1;
      const shouldShowVideo = !!pair.livephoto && !pair.image;
      this.cancelViewerPreviewRetirement();
      this.viewerPreviewRetired = false;
      this.viewerImageReady = !pair.image;
      const sizes = window.immichImages;
      const preview = this.detailPairPreviewUrl(pair);
      const adaptive = sizes?.managed(preview) && pair.image && sizes.mode !== "original"
        && this.viewerPreparedPreview !== pair.image.url;
      this.loadViewerOriginal(adaptive ? "" : pair.image?.url || "");
      if (adaptive && !sizes.economical() && this.viewerPreparedPreview !== sizes.large(preview)
          && window.galleryImageResources?.prepare) {
        const token = this.viewerToken;
        const task = window.galleryImageResources.prepare(sizes.large(preview));
        this.viewerPreviewCancel = task.cancel;
        task.promise.then(ok => {
          if (!ok || token !== this.viewerToken || !this.viewer.open || this.viewerClosing
              || this.viewerImageLoading || this.viewerImageReady) return;
          this.viewerHandoff = {key: this.viewerEntryKey(entry), url: this.viewerPreviewUrl()};
          this.viewerPreparedPreview = sizes.large(preview);
          this.viewerPreviewCancel = null;
        });
      }
      this.viewerImageRevealAfter = Date.now();
      if (this.viewerImageRevealTimer) {
        window.clearTimeout(this.viewerImageRevealTimer);
        this.viewerImageRevealTimer = null;
      }
      this.viewerSwapPending = false;
      this.viewerPendingDirection = "";
      this.viewer = { open: true, pair, folder: entry.folder, showVideo: false };
      this.showViewerPositionHint();
      this.cancelDeleteViewerPair();
      // playbackMode already defaults to once. Keep the user's loop/pause choice.
      this.resetViewerTransform();
      this.setInteracting(320);
      if (opening) this.syncBodyLock();
      this.enterGalleryLayer("viewer", layerMotion);
      if (switchDirection) this.animateViewerSwitch(switchDirection);
      const viewerToken = this.viewerToken;
      this.$nextTick(() => {
        if (!this.viewer.open || viewerToken !== this.viewerToken) return;
        const image = document.querySelector(".viewer-stage-image");
        if (pair.image && image?.complete && image.naturalWidth > 0
            && image.dataset.viewerToken === String(this.viewerToken)) {
          this.viewerMediaLoaded("image", { target: image });
        }
        if (shouldShowVideo) {
          this.scheduleViewerPlaybackStart(260, true);
        } else if (pair.livephoto && pair.image && !this.viewerSwapPending && startImmediately) {
          this.scheduleViewerPlaybackStart(260);
        }
        // Warm one neighbor on each side. Never speculate on original files.
        const resources = window.galleryImageResources;
        const neighbors = [-1, 1].map(direction => this.viewerNeighborUrl(direction)).filter(Boolean);
        if (resources?.setNeighbors) resources.setNeighbors(neighbors);
        else for (const url of neighbors) resources?.warm?.(url);
      });
    },

    scheduleViewerPlaybackStart(delay = 180, allowVideoOnly = false) {
      if (!this.viewer.pair?.livephoto || (!allowVideoOnly && !this.viewer.pair?.image) || this.playbackMode === "pause") {
        return;
      }
      if (this.viewerPlaybackTimer) {
        window.clearTimeout(this.viewerPlaybackTimer);
      }
      if (this.viewerDeferredTimer) {
        window.clearTimeout(this.viewerDeferredTimer);
        this.viewerDeferredTimer = null;
      }
      const folderName = this.viewer.folder?.folder_name;
      const pairIndex = this.viewer.pair?.pair_index;
      const viewerToken = this.viewerToken;
      this.viewerPlaybackTimer = window.setTimeout(() => {
        this.viewerPlaybackTimer = null;
        if (!this.viewer.open) {
          return;
        }
        if (this.viewerToken !== viewerToken || this.viewer.folder?.folder_name !== folderName || this.viewer.pair?.pair_index !== pairIndex) {
          return;
        }
        const video = document.querySelector(".viewer-video");
        if (!video || video.dataset.viewerToken !== String(viewerToken)) {
          return;
        }
        this.$nextTick(() => this.applyPlaybackMode(video, true));
      }, delay);
    },

    openGalleryPair(item) {
      const sequence = this.buildGalleryViewerSequence();
      const itemKey = item.item_key || `${item.folder_name}::${item.pair_index}`;
      const index = sequence.findIndex((entry) => this.viewerEntryKey(entry) === itemKey);
      this.viewerSource = "gallery";
      if (!this.viewer.open) this.rememberViewerMotionOrigin({ folder: item, pair: item });
      if (index >= 0) {
        this.viewerSequence = sequence;
        this.viewerIndex = index;
        this.openViewerEntry(sequence[index]);
        return;
      }
      this.viewerSequence = [
        {
          pair: {
            item_key: itemKey,
            pair_index: item.pair_index,
            image: item.image,
            livephoto: item.livephoto,
            preview_url: item.preview_url,
            preview_kind: item.preview_kind,
            complete: !!(item.image && item.livephoto),
          },
          folder: {
            folder_name: item.folder_name,
            title: item.title,
            pub_time: item.pub_time,
          },
        },
      ];
      this.viewerIndex = 0;
      this.openViewerEntry(this.viewerSequence[0]);
    },

    buildDetailViewerSequence() {
      // Build a snapshot without creating reactive proxies for every offscreen
      // asset. Alpine still observes the published sequence and active entry.
      const pairs = this.detail.pairs || [];
      const folder = this.detail.folder;
      const folderName = folder?.folder_name || "";
      return (globalThis.window?.Alpine?.raw?.(pairs) || pairs)
        .filter(pair => !this.stagedPairTrash.has(this.pairDeleteKey(folderName, pair.pair_index)))
        .map((pair) => ({
          pair: {
            ...pair,
            item_key: `${folderName}::${pair.pair_index}`,
          },
          folder,
        }));
    },

    buildGalleryViewerSequence() {
      const items = this.gallery.items || [];
      return (globalThis.window?.Alpine?.raw?.(items) || items)
        .filter((galleryItem) => !galleryItem.__deleted_placeholder && (galleryItem.image || galleryItem.livephoto))
        .map((galleryItem) => ({
          pair: {
            item_key: galleryItem.item_key || `${galleryItem.folder_name}::${galleryItem.pair_index}`,
            pair_index: galleryItem.pair_index,
            image: galleryItem.image,
            livephoto: galleryItem.livephoto,
            preview_url: galleryItem.preview_url,
            preview_kind: galleryItem.preview_kind,
            complete: !!(galleryItem.image && galleryItem.livephoto),
          },
          folder: {
            folder_name: galleryItem.folder_name,
            title: galleryItem.title,
            pub_time: galleryItem.pub_time,
          },
        }));
    },

    viewerEntryKey(entry) {
      if (!entry) {
        return "";
      }
      return (
        entry.pair?.item_key ||
        `${entry.folder?.folder_name || this.viewer.folder?.folder_name || ""}::${entry.pair?.pair_index || 0}`
      );
    },

    currentViewerEntryKey() {
      return (
        this.viewer.pair?.item_key ||
        `${this.viewer.folder?.folder_name || ""}::${this.viewer.pair?.pair_index || 0}`
      );
    },

    resolvedViewerSequence() {
      return this.viewerSequence || [];
    },

    openViewerFolder() {
      const folderName = this.viewer.folder?.folder_name;
      if (!folderName) {
        return;
      }
      this.closeViewer();
      window.requestAnimationFrame(() => {
        this.openFolder(folderName);
      });
    },

    closeDetail(skipAnimation = false) {
      this.stopDetailPreview();
      detailFetchController?.abort();
      detailFetchController = null;
      if (this.viewer.open || this.viewerPendingEntry || this.viewerClosing) {
        // A parent leaving cannot be a stable return target for its child.
        this.closeViewer(true);
      }
      const motionGeneration = this.prepareLayerExit("detail");
      if (!this.detail.open && !this.detailClosing) {
        this.layerMotionEngine()?.cancel("detail");
        return;
      }
      this.cancelTrashCurrentFolder();
      this.cancelDeleteViewerPair();
      if (this.detailCloseTimer) {
        window.clearTimeout(this.detailCloseTimer);
        this.detailCloseTimer = null;
      }
      this.detailRequestId += 1;
      this.detailLoading = false;
      this.detailClosing = !skipAnimation;
      this.detail = { ...this.detail, open: false };
      const finalizeClose = () => {
        if (this.detail.open || layerMotionGenerations.detail !== motionGeneration) return;
        document.querySelectorAll(".detail-thumb img").forEach((image) => image.removeAttribute("src"));
        document.querySelectorAll(".detail-thumb video, .detail-video-grid video").forEach((video) => {
          video.pause();
          video.removeAttribute("src");
          video.load();
        });
        this.detailClosing = false;
        this.releaseFinishedPairCards();
        this.detail = { open: false, pairs: [], folder: null, videos: [] };
        this.detailTextExpanded = false;
        this.detailTextOverflowing = false;
        this.resetDetailWindow();
        this.detailCloseTimer = null;
        this.syncBodyLock();
      };
      this.syncBodyLock();
      if (!this.finishGalleryLayer("detail", motionGeneration, finalizeClose, skipAnimation)) {
        this.detailCloseTimer = window.setTimeout(finalizeClose, 260);
      }
    },

    cancelPendingViewerEntry(preserveSwipe = false) {
      this.viewerEntryRequestId += 1;
      if (!preserveSwipe || !this.freezeViewerSwipe()) this.viewerEntryCancel?.();
      this.viewerEntryCancel = null;
      this.viewerPendingEntry = null;
    },

    closeViewer(skipAnimation = false) {
      const motionGeneration = this.prepareLayerExit("viewer");
      const keepSwipe = !skipAnimation && (this.viewerSwipeHeld || !!this.viewerSwipeFinish);
      this.cancelPendingViewerEntry(keepSwipe);
      const entryRequestId = this.viewerEntryRequestId;
      if (!keepSwipe) this.cancelViewerSwipe();
      this.cancelViewerEdgeBounce();
      this.cancelViewerOriginal();
      this.viewerImageLoading = false;
      this.hideViewerPositionHint();
      if (this.viewerToolbarHideTimer) window.clearTimeout(this.viewerToolbarHideTimer);
      this.viewerToolbarHideTimer = null;
      this.viewerToolbarOpen = false;
      this.cancelViewerPreviewRetirement();
      if (!this.viewer.open && !this.viewerClosing) {
        this.viewerHandoff = null;
        this.cancelViewerSwipe();
        this.layerMotionEngine()?.cancel("viewer");
        return;
      }
      if (this.viewerCloseTimer) {
        window.clearTimeout(this.viewerCloseTimer);
        this.viewerCloseTimer = null;
      }
      this.pauseCurrentViewerMedia(false, true);
      this.cancelDeleteViewerPair();
      this.viewerSwapPending = false;
      this.viewerPendingDirection = "";
      this.viewerNavigationLockedUntil = 0;
      this.viewerClosing = !skipAnimation;
      this.viewer = { ...this.viewer, open: false };
      const finalizeClose = () => {
        if (this.viewer.open || layerMotionGenerations.viewer !== motionGeneration) return;
        const pendingReopen = this.viewerEntryRequestId !== entryRequestId && !!this.viewerPendingEntry;
        this.viewerImageReady = false;
        this.viewerImageSource = "";
        this.viewerImageProgress = null;
        this.viewerPreparedPreview = "";
        this.viewerHandoff = null;
        this.pauseCurrentViewerMedia(true);
        this.resetViewerTransform();
        this.viewer = { open: false, pair: null, folder: null, showVideo: false };
        // A newer click can still be decoding its first frame after the old
        // exit ends. Release outgoing pixels without erasing its navigation.
        if (!pendingReopen) {
          this.viewerSource = "detail";
          this.viewerSequence = [];
          this.viewerIndex = 0;
          layerMotionOrigins.delete("viewer");
        }
        this.viewerNavigationLockedUntil = 0;
        this.viewerClosing = false;
        this.viewerCloseTimer = null;
        this.syncBodyLock();
      };
      this.syncBodyLock();
      if (!this.finishGalleryLayer("viewer", motionGeneration, finalizeClose, skipAnimation)) {
        this.viewerCloseTimer = window.setTimeout(finalizeClose, 240);
      }
    },

    syncBodyLock() {
      const locked = this.videoNote.open || this.videoNoteClosing || this.detail.open || this.viewer.open || this.detailClosing || this.viewerClosing || this.taskInspector.open || this.taskInspectorClosing || this.sourcePreview.open || this.sourcePreviewClosing;
      const html = document.documentElement;
      const body = document.body;
      const locking = locked && this.bodyLockTop === null;
      const layoutWidth = locking ? body.getBoundingClientRect().width : 0;
      const lockTop = locking ? (window.scrollY || window.pageYOffset || 0) : 0;
      body.classList.toggle("detail-layer-open", this.detail.open || this.detailClosing || this.taskInspector.open || this.taskInspectorClosing || this.sourcePreview.open || this.sourcePreviewClosing);
      body.classList.toggle("viewer-layer-open", this.videoNote.open || this.videoNoteClosing || this.viewer.open || this.viewerClosing);
      body.classList.toggle("overlay-locked", locked);
      if (locked) {
        if (this.bodyLockTop !== null) {
          return;
        }
        this.bodyLockTop = lockTop;
        this.bodyLockPaddingRight = body.style.paddingRight || "";
        this.bodyLockStyles = {
          htmlOverflow: html.style.overflow || "",
          htmlScrollbarGutter: html.style.scrollbarGutter || "",
          bodyOverflow: body.style.overflow || "",
          bodyScrollbarGutter: body.style.scrollbarGutter || "",
          bodyPosition: body.style.position || "",
          bodyTop: body.style.top || "",
          bodyLeft: body.style.left || "",
          bodyRight: body.style.right || "",
          bodyWidth: body.style.width || "",
          bodyPaddingRight: body.style.paddingRight || "",
        };
        html.style.overflow = "hidden";
        html.style.scrollbarGutter = "auto";
        body.style.scrollbarGutter = "auto";
        body.style.overflow = "hidden";
        body.style.position = "fixed";
        body.style.top = `-${lockTop}px`;
        body.style.left = "0";
        body.style.right = "auto";
        // Keep the original scrollbar allowance without freezing the viewport
        // width through resize/orientation changes while a dialog is open.
        const scrollbarAllowance = Math.max(0, (window.innerWidth || layoutWidth) - layoutWidth);
        body.style.width = `calc(100% - ${scrollbarAllowance}px)`;
        return;
      }
      if (this.bodyLockTop === null) {
        return;
      }
      const scrollTop = this.bodyLockTop;
      const previousStyles = this.bodyLockStyles || {};
      html.classList.add("scroll-restore-instant");
      html.style.overflow = previousStyles.htmlOverflow || "";
      html.style.scrollbarGutter = previousStyles.htmlScrollbarGutter || "";
      body.style.overflow = previousStyles.bodyOverflow || "";
      body.style.scrollbarGutter = previousStyles.bodyScrollbarGutter || "";
      body.style.position = previousStyles.bodyPosition || "";
      body.style.top = previousStyles.bodyTop || "";
      body.style.left = previousStyles.bodyLeft || "";
      body.style.right = previousStyles.bodyRight || "";
      body.style.width = previousStyles.bodyWidth || "";
      body.style.paddingRight = previousStyles.bodyPaddingRight ?? (this.bodyLockPaddingRight || "");
      this.bodyLockTop = null;
      this.bodyLockPaddingRight = "";
      this.bodyLockStyles = null;
      if (scrollTop !== null) {
        window.scrollTo(0, scrollTop);
        document.documentElement.scrollTop = scrollTop;
        document.body.scrollTop = scrollTop;
      }
      if (collapseAfterUnlock || this.deletedGalleryTimer !== null) this.schedulePlaceholderCollapse();
      const removeInstantRestore = () => html.classList.remove("scroll-restore-instant");
      if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(removeInstantRestore);
      } else {
        window.setTimeout(removeInstantRestore, 0);
      }
    },

    cloneDetailPayload(payload) {
      return {
        open: false,
        pairs: (payload?.pairs || []).map((pair) => ({ ...pair })),
        folder: payload?.folder ? { ...payload.folder } : null,
        videos: (payload?.videos || []).map((video) => ({ ...video })),
      };
    },

    cachedDetail(folderName) {
      const cached = this.detailCache[folderName];
      if (!cached) {
        return null;
      }
      this.touchDetailCache(folderName);
      return this.cloneDetailPayload(cached);
    },

    cacheDetailPayload(folderName, payload) {
      if (!folderName || !payload?.folder || this.deletedFolders[folderName]) {
        return;
      }
      const nextCache = {
        ...this.detailCache,
        [folderName]: this.cloneDetailPayload({ ...payload, pairs: (payload.pairs || []).filter(pair => !this.deletedPairs[this.pairDeleteKey(folderName, pair.pair_index)]) }),
      };
      const nextOrder = [...(this.detailCacheOrder || []).filter((key) => key !== folderName), folderName];
      while (nextOrder.length > this.detailCacheLimit) {
        delete nextCache[nextOrder.shift()];
      }
      this.detailCache = nextCache;
      this.detailCacheOrder = nextOrder;
    },

    touchDetailCache(folderName) {
      if (!folderName || !this.detailCache[folderName]) {
        return;
      }
      const nextOrder = [...(this.detailCacheOrder || []).filter((key) => key !== folderName), folderName];
      const nextCache = { ...this.detailCache };
      while (nextOrder.length > this.detailCacheLimit) {
        delete nextCache[nextOrder.shift()];
      }
      this.detailCache = nextCache;
      this.detailCacheOrder = nextOrder;
    },

    invalidateDetailCache(folderName) {
      if (!folderName || !this.detailCache[folderName]) {
        return;
      }
      const nextCache = { ...this.detailCache };
      delete nextCache[folderName];
      this.detailCache = nextCache;
      this.detailCacheOrder = (this.detailCacheOrder || []).filter((key) => key !== folderName);
    },

    updateCachedDetailFavorite(folderName, favorite) {
      const cached = this.detailCache[folderName];
      if (!cached?.folder) {
        return;
      }
      this.detailCache = {
        ...this.detailCache,
        [folderName]: {
          ...cached,
          folder: { ...cached.folder, is_favorite: favorite },
        },
      };
    },

    removeCachedDetailPair(folderName, pairIndex) {
      const cached = this.detailCache[folderName];
      if (!cached) {
        return;
      }
      const pairs = (cached.pairs || []).filter((pair) => Number(pair.pair_index) !== Number(pairIndex));
      const removedPair = (cached.pairs || []).find((pair) => Number(pair.pair_index) === Number(pairIndex));
      const delta = this.pairAssetDelta(removedPair);
      const folder = cached.folder
        ? {
            ...cached.folder,
            image_count: Math.max(0, (cached.folder.image_count || 0) - delta.images),
            livephoto_count: Math.max(0, (cached.folder.livephoto_count || 0) - delta.livephotos),
            asset_count: Math.max(0, (cached.folder.asset_count || 0) - delta.total),
          }
        : cached.folder;
      this.detailCache = {
        ...this.detailCache,
        [folderName]: { ...cached, pairs, folder },
      };
    },

    hoverPreview(video, shouldPlay) {
      if (!video) return;
      if (shouldPlay) {
        video.play().catch(() => {});
        return;
      }
      video.pause();
      video.currentTime = 0;
    },

    startHoverPreview(event) {
      // A card appearing under a stationary cursor is not a preview request.
      if (!this.hoverPreviewEnabled || event.pointerType !== "mouse"
          || this.hoverPreviewCard === event.currentTarget || this.viewer.open || this.detailClosing) {
        return;
      }
      if (this.hoverPreviewTimer) {
        window.clearTimeout(this.hoverPreviewTimer);
        this.hoverPreviewTimer = null;
      }
      const card = event.currentTarget;
      this.hoverPreviewCard = card;
      this.hoverPreviewTimer = window.setTimeout(() => {
        if (this.hoverPreviewCard === card) {
          this.loadHoverPreview(card);
        }
      }, 380);
    },

    loadHoverPreview(card, coverUrl = "") {
      let video = card.querySelector(".hover-preview-video");
      if (coverUrl) {
        // A large gallery only needs a decoder for the hovered card. Keep
        // its existing photo below the player until a frame is ready.
        if (!video) {
          video = document.createElement("video");
          video.className = "hover-preview-video hidden";
          video.dataset.coverVideo = "1";
          video.setAttribute("aria-hidden", "true");
          video.defaultMuted = true;
          video.volume = 0;
          video.disablePictureInPicture = true;
          card.querySelector(".photo-visual").append(video);
        }
        video.dataset.src = coverUrl;
      }
      const src = video?.dataset?.src || "";
      if (!video || !src) {
        return;
      }
      video.__hoverRetireCancel?.();
      if (this.hoverPreviewLoadCard && this.hoverPreviewLoadCard !== card) {
        this.stopHoverPreviewByCard(this.hoverPreviewLoadCard);
      }
      this.hoverPreviewLoadCard = card;
      const request = video.__hoverPlayRequest = (video.__hoverPlayRequest || 0) + 1;
      video.muted = true;
      video.playsInline = true;
      video.loop = false;
      video.preload = "auto";
      if (!video.dataset.loaded || video.getAttribute("src") !== src) {
        video.src = src;
        video.dataset.loaded = "1";
        video.load();
      }
      try {
        video.currentTime = 0;
      } catch (_error) {
        // Some browsers reject currentTime before metadata is available.
      }
      video.onended = () => this.stopHoverPreviewByCard(card);
      video.onerror = () => this.stopHoverPreviewByCard(card);
      video.onpause = () => {
        if (video.ended && this.hoverPreviewLoadCard === card) {
          this.stopHoverPreviewByCard(card);
        }
      };
      const play = () => {
        if (this.hoverPreviewLoadCard !== card || video.__hoverPlayRequest !== request) {
          return;
        }
        video.currentTime = 0;
        video.play().then(() => {
          if (this.hoverPreviewLoadCard !== card || video.__hoverPlayRequest !== request || video.readyState < 2) return;
          // The static image remains underneath the video during its fade-in/out.
          video.classList.remove("hidden");
        }).catch(() => {
          if (this.hoverPreviewLoadCard === card && video.__hoverPlayRequest === request) this.stopHoverPreviewByCard(card);
        });
      };
      if (video.readyState >= 2) {
        play();
      } else {
        video.onloadeddata = play;
      }
    },

    stopHoverPreview(event) {
      if (this.hoverPreviewTimer) {
        window.clearTimeout(this.hoverPreviewTimer);
        this.hoverPreviewTimer = null;
      }
      this.hoverPreviewCard = null;
      this.stopHoverPreviewByCard(event.currentTarget);
    },

    scheduleHoverPreview(event) {
      if (!this.hoverPreviewEnabled || this.compactViewport) {
        return;
      }
      const card = event.currentTarget;
      if (this.hoverPreviewTimer) {
        window.clearTimeout(this.hoverPreviewTimer);
      }
      this.hoverPreviewCard = card;
      this.hoverPreviewTimer = window.setTimeout(() => {
        if (this.hoverPreviewCard === card) {
          this.loadHoverPreview(card);
        }
      }, 420);
    },

    cancelScheduledHoverPreview(event) {
      const card = event.currentTarget;
      if (this.hoverPreviewTimer && this.hoverPreviewCard === card) {
        window.clearTimeout(this.hoverPreviewTimer);
        this.hoverPreviewTimer = null;
      }
      this.hoverPreviewCard = null;
      this.stopHoverPreviewByCard(card);
    },

    stopHoverPreviewByCard(card) {
      const video = card.querySelector(".hover-preview-video");
      const image = card.querySelector(".hover-preview-image");
      const wasActive = this.hoverPreviewLoadCard === card;
      if (wasActive) {
        this.hoverPreviewLoadCard = null;
      }
      if (video) {
        const retiring = !!video.__hoverRetireCancel;
        video.__hoverRetireCancel?.();
        const request = video.__hoverPlayRequest = (video.__hoverPlayRequest || 0) + 1;
        const opacity = Number.parseFloat(window.getComputedStyle?.(video)?.opacity);
        const wasVisible = retiring || !video.classList.contains("hidden") || opacity > 0.001;
        video.onloadeddata = null;
        video.onended = null;
        video.onerror = null;
        video.onpause = null;
        video.pause();
        video.classList.add("hidden");
        let released = false;
        const release = () => {
          if (released || video.__hoverPlayRequest !== request) return;
          released = true;
          video.__hoverRetireCancel?.();
          try { video.currentTime = 0; } catch (_) {}
          video.removeAttribute("src");
          video.removeAttribute("data-loaded");
          video.load();
          if (video.dataset.coverVideo) video.remove();
        };
        if (!wasVisible || video.isConnected === false || document.hidden
            || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
          release();
        } else {
          // Keep the paused decoded frame through the opacity fade. Resetting
          // src/currentTime first would fade a blank or first video frame.
          const ended = event => {
            if (event.target === video && event.propertyName === "opacity") release();
          };
          const timer = window.setTimeout(release, 220);
          video.addEventListener?.("transitionend", ended);
          video.__hoverRetireCancel = () => {
            window.clearTimeout(timer);
            video.removeEventListener?.("transitionend", ended);
            video.__hoverRetireCancel = null;
          };
        }
      }
      if (image) {
        image.classList.remove("hidden");
      }
    },

    playbackModeLabel() {
      return {
        loop: "循环",
        once: "仅播放一次",
        pause: "不播放",
      }[this.playbackMode] || "循环";
    },

    availableMonths() {
      // The metadata endpoint returns descending months, while year keys may
      // enumerate in ascending order. Both controls need one chronological scale.
      const years = this.meta.years;
      if (!years) return [];
      // refreshMeta replaces the years object. Pointer moves and labels share
      // one sorted scale until that happens.
      if (!monthLists.has(years)) {
        monthLists.set(years, Object.values(years).flat()
          .filter(month => /^\d{4}-(0[1-9]|1[0-2])$/.test(month)).sort());
      }
      return monthLists.get(years);
    },

    currentMonthLabel(month) {
      if (!month) return "全部时间";
      const [year, monthValue] = month.split("-");
      return `${year}年${Number(monthValue)}月`;
    },

    timeRangeLabel() {
      const months = this.availableMonths();
      if (!months.length) {
        return "全部时间";
      }
      if (this.randomModeActive()) {
        return "随机排序";
      }
      const startMonth = this.timeFilterApplied.startMonth;
      const endMonth = this.timeFilterApplied.endMonth;
      if (!startMonth || !endMonth) {
        return "全部时间";
      }
      if (startMonth === endMonth) {
        return this.currentMonthLabel(startMonth);
      }
      return `${this.currentMonthLabel(startMonth)} 至 ${this.currentMonthLabel(endMonth)}`;
    },

    timeFilterActive() {
      return !!(this.timeFilterApplied.startMonth || this.timeFilterApplied.endMonth);
    },

    timeSortLabel() {
      return {
        desc: "最新发布",
        asc: "最早发布",
        random: "随机排序",
        imported: "最近入库",
        relevance: "相关度",
      }[this.currentGallerySort()] || "最近入库";
    },

    toggleTimeFilter() {
      this.timeFilterOpen = !this.timeFilterOpen;
      if (this.timeFilterOpen) {
        this.syncTimeFilterDraft();
      }
    },

    syncTimeFilterDraft() {
      const months = this.availableMonths();
      if (!months.length) {
        this.timeFilterDraft = { startIndex: 0, endIndex: 0 };
        return;
      }
      const startMonth = this.timeFilterApplied.startMonth || months[0];
      const endMonth = this.timeFilterApplied.endMonth || months[months.length - 1];
      const startIndex = Math.max(months.indexOf(startMonth), 0);
      const endIndex = Math.max(months.indexOf(endMonth), startIndex);
      this.timeFilterDraft = { startIndex, endIndex };
    },

    selectFilterMonth(field, value) {
      const index = Number(value);
      if (!Number.isInteger(index) || index < 0 || index >= this.availableMonths().length) return;
      const { startIndex, endIndex } = this.timeFilterDraft;
      this.timeFilterDraft = field === "startIndex"
        ? { startIndex: index, endIndex: Math.max(endIndex, index) }
        : { startIndex: Math.min(startIndex, index), endIndex: index };
      this.commitTimeFilter();
    },

    timeFilterHandleStyle(handle) {
      const months = this.availableMonths();
      const total = Math.max(months.length - 1, 1);
      const index = handle === "start" ? this.timeFilterDraft.startIndex : this.timeFilterDraft.endIndex;
      const progress = total === 0 ? 0 : index / total;
      return `left: ${Math.round(progress * 1000) / 10}%;`;
    },

    timeFilterRangeStyle() {
      const months = this.availableMonths();
      const total = Math.max(months.length - 1, 1);
      const start = total === 0 ? 0 : this.timeFilterDraft.startIndex / total;
      const end = total === 0 ? 0 : this.timeFilterDraft.endIndex / total;
      return `left: ${Math.round(start * 1000) / 10}%; width: ${Math.max((end - start) * 100, 2)}%;`;
    },

    timeFilterSummary() {
      const months = this.availableMonths();
      if (!months.length) {
        return "暂无可筛选时间";
      }
      const startMonth = months[this.timeFilterDraft.startIndex];
      const endMonth = months[this.timeFilterDraft.endIndex];
      if (!startMonth || !endMonth) {
        return "全部时间";
      }
      if (startMonth === endMonth) {
        return this.currentMonthLabel(startMonth);
      }
      return `${this.currentMonthLabel(startMonth)} 至 ${this.currentMonthLabel(endMonth)}`;
    },

    timeFilterYearMarks() {
      const months = this.availableMonths();
      const total = Math.max(months.length - 1, 1);
      const entries = [];
      months.forEach((month, index) => {
        const year = month.slice(0, 4);
        if (entries.at(-1)?.year !== year) entries.push({ year, progress: index / total });
      });
      const filtered = [];
      let lastProgress = -1;
      entries.forEach((entry, index) => {
        const isEdge = index === 0 || index === entries.length - 1;
        if (!isEdge && entry.progress - lastProgress < 0.12) {
          return;
        }
        lastProgress = entry.progress;
        filtered.push({
          year: entry.year,
          style: `left: ${Math.round(entry.progress * 1000) / 10}%;`,
        });
      });
      return filtered;
    },

    timeFilterMonthTicks() {
      const months = this.availableMonths();
      const total = Math.max(months.length - 1, 1);
      return months.map((month, index) => ({
        month,
        style: `left: ${Math.round((index / total) * 1000) / 10}%;`,
      }));
    },

    timeFilterPointerDown(event, handle) {
      event.preventDefault();
      this.timeFilterDrag = { active: true, handle };
      this.updateTimeFilterFromPoint(event.clientX);
    },

    timeFilterPointerMove(event) {
      if (!this.timeFilterDrag.active) {
        return;
      }
      this.updateTimeFilterFromPoint(event.clientX);
    },

    finishTimeFilterDrag() {
      if (!this.timeFilterDrag.active) {
        return;
      }
      this.timeFilterDrag = { active: false, handle: null };
      this.commitTimeFilter();
    },

    updateTimeFilterFromPoint(clientX) {
      const zone = document.querySelector(".time-filter-track");
      const months = this.availableMonths();
      if (!zone || !months.length) {
        return;
      }
      const rect = zone.getBoundingClientRect();
      const relative = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(rect.width, 1)));
      const index = Math.round(relative * Math.max(months.length - 1, 1));
      if (this.timeFilterDrag.handle === "start") {
        this.timeFilterDraft.startIndex = Math.min(index, this.timeFilterDraft.endIndex);
        return;
      }
      this.timeFilterDraft.endIndex = Math.max(index, this.timeFilterDraft.startIndex);
    },

    timeFilterWheel(event) {
      const months = this.availableMonths();
      if (months.length <= 1) {
        return;
      }
      event.preventDefault();
      const step = event.deltaY > 0 ? 1 : -1;
      if (event.shiftKey) {
        this.timeFilterDraft.endIndex = Math.max(
          this.timeFilterDraft.startIndex,
          Math.min(months.length - 1, this.timeFilterDraft.endIndex + step),
        );
      } else {
        const span = this.timeFilterDraft.endIndex - this.timeFilterDraft.startIndex;
        let nextStart = Math.max(0, Math.min(months.length - 1 - span, this.timeFilterDraft.startIndex + step));
        let nextEnd = nextStart + span;
        if (nextEnd > months.length - 1) {
          nextEnd = months.length - 1;
          nextStart = Math.max(0, nextEnd - span);
        }
        this.timeFilterDraft.startIndex = nextStart;
        this.timeFilterDraft.endIndex = nextEnd;
      }
      this.scheduleTimeFilterCommit({clientX: event.clientX, clientY: event.clientY});
    },

    scheduleTimeFilterCommit(origin) {
      if (this.timeFilterApplyTimer) {
        window.clearTimeout(this.timeFilterApplyTimer);
      }
      this.timeFilterApplyTimer = window.setTimeout(() => {
        this.commitTimeFilter(origin);
      }, 140);
    },

    async commitTimeFilter(origin) {
      if (this.timeFilterApplyTimer) {
        window.clearTimeout(this.timeFilterApplyTimer);
        this.timeFilterApplyTimer = null;
      }
      const months = this.availableMonths();
      if (!months.length) {
        return;
      }
      const startMonth = months[this.timeFilterDraft.startIndex] || null;
      const endMonth = months[this.timeFilterDraft.endIndex] || null;
      const applyingFullRange = this.timeFilterDraft.startIndex === 0 && this.timeFilterDraft.endIndex === months.length - 1;
      const currentStart = this.timeFilterApplied.startMonth || months[0];
      const currentEnd = this.timeFilterApplied.endMonth || months[months.length - 1];
      if (startMonth === currentStart && endMonth === currentEnd) {
        return;
      }
      this.timeFilterApplied = applyingFullRange
        ? { startMonth: null, endMonth: null }
        : { startMonth, endMonth };
      this.scrollViewTop();
      this.refreshGalleryImmediately(true, true, origin);
    },

    clearTimeFilter() {
      if (!this.timeFilterApplied.startMonth && !this.timeFilterApplied.endMonth) {
        return;
      }
      const months = this.availableMonths();
      this.timeFilterApplied = { startMonth: null, endMonth: null };
      this.timeFilterDraft = { startIndex: 0, endIndex: Math.max(months.length - 1, 0) };
      this.scrollViewTop();
      this.refreshGalleryImmediately(true);
    },

    reviewSourceUrl(item) {
      if (item?.original_url) {
        return item.original_url;
      }
      const dynamicId = item?.source_dynamic_id || item?.top_dynamic_id;
      if (dynamicId && String(dynamicId).startsWith("site:")) {
        return "";
      }
      return dynamicId ? `https://www.bilibili.com/opus/${dynamicId}` : "";
    },

    openReviewSource(item, trigger = null) {
      const url = this.reviewSourceUrl(item);
      if (!url) {
        this.notify("error", "无法打开原始动态", "当前待审核项没有可用的动态编号。");
        return;
      }
      const xhsNote = /^xhs_/.test(item?.folder_name || '') || /^https:\/\/www\.xiaohongshu\.com\/(?:explore|discovery\/item)\//.test(url);
      if (this.settings?.review_source_open_mode === "popup" && !xhsNote) {
        const reviewItem = this.currentView === "review"
          ? (this.reviewItems || []).find((entry) => Number(entry.id) === Number(item?.id))
          : null;
        return this.openSourcePreviewLayer({
          url,
          title: item?.folder_name_candidate || item?.title || "原始内容",
          subtitle: url,
          reviewId: reviewItem ? Number(reviewItem.id) : null,
        }, trigger);
      }
      sourcePreviewRequestToken += 1;
      this.closeMediaContextMenu();
      this.openExternalUrl(url);
    },

    openSourcePreviewLayer(payload, trigger = null) {
      const token = ++sourcePreviewRequestToken;
      this.closeMediaContextMenu();
      // Native event.currentTarget is cleared after dispatch. Keep the control,
      // then measure its new position after the fullscreen viewport has exited.
      const control = trigger?.currentTarget || trigger;
      const context = this.touchBackContextKey();
      const current = () => token === sourcePreviewRequestToken && context === this.touchBackContextKey();
      const open = () => {
        if (!current() || this.currentFullscreenElement()) return false;
        const motion = this.beginSourcePreviewMotion(control);
        this.sourcePreview = { open: true, ...payload };
        this.syncBodyLock();
        this.enterGalleryLayer("source", motion);
        return true;
      };
      if (!this.currentFullscreenElement()) return open();
      return this.exitFullscreenForOverlay().then(open, () => {
        if (!current()) return false;
        const message = "退出全屏后才能预览原帖，请退出全屏后重试。";
        if (this.videoNote.open) this.videoNote.error = message;
        this.notify("error", "无法打开原帖预览", message);
        return false;
      });
    },

    openExternalUrl(url) {
      window.open(url, "_blank", "noopener,noreferrer");
    },

    openSourcePreviewExternal() {
      if (this.sourcePreview.url) {
        this.openExternalUrl(this.sourcePreview.url);
      }
    },

    beginSourcePreviewMotion(trigger = null) {
      const opening = !this.sourcePreview.open;
      window.clearTimeout(this.sourcePreviewCloseTimer);
      this.sourcePreviewCloseTimer = null;
      this.sourcePreviewClosing = false;
      if (!opening) return 0;
      this.rememberControlMotionOrigin("source", trigger);
      return this.prepareLayerEntrance("source");
    },

    closeSourcePreview(skipAnimation = false) {
      sourcePreviewRequestToken += 1;
      if (!this.sourcePreview.open && !this.sourcePreviewClosing) return;
      const generation = this.prepareLayerExit("source");
      window.clearTimeout(this.sourcePreviewCloseTimer);
      this.sourcePreviewCloseTimer = null;
      this.sourcePreviewClosing = !skipAnimation && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      // Keep the iframe URL mounted until its return animation has completed.
      this.sourcePreview = { ...this.sourcePreview, open: false };
      const finish = () => {
        if (this.sourcePreview.open || layerMotionGenerations.source !== generation) return;
        this.sourcePreview = { open: false, url: "", title: "", subtitle: "", reviewId: null };
        this.sourcePreviewClosing = false;
        this.sourcePreviewCloseTimer = null;
        layerMotionOrigins.delete("source");
        this.syncBodyLock();
      };
      this.syncBodyLock();
      if (!this.finishGalleryLayer("source", generation, finish, skipAnimation || !this.sourcePreviewClosing)) {
        this.sourcePreviewCloseTimer = window.setTimeout(finish, 240);
      }
    },

    resolveSourcePreviewReview(action) {
      const reviewId = Number(this.sourcePreview.reviewId);
      if (!reviewId || this.reviewActionId === reviewId) {
        return;
      }
      this.closeSourcePreview();
      if (action === "reject") {
        this.rejectReview(reviewId);
        return;
      }
      this.approveReview(reviewId);
    },

    openTrashSource(item, trigger = null) {
      this.openReviewSource(item.folder || item, trigger);
    },

    cyclePlayback() {
      const index = this.playbackModes.indexOf(this.playbackMode);
      this.playbackMode = this.playbackModes[(index + 1) % this.playbackModes.length];
      this.scheduleIdleWork(() => localStorage.setItem("livephoto_playback_mode", this.playbackMode), 500);
      document.querySelectorAll(".viewer-video").forEach((video) => this.applyPlaybackMode(video, true));
    },

    toggleViewerPlayback() {
      if (!this.viewer.pair?.livephoto) {
        return;
      }
      if (this.viewer.showVideo) {
        this.pauseCurrentViewerMedia(true);
        if (this.viewer.pair?.image) {
          this.viewer.showVideo = false;
        }
        return;
      }
      const video = document.querySelector(".viewer-video");
      if (!video || video.dataset.viewerToken !== String(this.viewerToken)) {
        return;
      }
      this.$nextTick(() => this.applyPlaybackMode(video, true));
    },

    viewerVisibleMedia() {
      if (this.viewer.showVideo) return document.querySelector(".viewer-video:not(.hidden)");
      if (this.viewerVideoFrameReady) return document.querySelector(".viewer-video-frame");
      return document.querySelector(".viewer-stage-image:not(.hidden)")
        || document.querySelector('.viewer-stage-preview[data-preview-ready="1"]');
    },

    pointInsideRect(clientX, clientY, rect) {
      return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
    },

    viewerMediaDisplayRect(stage, media) {
      const stageRect = stage?.getBoundingClientRect?.() || media.getBoundingClientRect();
      const naturalWidth = media.tagName === "VIDEO" ? (media.videoWidth || media.clientWidth)
        : media.tagName === "CANVAS" ? media.width : (media.naturalWidth || media.clientWidth);
      const naturalHeight = media.tagName === "VIDEO" ? (media.videoHeight || media.clientHeight)
        : media.tagName === "CANVAS" ? media.height : (media.naturalHeight || media.clientHeight);
      if (!naturalWidth || !naturalHeight) {
        return media.getBoundingClientRect();
      }
      const scale = Math.min(stageRect.width / naturalWidth, stageRect.height / naturalHeight);
      const displayWidth = naturalWidth * scale;
      const displayHeight = naturalHeight * scale;
      const left = stageRect.left + (stageRect.width - displayWidth) / 2;
      const top = stageRect.top + (stageRect.height - displayHeight) / 2;
      return {
        left,
        top,
        right: left + displayWidth,
        bottom: top + displayHeight,
        width: displayWidth,
        height: displayHeight,
      };
    },

    handleViewerTap(clientX, clientY, stage = null) {
      if (this.viewerZoom > 1.02) {
        return;
      }
      const media = this.viewerVisibleMedia();
      if (media) {
        const mediaRect = this.viewerMediaDisplayRect(stage, media);
        if (this.pointInsideRect(clientX, clientY, mediaRect)) {
          if (this.viewer.pair?.livephoto) {
            this.toggleViewerPlayback();
          }
          return;
        }
      }
      if (stage) {
        const stageRect = stage.getBoundingClientRect();
        if (this.pointInsideRect(clientX, clientY, stageRect)) {
          this.closeViewer();
          return;
        }
      }
      this.closeViewer();
    },

    queueViewerTap(clientX, clientY, stage) {
      if (this.viewerClickTimer) {
        window.clearTimeout(this.viewerClickTimer);
      }
      this.viewerClickTimer = window.setTimeout(() => {
        this.viewerClickTimer = null;
        this.handleViewerTap(clientX, clientY, stage);
      }, 220);
    },

    handleViewerTouchTap(event) {
      const now = Date.now();
      const fitted = this.viewerZoom <= 1.02;
      const media = fitted ? this.viewerVisibleMedia() : null;
      const insideMedia = !!media && this.pointInsideRect(event.clientX, event.clientY,
        this.viewerMediaDisplayRect(event.currentTarget, media));
      // At fit, a Live Photo tap belongs to playback and responds immediately.
      // Pinch provides zoom without delaying or undoing that action.
      if (fitted && insideMedia && this.viewer.pair?.livephoto) {
        window.clearTimeout(this.viewerClickTimer);
        this.viewerClickTimer = null;
        this.viewerTouchTap = null;
        this.toggleViewerPlayback();
        return;
      }
      const previous = this.viewerTouchTap;
      if (previous && previous.token === this.viewerToken && now - previous.at <= 220
          && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) <= 32) {
        window.clearTimeout(this.viewerClickTimer);
        this.viewerClickTimer = null;
        this.viewerTouchTap = null;
        if (this.viewerZoom > 1.02) this.resetViewerTransform();
        else this.setViewerZoomLevel(2, event);
        return;
      }
      this.viewerTouchTap = { x: event.clientX, y: event.clientY, at: now, token: this.viewerToken };
      window.clearTimeout(this.viewerClickTimer);
      this.viewerClickTimer = null;
      // Static image taps and zoomed taps have no single-tap action. Only letterbox
      // dismissal needs to wait for a potential second tap.
      if (fitted && !insideMedia) this.queueViewerTap(event.clientX, event.clientY, event.currentTarget);
    },

    viewerVideoReady(video) {
      if (!this.viewer.open || this.playbackMode === "pause" || video.readyState < 2
          || video.dataset.viewerToken !== String(this.viewerToken)
          || video.dataset.forward !== this.viewer.pair?.livephoto?.url) return;
      this.viewer.showVideo = true;
    },

    viewerVideoFailed(video) {
      if (video.dataset.viewerToken !== String(this.viewerToken)) return;
      this.viewer.showVideo = false;
    },

    playReadyViewerVideo(video) {
      const token = this.viewerToken;
      const request = video.__playbackRequest = (video.__playbackRequest || 0) + 1;
      video.play().then(() => {
        if (token === this.viewerToken && request === video.__playbackRequest) this.viewerVideoReady(video);
      }).catch(() => {
        if (token === this.viewerToken && request === video.__playbackRequest) this.viewerVideoFailed(video);
      });
    },

    holdViewerVideoFrame(video) {
      if (!this.viewer.showVideo || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      const canvas = document.querySelector(".viewer-video-frame");
      if (!canvas) return;
      try {
        const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        this.viewerVideoFrameReady = true;
      } catch (_) { this.clearViewerVideoFrame(); }
    },

    clearViewerVideoFrame() {
      this.viewerVideoFrameReady = false;
      const canvas = document.querySelector(".viewer-video-frame");
      if (canvas) canvas.width = canvas.height = 0;
    },

    applyPlaybackMode(video, restart = false) {
      if (!this.viewer.open || this.viewerClosing) return;
      const forward = video.dataset.forward;
      const hasImage = video.dataset.hasImage === "1";
      const viewerToken = String(this.viewerToken);
      const currentForward = this.viewer.pair?.livephoto?.url || "";
      if (!forward || video.dataset.viewerToken !== viewerToken || forward !== currentForward) return;
      video.loop = false;
      video.onended = null;
      if (this.playbackMode === "pause") {
        video.__playbackRequest = (video.__playbackRequest || 0) + 1;
        this.clearViewerVideoFrame();
        this.viewer.showVideo = false;
        video.pause();
        video.removeAttribute("src");
        video.load();
        video.setAttribute("poster", video.getAttribute("poster") || "");
        return;
      }
      if (!video.src || restart) {
        this.holdViewerVideoFrame(video);
        this.viewer.showVideo = false;
        video.src = forward;
      }
      if (this.playbackMode === "loop") {
        video.loop = true;
        if (restart) video.currentTime = 0;
        this.playReadyViewerVideo(video);
        return;
      }
      if (this.playbackMode === "once") {
        video.onended = () => {
          if (video.dataset.viewerToken !== String(this.viewerToken)) {
            return;
          }
          if (hasImage) {
            this.clearViewerVideoFrame();
            this.viewer.showVideo = false;
          }
        };
        if (restart) video.currentTime = 0;
        this.playReadyViewerVideo(video);
        return;
      }
    },

    replayViewerOnce() {
      if (this.playbackMode !== "once" || !this.viewer.pair?.livephoto || this.viewer.showVideo) {
        return;
      }
      const video = document.querySelector(".viewer-video");
      if (!video || video.dataset.viewerToken !== String(this.viewerToken)) {
        return;
      }
      this.$nextTick(() => this.applyPlaybackMode(video, true));
    },

    viewerSequenceIndexForKey(key, sequence = this.resolvedViewerSequence()) {
      if (!sequence?.length) return -1;
      const cached = viewerSequenceCursors.get(sequence);
      // Pointer moves and neighbor bindings repeatedly ask about the same cursor.
      // Validate its actual entry so in-place edits and deletions cannot reuse a
      // stale index; WeakMap ownership does not retain a closed viewer sequence.
      if (cached?.key === key && this.viewerEntryKey(sequence[cached.index]) === key) return cached.index;
      const cursor = Number(this.viewerIndex);
      for (const index of [cursor, cursor + 1, cursor - 1]) {
        if (Number.isInteger(index) && index >= 0 && index < sequence.length
            && this.viewerEntryKey(sequence[index]) === key) {
          viewerSequenceCursors.set(sequence, { key, index });
          return index;
        }
      }
      const index = sequence.findIndex(entry => this.viewerEntryKey(entry) === key);
      if (index >= 0) viewerSequenceCursors.set(sequence, { key, index });
      return index;
    },

    currentViewerSequenceIndex(sequence = this.resolvedViewerSequence()) {
      const currentKey = this.viewerPendingEntry ? this.viewerEntryKey(this.viewerPendingEntry) : this.currentViewerEntryKey();
      const currentIndex = this.viewerSequenceIndexForKey(currentKey, sequence);
      if (currentIndex >= 0) {
        return currentIndex;
      }
      const fallbackIndex = Number(this.viewerIndex);
      return Number.isInteger(fallbackIndex) && fallbackIndex >= 0 && fallbackIndex < (sequence || []).length
        ? fallbackIndex
        : -1;
    },

    canShowPreviousPair() {
      return !this.viewerSwapPending && this.currentViewerSequenceIndex() > 0;
    },

    canShowNextPair() {
      const sequence = this.resolvedViewerSequence();
      const currentIndex = this.currentViewerSequenceIndex(sequence);
      return !this.viewerSwapPending && currentIndex >= 0 && currentIndex < sequence.length - 1;
    },

    showPreviousPair(fromSwipe = false) {
      if (this.viewerSwapPending) {
        return;
      }
      const sequence = this.resolvedViewerSequence();
      const currentIndex = this.currentViewerSequenceIndex(sequence);
      if (currentIndex <= 0) {
        return;
      }
      this.viewerSequence = sequence;
      return this.openViewerEntry(sequence[currentIndex - 1], true, true, fromSwipe ? "" : "down", fromSwipe ? -1 : 0);
    },

    showNextPair(fromSwipe = false) {
      if (this.viewerSwapPending) {
        return;
      }
      const sequence = this.resolvedViewerSequence();
      const currentIndex = this.currentViewerSequenceIndex(sequence);
      if (currentIndex < 0 || currentIndex >= sequence.length - 1) {
        return;
      }
      this.viewerSequence = sequence;
      return this.openViewerEntry(sequence[currentIndex + 1], true, true, fromSwipe ? "" : "up", fromSwipe ? 1 : 0);
    },

    pauseCurrentViewerMedia(resetSource = false, preserveFrame = false) {
      if (!preserveFrame || resetSource) {
        this.clearViewerVideoFrame();
        this.viewer.showVideo = false;
      }
      if (this.viewerPlaybackTimer) {
        window.clearTimeout(this.viewerPlaybackTimer);
        this.viewerPlaybackTimer = null;
      }
      if (this.viewerDeferredTimer) {
        window.clearTimeout(this.viewerDeferredTimer);
        this.viewerDeferredTimer = null;
      }
      if (this.viewerClickTimer) {
        window.clearTimeout(this.viewerClickTimer);
        this.viewerClickTimer = null;
      }
      document.querySelectorAll(".viewer-video").forEach((video) => {
        video.__playbackRequest = (video.__playbackRequest || 0) + 1;
        video.pause();
        if (!preserveFrame || resetSource) video.currentTime = 0;
        video.onended = null;
        if (resetSource) {
          video.removeAttribute("src");
          video.load();
        }
      });
    },

    animateViewerSwitch(direction) {
      this.viewerSwitchDirection = "";
      if (this.viewerSwitchTimer) {
        window.clearTimeout(this.viewerSwitchTimer);
      }
      if (document.hidden || this.resolvedPerformanceMode === "low"
          || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
      const token = this.viewerToken;
      this.$nextTick(() => {
        if (!this.viewer.open || token !== this.viewerToken) return;
        this.viewerSwitchDirection = direction;
        this.viewerSwitchTimer = window.setTimeout(() => {
          this.viewerSwitchDirection = "";
          this.viewerSwitchTimer = null;
        }, 190);
      });
    },

    resetViewerTransform() {
      this.cancelViewerSwipe();
      this.cancelViewerEdgeBounce();
      this.viewerZoom = 1;
      this.viewerOffsetX = 0;
      this.viewerOffsetY = 0;
      this.viewerTransitionEnabled = true;
      this.viewerTouchTap = null;
      if (this.viewerWheelTimer) {
        window.clearTimeout(this.viewerWheelTimer);
        this.viewerWheelTimer = null;
      }
      if (this.viewerImageRevealTimer) {
        window.clearTimeout(this.viewerImageRevealTimer);
        this.viewerImageRevealTimer = null;
      }
      if (this.viewerPlaybackTimer) {
        window.clearTimeout(this.viewerPlaybackTimer);
        this.viewerPlaybackTimer = null;
      }
      if (this.viewerClickTimer) {
        window.clearTimeout(this.viewerClickTimer);
        this.viewerClickTimer = null;
      }
      this.viewerGesture = {
        pointers: {},
        startX: 0,
        startY: 0,
        startOffsetX: 0,
        startOffsetY: 0,
        startZoom: 1,
        startDistance: 0,
        active: false,
        isPinch: false,
        moved: false,
      };
    },

    canRequestOriginal() {
      const pair = this.viewer.pair;
      return !!(pair?.image?.url && window.immichImages?.managed(this.detailPairPreviewUrl(pair))
        && !window.immichImages.managed(pair.image.url) && this.viewerPreparedPreview !== pair.image.url);
    },

    requestViewerOriginal() {
      if (!this.viewer.open || this.viewerClosing || this.viewerImageReady || this.viewerImageLoading
          || !this.canRequestOriginal()) return;
      this.loadViewerOriginal(this.viewer.pair.image.url);
    },

    cancelViewerOriginal(keepHistory = false) {
      this.viewerPreviewCancel?.();
      this.viewerPreviewCancel = null;
      if (this.viewerImageCancel) this.viewerImageCancel();
      this.viewerImageCancel = null;
      const old = activeViewerOriginal;
      activeViewerOriginal = null;
      if (keepHistory && old?.pixels > 0 && old.pixels <= viewerHistoryPixelLimit && old.bytes > 0
          && old.bytes <= viewerHistoryByteLimit && !recentViewerOriginals.has(old.url) && old.src === this.viewerImageObjectUrl) {
        // Transfer a successfully displayed URL, never a pending/failed load.
        // Limit both compressed bytes and potential decoded surface area.
        let bytes = old.bytes, pixels = old.pixels;
        for (const cached of recentViewerOriginals.values()) {
          bytes += cached.bytes;
          pixels += cached.pixels;
        }
        while (recentViewerOriginals.size >= 2 || bytes > viewerHistoryByteLimit || pixels > viewerHistoryPixelLimit) {
          const oldest = recentViewerOriginals.values().next().value;
          recentViewerOriginals.delete(oldest.url);
          URL.revokeObjectURL(oldest.src);
          bytes -= oldest.bytes;
          pixels -= oldest.pixels;
        }
        recentViewerOriginals.set(old.url, old);
        this.viewerImageObjectUrl = "";
      }
      if (this.viewerImageObjectUrl) URL.revokeObjectURL(this.viewerImageObjectUrl);
      this.viewerImageObjectUrl = "";
      if (!keepHistory) {
        globalThis.window?.galleryImageResources?.setNeighbors?.([]);
        for (const cached of recentViewerOriginals.values()) URL.revokeObjectURL(cached.src);
        recentViewerOriginals.clear();
      }
    },

    loadViewerOriginal(url) {
      const cached = recentViewerOriginals.get(url);
      if (cached) recentViewerOriginals.delete(url);
      this.cancelViewerOriginal(true);
      this.viewerImageSource = "";
      this.viewerImageProgress = null;
      this.viewerImageLoading = !!url;
      if (!url) return;
      if (cached) {
        activeViewerOriginal = cached;
        this.viewerImageObjectUrl = this.viewerImageSource = cached.src;
        this.viewerImageProgress = 100;
        return;
      }
      // If the fallback preview was the original, the browser already decoded
      // that URL. The mounted image still has to complete its own reveal.
      if (url === this.viewerPreparedPreview || globalThis.window?.galleryImageResources?.ready?.(url)) {
        this.viewerImageSource = url;
        return;
      }
      const token = this.viewerToken;
      const request = new XMLHttpRequest();
      let cancelled = false;
      this.viewerImageCancel = () => { cancelled = true; request.abort(); };
      const current = () => !cancelled && token === this.viewerToken;
      const fallback = () => {
        if (!current()) return;
        this.viewerImageCancel = null;
        this.viewerImageProgress = null;
        this.viewerImageSource = url;
      };
      request.open("GET", url);
      request.responseType = "blob";
      request.onprogress = event => {
        if (!current()) return;
        this.viewerImageProgress = event.lengthComputable && event.total > 0
          ? Math.min(99, Math.floor(event.loaded / event.total * 100)) : null;
      };
      request.onload = () => {
        if (!current()) return;
        if (request.status < 200 || request.status >= 300) { fallback(); return; }
        this.viewerImageCancel = null;
        this.viewerImageProgress = 100;
        this.viewerImageObjectUrl = URL.createObjectURL(request.response);
        activeViewerOriginal = {url, src: this.viewerImageObjectUrl, bytes: request.response.size, pixels: 0};
        this.viewerImageSource = this.viewerImageObjectUrl;
      };
      request.onerror = fallback;
      request.ontimeout = fallback;
      request.send();
    },

    viewerLoadingProgress() {
      return this.viewerPendingEntry ? null : this.viewerImageProgress;
    },

    viewerOriginalProgressLabel() {
      const progress = this.viewerLoadingProgress();
      return progress === null ? "…" : `${progress}%`;
    },

    cancelViewerPreviewRetirement() {
      if (this.viewerPreviewRetireTimer !== null) window.clearTimeout(this.viewerPreviewRetireTimer);
      this.viewerPreviewRetireTimer = null;
    },

    viewerMediaLoaded(kind, event) {
      const target = event?.target;
      if (!this.viewer.open || !target) {
        return;
      }
      if ((kind === "image" || kind === "video") && target.dataset.viewerToken !== String(this.viewerToken)) {
        return;
      }
      if (kind === "image") {
        const imageToken = this.viewerToken;
        // Both @load and the cached-image complete check may see this node.
        if (viewerDecodes.get(target) === imageToken) return;
        viewerDecodes.set(target, imageToken);
        const reveal = () => {
          if (!this.viewer.open || imageToken !== this.viewerToken || target.dataset.viewerToken !== String(this.viewerToken)) {
            return;
          }
          if (activeViewerOriginal && activeViewerOriginal.src === this.viewerImageSource) {
            activeViewerOriginal.pixels = target.naturalWidth * target.naturalHeight;
          }
          this.viewerImageProgress = 100;
          this.viewerImageReady = true;
          this.viewerImageLoading = false;
          this.viewerImageRevealTimer = null;
          this.cancelViewerPreviewRetirement();
          const token = this.viewerToken;
          this.viewerPreviewRetireTimer = window.setTimeout(() => {
            this.viewerPreviewRetireTimer = null;
            this.retireViewerPreview(target, token);
          }, window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : 400);
        };
        const scheduleReveal = () => {
          if (!this.viewer.open || imageToken !== this.viewerToken) return;
          // Establish the starting opacity without asking for stage geometry.
          if (target.isConnected) void window.getComputedStyle?.(target)?.opacity;
          const waitMs = Math.max(0, Number(this.viewerImageRevealAfter || 0) - Date.now());
          if (this.viewerImageRevealTimer) window.clearTimeout(this.viewerImageRevealTimer);
          this.viewerImageRevealTimer = window.setTimeout(reveal, waitMs);
        };
        if (typeof target.decode === "function") {
          target.decode().then(scheduleReveal).catch(() => this.viewerMediaFailed("image", event));
        } else scheduleReveal();
      }
      this.releaseViewerSwap();
      if (kind === "image" && this.viewer.pair?.livephoto && !this.viewer.showVideo && this.playbackMode !== "pause") {
        this.scheduleViewerPlaybackStart();
      }
    },

    viewerOriginalTransitionEnded(event) {
      if (event?.propertyName !== "opacity" || event.target?.dataset.viewerToken !== String(this.viewerToken)
          || !this.viewer.open || !this.viewerImageReady) return;
      this.retireViewerPreview(event.target, this.viewerToken);
    },

    retireViewerPreview(target, token) {
      if (!this.viewer.open || token !== this.viewerToken || !this.viewerImageReady || target?.isConnected === false) return;
      if (target && typeof window.getComputedStyle === "function") {
        const visual = window.getComputedStyle(target);
        // A timer is only a fallback: never retire the underlay during an unfinished fade.
        if (Number(visual.opacity) < 0.999 || visual.visibility === "hidden"
            || target.complete === false || target.naturalWidth === 0) return;
      }
      this.cancelViewerPreviewRetirement();
      this.viewerPreviewRetired = true;
      this.viewerHandoff = null;
    },

    viewerMediaFailed(kind, event) {
      const target = event?.target;
      if (!this.viewer.open || !target || target.dataset.viewerToken !== String(this.viewerToken)) {
        return;
      }
      if (kind === "image") {
        this.viewerImageReady = false;
        this.viewerImageLoading = false;
        if (this.viewerImageRevealTimer) {
          window.clearTimeout(this.viewerImageRevealTimer);
          this.viewerImageRevealTimer = null;
        }
      }
      this.releaseViewerSwap();
    },

    releaseViewerSwap() {
      if (this.viewerSwapPending) {
        const direction = this.viewerPendingDirection;
        this.viewerSwapPending = false;
        this.viewerPendingDirection = "";
        if (direction) {
          this.animateViewerSwitch(direction);
        }
      }
    },

    viewerMediaStyle() {
      return `transform: translate3d(${this.viewerOffsetX}px, ${this.viewerOffsetY}px, 0) scale(${this.viewerZoom});`;
    },

    viewerShouldShowOriginalLoading() {
      return !!(this.viewer.open && (this.viewerPendingEntry || (this.viewerImageLoading && this.viewer.pair?.image
        && !(this.viewer.showVideo && this.viewer.pair?.livephoto))));
    },

    viewerPreviewUrl() {
      // 保持已解码画面，直到更高清的候选准备完成。
      return this.viewerPreparedPreview || this.viewerImageCandidates(this.viewer.pair)[0] || "";
    },

    livephotoViewerPoster() {
      return this.viewerPreparedPreview || pickThumbUrl([this.viewer.pair?.livephoto, this.viewer.pair?.image], THUMB_LEVELS)
        || this.viewer.pair?.image?.url || "";
    },

    viewerStageClick(event) {
      event.stopPropagation();
      if (Date.now() < this.viewerSyntheticTapUntil) {
        return;
      }
      if (this.viewerZoom > 1.02) {
        return;
      }
      this.queueViewerTap(event.clientX, event.clientY, event.currentTarget);
    },

    viewerDoubleClick(event) {
      event.preventDefault();
      event.stopPropagation();
      // Touch double-taps are handled by pointerup; ignore the browser's duplicate dblclick.
      if (Date.now() < this.viewerSyntheticTapUntil) return;
      if (this.viewerClickTimer) {
        window.clearTimeout(this.viewerClickTimer);
        this.viewerClickTimer = null;
      }
      if (this.viewerZoom > 1.02) {
        this.resetViewerTransform();
        return;
      }
      this.setViewerZoomLevel(2, event);
    },

    viewerShellClick(event) {
      if (event.target.closest(".viewer-floating")) {
        return;
      }
      if (event.target.closest(".viewer-media")) {
        return;
      }
      this.closeViewer();
    },

    revealViewerToolbar() {
      this.hideViewerPositionHint();
      if (this.viewerToolbarHideTimer) window.clearTimeout(this.viewerToolbarHideTimer);
      this.viewerToolbarHideTimer = null;
      this.viewerToolbarOpen = true;
    },

    hideViewerPositionHint() {
      if (this.viewerPositionHintTimer !== null) window.clearTimeout(this.viewerPositionHintTimer);
      this.viewerPositionHintTimer = null;
      this.viewerPositionHintVisible = false;
    },

    showViewerPositionHint() {
      this.hideViewerPositionHint();
      if (!this.viewer.open || this.viewerToolbarOpen) return;
      this.viewerPositionHintVisible = true;
      this.viewerPositionHintTimer = window.setTimeout(() => {
        this.viewerPositionHintTimer = null;
        this.viewerPositionHintVisible = false;
      }, 1200);
    },

    scheduleViewerToolbarHide() {
      if (!this.viewerToolbarOpen || this.viewerToolbarHideTimer || this.deletePairConfirmStep) return;
      this.viewerToolbarHideTimer = window.setTimeout(() => {
        this.viewerToolbarHideTimer = null;
        if (this.deletePairConfirmStep) return;
        const toolbar = document.querySelector(".viewer-floating-right");
        if (!toolbar?.matches(":focus-visible") && !toolbar?.querySelector(":focus-visible")) this.viewerToolbarOpen = false;
      }, 1000);
    },

    viewerPointerNearToolbar(event) {
      if (event.pointerType !== "mouse" || this.viewerGesture.active) return;
      if (event.target.closest?.(".viewer-floating-right") || event.clientX >= window.innerWidth - 88) {
        this.revealViewerToolbar();
      } else this.scheduleViewerToolbarHide();
    },

    viewerHandoffStyle() {
      return {
        transform: `translate3d(${this.viewerOffsetX}px, ${this.viewerOffsetY}px, 0) scale(${this.viewerZoom})`,
        backgroundImage: this.viewerHandoff?.url ? `url(${JSON.stringify(this.viewerHandoff.url)})` : "none",
      };
    },

    viewerPreviewLoaded(event) {
      const target = event?.target;
      const token = this.viewerToken;
      const handoffUrl = this.viewerPreparedPreview;
      const reveal = () => {
        if (!this.viewer.open || token !== this.viewerToken || target?.dataset.viewerToken !== String(token)
            || target.isConnected === false || handoffUrl !== this.viewerPreparedPreview) return;
        target.dataset.previewReady = "1";
        const release = () => {
          if (this.viewer.open && token === this.viewerToken && handoffUrl === this.viewerPreparedPreview
              && target.isConnected !== false) this.viewerHandoff = null;
        };
        // Only a real quality change needs a fade. Opening a prepared frame or
        // landing a swipe reuses identical pixels and should feel immediate.
        const duration = window.galleryImageResources?.tierFadeMs;
        if (duration && target.animate && this.viewerHandoff?.url && this.viewerHandoff.url !== handoffUrl
            && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
          try {
            const fade = target.animate([{opacity: 0}, {opacity: 1}], {duration, easing: "ease-out"});
            fade.finished.then(release, release);
            return;
          } catch { /* Fall back to the same paint barrier as an instant handoff. */ }
        }
        if (window.requestAnimationFrame) window.requestAnimationFrame(() => window.requestAnimationFrame(release)); else release();
      };
      if (typeof target?.decode === "function") target.decode().then(reveal).catch(() => {});
      else reveal();
    },

    viewerNeighbor(direction) {
      const sequence = this.resolvedViewerSequence();
      return sequence[this.currentViewerSequenceIndex(sequence) + direction]?.pair;
    },

    viewerNeighborUrl(direction) {
      if (this.viewerSwipePreview?.direction === direction) return this.viewerSwipePreview.url;
      const pair = this.viewerNeighbor(direction);
      const url = this.detailPairPreviewUrl(pair);
      if (!url || url === pair?.image?.url || url === pair?.livephoto?.url) return "";
      const sizes = window.immichImages;
      return sizes && !sizes.economical() ? sizes.large(url) : url;
    },

    viewerNeighborStyle(direction) {
      const url = this.viewerNeighborUrl(direction);
      return {
        transform: `translate3d(0, calc(${this.viewerOffsetY}px + ${direction * 100}%), 0)`,
        backgroundImage: url ? `url(${JSON.stringify(url)})` : "none",
      };
    },

    cancelViewerSwipe() {
      if (this.viewerSwipeTimer !== null) window.clearTimeout(this.viewerSwipeTimer);
      this.viewerSwipeTimer = null;
      this.viewerSwipeFinish = null;
      if (this.viewerSwipeCancelAnimations) this.viewerSwipeCancelAnimations();
      this.viewerSwipeCancelAnimations = null;
      this.viewerSwipePauseAnimations = null;
      this.viewerSwipeHeld = false;
      this.viewerVerticalDragging = false;
      this.viewerSwipePreview = null;
      const resolve = this.viewerSwipeResolve;
      this.viewerSwipeResolve = null;
      resolve?.();
    },

    freezeViewerSwipe() {
      if (this.viewerSwipeHeld) return true;
      if (!this.viewerSwipeFinish) return false;
      if (this.viewerSwipeTimer !== null) window.clearTimeout(this.viewerSwipeTimer);
      this.viewerSwipeTimer = null;
      this.viewerSwipeFinish = null;
      this.viewerSwipeHeld = true;
      this.viewerSwipePauseAnimations?.();
      // The entry request was invalidated before freezing. Settle its wait, but
      // keep both decoded layers and their sampled opacity until parent teardown.
      const resolve = this.viewerSwipeResolve;
      this.viewerSwipeResolve = null;
      resolve?.();
      return true;
    },

    finishViewerVerticalSwipe(direction) {
      const canMove = direction > 0 ? this.canShowNextPair() : this.canShowPreviousPair();
      if (!canMove) { this.springViewerEdge(); return; }
      // Keep the release position until the decoded neighbor can take over. Returning
      // to the center first makes an accepted upward gesture visibly travel backward.
      this.cancelViewerEdgeBounce();
      this.viewerTransitionEnabled = false;
      this.viewerVerticalDragging = true;
      return direction > 0 ? this.showNextPair(true) : this.showPreviousPair(true);
    },

    animatePreparedViewerSwipe(direction, url) {
      const startOffset = this.viewerRenderedOffsetY();
      this.cancelViewerSwipe();
      this.cancelViewerEdgeBounce();
      this.viewerTransitionEnabled = false;
      this.viewerOffsetX = 0;
      // Leave both bindings at the release position until the new entry commits.
      // Resetting them before Alpine's next tick produces a one-frame rewind.
      this.viewerOffsetY = startOffset;
      const promise = new Promise(resolve => { this.viewerSwipeResolve = resolve; });
      this.viewerSwipePreview = {direction, url};
      this.viewerVerticalDragging = true;
      const animations = [];
      const finish = () => {
        if (this.viewerSwipeFinish !== finish) return;
        this.cancelViewerSwipe();
      };
      this.viewerSwipeFinish = finish;
      this.viewerSwipeCancelAnimations = () => animations.forEach(animation => animation.cancel());
      this.viewerSwipePauseAnimations = () => animations.forEach(animation => {
        try { animation.pause?.(); } catch (_) {}
      });
      this.$nextTick(() => {
        if (this.viewerSwipeFinish !== finish) return;
        try {
          if (!document.hidden && this.resolvedPerformanceMode !== "low"
              && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
            const current = document.querySelector(".viewer-current-frame");
            const next = document.querySelector(`.viewer-stage-neighbor[data-neighbor="${direction}"]`);
            if (current?.animate && next?.animate) {
              const options = {duration: 200, easing: "cubic-bezier(.22,.72,.28,1)", fill: "both"};
              const remaining = direction * (current.clientHeight || window.innerHeight) + startOffset;
              // The child already carries startOffset. Both frames travel the same
              // remaining distance so there is no gap or second launch animation.
              animations.push(next.animate([
                {transform: `translate3d(0, ${remaining}px, 0)`}, {transform: "translate3d(0, 0, 0)"},
              ], options));
              animations.push(current.animate([
                {transform: "translate3d(0, 0, 0)"}, {transform: `translate3d(0, ${-remaining}px, 0)`},
              ], options));
            }
          }
        } catch (_) {
          finish();
          return;
        }
        if (!animations.length) { finish(); return; }
        animations.at(-1).onfinish = finish;
        this.viewerSwipeTimer = window.setTimeout(finish, 290);
      });
      return promise;
    },

    viewerTrackpadOffset(distance) {
      const limit = Math.min(200, window.innerHeight * 0.25);
      return Math.sign(distance) * limit * (1 - Math.exp(-Math.abs(distance) * 0.75 / limit));
    },

    viewerEdgeOffset(distance) {
      return Math.sign(distance) * 36 * (1 - Math.exp(-Math.abs(distance) / 150));
    },

    cancelViewerEdgeBounce() {
      if (this.viewerEdgeWheelTimer !== null) window.clearTimeout(this.viewerEdgeWheelTimer);
      this.viewerEdgeWheelTimer = null;
      if (this.viewerEdgeCancel) this.viewerEdgeCancel();
      this.viewerEdgeCancel = null;
    },

    viewerRenderedOffsets() {
      const media = this.viewerVisibleMedia();
      const transform = media && window.getComputedStyle?.(media)?.transform;
      const match = transform?.match(/^matrix(3d)?\(([^)]+)\)$/);
      if (!match) return { x: this.viewerOffsetX, y: this.viewerOffsetY };
      const values = match[2].split(",").map(Number);
      const x = values[match[1] ? 12 : 4], y = values[match[1] ? 13 : 5];
      return { x: Number.isFinite(x) ? x : this.viewerOffsetX, y: Number.isFinite(y) ? y : this.viewerOffsetY };
    },

    viewerRenderedOffsetY() {
      return this.viewerRenderedOffsets().y;
    },

    springViewerEdge() {
      const offsets = this.viewerEdgeCancel ? this.viewerRenderedOffsets() : { x: this.viewerOffsetX, y: this.viewerOffsetY };
      const offset = offsets.y, offsetX = offsets.x;
      this.cancelViewerEdgeBounce();
      this.viewerOffsetX = 0;
      this.viewerOffsetY = 0;
      this.viewerTransitionEnabled = true;
      if ((!offset && !offsetX) || document.hidden || this.resolvedPerformanceMode === "low"
          || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
      const animations = [];
      const cancel = () => animations.forEach(animation => {
        animation.finished?.catch?.(() => {});
        try { animation.cancel(); } catch (_) {}
      });
      try {
        for (const node of document.querySelectorAll(
          ".viewer-stage-image, .viewer-stage-preview, .viewer-stage-handoff, .viewer-video, .viewer-video-frame",
        )) {
          if (typeof node.animate !== "function") continue;
          animations.push(node.animate([
            { transform: `translate3d(${offsetX}px, ${offset}px, 0) scale(1)`, offset: 0 },
            { transform: "translate3d(0, 0, 0) scale(1)", offset: 1 },
          ], { duration: 220, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)" }));
        }
      } catch (_) {
        cancel();
        return;
      }
      this.viewerEdgeCancel = cancel;
      if (animations.length) animations.at(-1).onfinish = () => {
        if (this.viewerEdgeCancel === cancel) this.viewerEdgeCancel = null;
      };
      else this.viewerEdgeCancel = null;
    },

    viewerWheel(event) {
      event.preventDefault();
      if (this.viewerGesture.active || this.viewerGesture.isPinch || !this.viewer.open) return;
      if (event.ctrlKey || event.metaKey) {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
        this.setViewerZoomLevel(this.viewerZoom * Math.exp(-event.deltaY * unit * 0.012), event, false);
        return;
      }
      if (this.viewerZoom > 1.02) {
        this.viewerTransitionEnabled = false;
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
        this.viewerOffsetX -= (event.deltaX || 0) * unit;
        this.viewerOffsetY -= (event.deltaY || 0) * unit;
        this.clampViewerTransform(event.currentTarget);
        if (this.viewerWheelTimer) window.clearTimeout(this.viewerWheelTimer);
        this.viewerWheelTimer = window.setTimeout(() => {
          this.viewerTransitionEnabled = true;
          this.viewerWheelTimer = null;
        }, 120);
        return;
      }
      const previous = this.trackpadGesture;
      if (previous?.axis === "y" && previous.fired && Date.now() - previous.lastAt > 110) {
        if (this.viewerSwipeFinish) this.viewerSwipeFinish();
        this.trackpadGesture = null;
      }
      const gesture = this.wheelGestureStep(event, "trackpadGesture", "viewer");
      if (gesture.fired) return;
      if (gesture.axis === "x") {
        this.updateTrackpadBackHint(-gesture.x / 82, "viewer");
      }
      if (gesture.axis === "y") {
        this.cancelViewerEdgeBounce();
        this.viewerTransitionEnabled = false;
        this.viewerVerticalDragging = true;
        const canMove = gesture.y < 0 ? this.canShowPreviousPair() : this.canShowNextPair();
        this.viewerOffsetY = canMove ? this.viewerTrackpadOffset(-gesture.y) : this.viewerEdgeOffset(-gesture.y * 0.35);
        const token = this.viewerToken;
        const settle = () => {
          this.viewerEdgeWheelTimer = null;
          if (token !== this.viewerToken || !this.viewer.open || gesture !== this.trackpadGesture || gesture.fired) return;
          gesture.fired = true;
          if (canMove && Math.abs(gesture.y) >= 80) this.finishViewerVerticalSwipe(gesture.y > 0 ? 1 : -1);
          else { this.viewerVerticalDragging = false; this.springViewerEdge(); }
        };
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
        const magnitude = Math.abs((event.deltaY || 0) * unit);
        gesture.peakY = Math.max(gesture.peakY || 0, magnitude);
        gesture.coastingY = magnitude > 0 && magnitude < gesture.peakY * 0.45 ? (gesture.coastingY || 0) + 1 : 0;
        if (canMove && Math.abs(gesture.y) >= 80 && gesture.coastingY >= 2) settle();
        else this.viewerEdgeWheelTimer = window.setTimeout(settle, 45);
      } else if (gesture.axis === "x" && gesture.x >= 82) {
        gesture.fired = true;
        this.revealViewerToolbar();
      }
    },

    viewerZoomSteps() {
      return [1, 1.25, 1.5, 2, 3];
    },

    nearestViewerZoomStep(value) {
      return this.viewerZoomSteps().reduce((closest, step) =>
        Math.abs(step - value) < Math.abs(closest - value) ? step : closest,
      1);
    },

    stepViewerZoom(direction, event = null) {
      const steps = this.viewerZoomSteps();
      const current = this.nearestViewerZoomStep(this.viewerZoom);
      const currentIndex = steps.indexOf(current);
      const nextIndex = Math.max(0, Math.min(steps.length - 1, currentIndex + (direction > 0 ? 1 : -1)));
      this.setViewerZoomLevel(steps[nextIndex], event);
    },

    setViewerZoomLevel(nextZoom, event = null, snap = true) {
      const requestedZoom = Math.max(1, Math.min(3, Number(nextZoom) || 1));
      const zoom = snap ? this.nearestViewerZoomStep(requestedZoom) : requestedZoom;
      this.viewerTransitionEnabled = snap;
      if (zoom <= 1.02) {
        this.resetViewerTransform();
        return;
      }
      const previousZoom = Math.max(1, Number(this.viewerZoom) || 1);
      const stage = event?.currentTarget?.closest?.(".viewer-media") || event?.currentTarget;
      const rect = stage?.getBoundingClientRect?.();
      const anchorX = rect && Number.isFinite(event?.clientX) ? event.clientX - (rect.left + rect.width / 2) : 0;
      const anchorY = rect && Number.isFinite(event?.clientY) ? event.clientY - (rect.top + rect.height / 2) : 0;
      const ratio = zoom / previousZoom;
      this.viewerZoom = zoom;
      if (zoom > 1.02) this.requestViewerOriginal();
      this.viewerOffsetX = (this.viewerOffsetX * ratio) - (anchorX * (ratio - 1));
      this.viewerOffsetY = (this.viewerOffsetY * ratio) - (anchorY * (ratio - 1));
      this.clampViewerTransform(stage);
    },

    clampViewerTransform(stage = null) {
      if (this.viewerZoom <= 1.02) {
        this.viewerZoom = 1;
        this.viewerOffsetX = 0;
        this.viewerOffsetY = 0;
        return;
      }
      const geometry = this.viewerGesture.active && this.viewerGesture.geometry
        ? this.viewerGesture.geometry : this.viewerGestureGeometry(stage);
      if (!geometry) return;
      const maxX = Math.max(0, (geometry.displayWidth * this.viewerZoom - geometry.width) / 2);
      const maxY = Math.max(0, (geometry.displayHeight * this.viewerZoom - geometry.height) / 2);
      this.viewerOffsetX = Math.max(-maxX, Math.min(maxX, this.viewerOffsetX));
      this.viewerOffsetY = Math.max(-maxY, Math.min(maxY, this.viewerOffsetY));
    },

    viewerGestureGeometry(stage = null) {
      const element = stage || document.querySelector(".viewer-media.stage");
      const rect = element?.getBoundingClientRect?.();
      if (!rect) return null;
      const media = this.viewerVisibleMedia();
      const display = media ? this.viewerMediaDisplayRect(element, media) : rect;
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        displayWidth: display.width || rect.width, displayHeight: display.height || rect.height };
    },

    rebaseViewerPinch() {
      const gesture = this.viewerGesture;
      const points = Object.values(gesture.pointers);
      if (points.length < 2) return;
      const geometry = gesture.geometry;
      gesture.isPinch = true;
      gesture.moved = true;
      gesture.startDistance = Math.max(1, this.pointerDistance(points[0], points[1]));
      gesture.startZoom = this.viewerZoom;
      gesture.startOffsetX = this.viewerOffsetX;
      gesture.startOffsetY = this.viewerOffsetY;
      gesture.pinchX = (points[0].x + points[1].x) / 2 - (geometry ? geometry.left + geometry.width / 2 : 0);
      gesture.pinchY = (points[0].y + points[1].y) / 2 - (geometry ? geometry.top + geometry.height / 2 : 0);
      this.viewerVerticalDragging = false;
      this.viewerTouchTap = null;
      window.clearTimeout(this.viewerClickTimer);
      this.viewerClickTimer = null;
    },

    settleViewerPreparedSwipe() {
      const entry = this.viewerPendingEntry;
      const preview = this.viewerSwipePreview;
      if (!entry || !preview?.url || !this.viewerSwipeFinish) return false;
      // Commit the decoded target before accepting the next pointer. Resolving an
      // animation Promise alone would reset the new gesture in the next microtask.
      this.cancelPendingViewerEntry();
      this.viewerPreparedPreview = preview.url;
      this.viewerHandoff = { key: this.viewerEntryKey(entry), url: preview.url };
      const index = this.viewerSequenceIndexForKey(this.viewerEntryKey(entry));
      if (index >= 0) this.viewerIndex = index;
      this.commitViewerEntry(entry, true, true);
      return true;
    },

    viewerPointerDown(event) {
      if (!this.viewer.open || this.viewerClosing || (event.pointerType === "mouse" && event.button !== 0)) return;
      if (!Object.keys(this.viewerGesture.pointers).length) {
        this.settleViewerPreparedSwipe();
        if (this.viewerPendingEntry) this.cancelPendingViewerEntry();
      }
      const springOffset = this.viewerEdgeCancel && this.viewerZoom <= 1.02 ? this.viewerRenderedOffsets() : null;
      this.cancelViewerEdgeBounce();
      if (springOffset !== null) {
        this.viewerOffsetX = springOffset.x;
        this.viewerOffsetY = springOffset.y;
      }
      try { event.currentTarget?.setPointerCapture?.(event.pointerId); } catch (_) {}
      this.viewerTransitionEnabled = false;
      const pointers = { ...this.viewerGesture.pointers, [event.pointerId]: { x: event.clientX, y: event.clientY } };
      this.viewerGesture.pointers = pointers;
      const values = Object.values(pointers);
      if (values.length >= 2) {
        this.rebaseViewerPinch();
        return;
      }
      this.viewerGesture.active = true;
      this.viewerGesture.isPinch = false;
      this.viewerGesture.dismissAxis = "";
      this.viewerGesture.startX = event.clientX;
      this.viewerGesture.startY = event.clientY;
      this.viewerGesture.startedAt = Date.now();
      this.viewerGesture.startOffsetX = this.viewerOffsetX;
      this.viewerGesture.startOffsetY = this.viewerOffsetY;
      this.viewerGesture.moved = false;
      this.viewerGesture.geometry = this.viewerGestureGeometry(event.currentTarget);
      this.viewerGesture.samples = [];
      this.trackTouchGesture(this.viewerGesture, event);
    },

    viewerPointerMove(event) {
      if (!(event.pointerId in this.viewerGesture.pointers)) {
        return;
      }
      this.viewerGesture.pointers[event.pointerId] = { x: event.clientX, y: event.clientY };
      const values = Object.values(this.viewerGesture.pointers);
      if (values.length >= 2 && this.viewerGesture.startDistance > 0) {
        const distance = this.pointerDistance(values[0], values[1]);
        const zoom = Math.max(1, Math.min(3, this.viewerGesture.startZoom * (distance / this.viewerGesture.startDistance)));
        const geometry = this.viewerGesture.geometry;
        const centerX = (values[0].x + values[1].x) / 2 - (geometry ? geometry.left + geometry.width / 2 : 0);
        const centerY = (values[0].y + values[1].y) / 2 - (geometry ? geometry.top + geometry.height / 2 : 0);
        const ratio = zoom / this.viewerGesture.startZoom;
        this.viewerZoom = zoom;
        if (zoom > 1.02) this.requestViewerOriginal();
        this.viewerOffsetX = centerX - (this.viewerGesture.pinchX - this.viewerGesture.startOffsetX) * ratio;
        this.viewerOffsetY = centerY - (this.viewerGesture.pinchY - this.viewerGesture.startOffsetY) * ratio;
        this.clampViewerTransform(event.currentTarget);
        return;
      }
      if (!this.viewerGesture.active) {
        return;
      }
      const deltaX = event.clientX - this.viewerGesture.startX;
      const deltaY = event.clientY - this.viewerGesture.startY;
      this.trackTouchGesture(this.viewerGesture, event);
      if (Math.abs(deltaX) > 8 || Math.abs(deltaY) > 8) {
        this.viewerGesture.moved = true;
        this.viewerTouchTap = null;
        window.clearTimeout(this.viewerClickTimer);
        this.viewerClickTimer = null;
      }
      if (this.viewerZoom > 1) {
        this.viewerOffsetX = this.viewerGesture.startOffsetX + deltaX;
        this.viewerOffsetY = this.viewerGesture.startOffsetY + deltaY;
        this.clampViewerTransform(event.currentTarget);
        return;
      }
      if (this.viewerGesture.isPinch) return;
      if (!this.viewerGesture.dismissAxis) {
        const axis = this.touchGestureAxis(deltaX, deltaY);
        if (!axis) return;
        this.viewerGesture.dismissAxis = axis === "y" ? "vertical" : "horizontal";
      }
      this.viewerVerticalDragging = this.viewerGesture.dismissAxis === "vertical";
      this.viewerOffsetX = this.viewerGesture.dismissAxis === "vertical" ? 0
        : deltaX * (deltaX > 0 ? 0.65 : 0.35);
      const dragY = this.viewerGesture.startOffsetY + deltaY;
      const canMove = dragY < 0 ? this.canShowNextPair() : this.canShowPreviousPair();
      this.viewerOffsetY = this.viewerGesture.dismissAxis === "vertical"
        ? (canMove ? dragY : this.viewerGesture.startOffsetY + this.viewerEdgeOffset(deltaY)) : 0;
    },

    viewerPointerCancel(event) {
      if (!(event.pointerId in this.viewerGesture.pointers)) return;
      this.cancelViewerGesture();
      if (!this.viewer.open || this.viewerClosing) return;
      if (this.viewerZoom <= 1.02) this.springViewerEdge();
      else this.clampViewerTransform(event.currentTarget);
    },

    viewerPointerUp(event) {
      if (event.type === "pointercancel" || event.type === "lostpointercapture") {
        this.viewerPointerCancel(event);
        return;
      }
      const gesture = this.viewerGesture;
      const wasPinch = gesture.isPinch;
      const pointer = gesture.pointers[event.pointerId];
      if (!pointer) return;
      // Remove the pointer before releasing capture so its normal loss is not a cancellation.
      delete gesture.pointers[event.pointerId];
      if (event.currentTarget?.releasePointerCapture) {
        try {
          event.currentTarget.releasePointerCapture(event.pointerId);
        } catch (error) {
          void error;
        }
      }
      const remaining = Object.values(gesture.pointers);
      if (remaining.length >= 2) {
        this.rebaseViewerPinch();
        return;
      }
      if (remaining.length === 1) {
        gesture.startX = remaining[0].x;
        gesture.startY = remaining[0].y;
        gesture.startOffsetX = this.viewerOffsetX;
        gesture.startOffsetY = this.viewerOffsetY;
        gesture.startDistance = 0;
        gesture.samples = [];
        // Keep isPinch until all fingers lift; the remaining finger can pan, never navigate.
        return;
      }
      const deltaX = event.clientX - this.viewerGesture.startX;
      const deltaY = event.clientY - this.viewerGesture.startY;
      const absX = Math.abs(deltaX);
      const absY = Math.abs(deltaY);
      if (absX > 8 || absY > 8) this.viewerGesture.moved = true;
      const moved = this.viewerGesture.moved;
      const elapsed = Math.max(1, Date.now() - (this.viewerGesture.startedAt || Date.now()));
      if (!wasPinch && this.viewerZoom <= 1.02 && !gesture.dismissAxis) {
        const axis = this.touchGestureAxis(deltaX, deltaY);
        if (axis) gesture.dismissAxis = axis === "y" ? "vertical" : "horizontal";
      }
      const atVerticalEdge = !wasPinch && this.viewerZoom <= 1.02
        && this.viewerGesture.dismissAxis === "vertical"
        && (deltaY < 0 ? !this.canShowNextPair() : !this.canShowPreviousPair());
      let velocityY = this.touchGestureVelocity(gesture, "y", event);
      const samples = gesture.samples || [];
      const sampleSpan = samples.length ? samples.at(-1).at - samples[0].at : 0;
      if (sampleSpan < 8 && elapsed <= 250) velocityY = deltaY / Math.max(16, elapsed);
      const threshold = Math.min(80, Math.max(48, (gesture.geometry?.height || window.innerHeight || 700) * 0.08));
      const reversed = Math.abs(velocityY) >= 0.25 && Math.sign(velocityY) !== Math.sign(deltaY);
      const verticalSwipe = !reversed && (absY >= threshold
        || (absY >= 18 && Math.abs(velocityY) >= 0.45 && absY + Math.abs(velocityY) * 140 >= threshold));
      const velocityX = this.touchGestureVelocity(gesture, "x", event);
      const reversedX = Math.abs(velocityX) >= 0.25 && Math.sign(velocityX) !== Math.sign(deltaX);
      const horizontalThreshold = Math.min(96, Math.max(56, (gesture.geometry?.width || window.innerWidth || 400) * 0.22));
      const horizontalSwipe = !reversedX && (absX >= horizontalThreshold
        || (absX >= 18 && Math.abs(velocityX) >= 0.45 && absX + Math.abs(velocityX) * 140 >= horizontalThreshold));
      let committed = false;
      if (wasPinch) {
        this.setViewerZoomLevel(this.viewerZoom, null, false);
      } else if (!moved && event.pointerType !== "mouse") {
        this.viewerSyntheticTapUntil = Date.now() + 450;
        this.handleViewerTouchTap(event);
      } else if (this.viewerZoom <= 1.02) {
        if (this.viewerGesture.dismissAxis === "horizontal" && deltaX > 0 && horizontalSwipe) {
          this.viewerSyntheticTapUntil = Date.now() + 450;
          this.closeViewer();
        } else if (this.viewerGesture.dismissAxis === "horizontal" && deltaX < 0 && horizontalSwipe) {
          this.revealViewerToolbar();
        } else if (!atVerticalEdge && this.viewerGesture.dismissAxis === "vertical" && verticalSwipe) {
          committed = true;
          if (deltaY < 0) this.finishViewerVerticalSwipe(1); else this.finishViewerVerticalSwipe(-1);
        }
      }
      if (moved || wasPinch) this.viewerSyntheticTapUntil = Date.now() + 450;
      this.viewerGesture.active = false;
      this.viewerGesture.isPinch = false;
      if (committed && (this.viewerPendingEntry || this.viewerSwipeFinish)) {
        return;
      }
      this.viewerVerticalDragging = false;
      if (this.viewerZoom === 1 && !this.viewerClosing) {
        this.springViewerEdge();
      } else if (!this.viewerClosing) {
        this.clampViewerTransform(event.currentTarget);
      }
      window.requestAnimationFrame?.(() => {
        if (!this.viewerGesture.active && !this.viewerVerticalDragging) this.viewerTransitionEnabled = true;
      });
    },

    pointerDistance(left, right) {
      const deltaX = left.x - right.x;
      const deltaY = left.y - right.y;
      return Math.sqrt(deltaX * deltaX + deltaY * deltaY);
    },

    async refreshReview() {
      return this.loadPanel("review", "/api/review/items", (payload) => {
        this.reviewItems = payload.items;
        this.lazyLoaded.review = true;
        this.sidebarCounts = { ...this.sidebarCounts, review: this.reviewItems.length };
      });
    },

    scheduleDuplicateRefresh() {
      window.clearTimeout(this.duplicatePollTimer);
      this.duplicatePollTimer = null;
      if (appDestroyed || document.hidden || this.currentView !== "duplicates"
          || (!this.duplicateScanning && !this.duplicateScanQueued)) return;
      this.duplicatePollTimer = window.setTimeout(() => {
        this.duplicatePollTimer = null;
        this.refreshDuplicates().catch(() => {});
      }, this.duplicateScanQueued ? 4000 : 2000);
    },

    invalidateDuplicateReads() {
      duplicateRequestToken += 1;
      duplicateFetchController?.abort();
      duplicateFetchController = null;
      duplicateMemberTokens.clear();
      this.duplicateLoading = false;
      this.duplicateGroupLoading = {};
    },

    async refreshDuplicates(force = false, offset = this.duplicateOffset) {
      if (this.immichCache.enabled) return;
      if (appDestroyed || this.duplicateLoading) return;
      const token = ++duplicateRequestToken;
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      duplicateFetchController = controller;
      this.duplicateLoading = true;
      this.duplicateError = "";
      try {
        let nextOffset = force ? 0 : Math.max(0, Number(offset) || 0);
        const readPage = async (forceScan = false) => {
          const params = new URLSearchParams({ limit: String(this.duplicatePageSize), offset: String(nextOffset) });
          if (forceScan) params.set("force", "true");
          return this.api(`/api/duplicates/items?${params}`, { signal: controller?.signal });
        };
        let payload = await readPage(force);
        if (token !== duplicateRequestToken || appDestroyed) return;
        const generation = payload.cache_generation || payload.cache_updated_at || null;
        // A rebuilt cache has a new order. Never show an old page cursor as if
        // it still referred to the same result window.
        if (nextOffset > 0 && this.duplicateGeneration && generation !== this.duplicateGeneration) {
          nextOffset = 0;
          payload = await readPage();
        } else if (nextOffset > 0 && !(payload.items || []).length && Number(payload.active_total) > 0) {
          nextOffset = Math.floor((Number(payload.active_total) - 1) / this.duplicatePageSize) * this.duplicatePageSize;
          payload = await readPage();
        }
        if (token !== duplicateRequestToken || appDestroyed) return;
        this.applyDuplicatePayload(payload);
        if (force) this.scheduleStatusRefresh();
      } catch (error) {
        if (token !== duplicateRequestToken || appDestroyed) return;
        this.duplicateError = error.message || "读取检测结果失败，请重试";
        throw error;
      } finally {
        if (token === duplicateRequestToken) {
          duplicateFetchController = null;
          this.duplicateLoading = false;
          this.scheduleDuplicateRefresh();
        }
      }
    },

    async changeDuplicatePage(direction) {
      if (this.duplicateLoading || (direction < 0 ? this.duplicateOffset <= 0 : !this.duplicateHasMore)) return;
      const nextOffset = Math.max(0, this.duplicateOffset + Math.sign(direction) * this.duplicatePageSize);
      try {
        await this.switchMediaList(() => this.refreshDuplicates(false, nextOffset));
        if (!this.duplicateError && this.currentView === "duplicates") this.scrollViewTop();
      } catch (_) { /* Keep the current result page visible and retryable. */ }
    },

    duplicateMemberTotal(group) {
      return Math.max(group?.items?.length || 0, Number(group?.group_items_total ?? group?.post_count) || 0);
    },

    duplicateMemberPageSize(group) {
      return Math.max(1, Math.min(8, Number(group?.group_items_limit) || 8));
    },

    async changeDuplicateMemberPage(group, direction) {
      const signature = group?.signature;
      if (!signature || this.duplicateGroupLoading[signature]) return;
      const currentOffset = Math.max(0, Number(group.group_items_offset) || 0);
      const limit = this.duplicateMemberPageSize(group);
      const nextOffset = Math.max(0, currentOffset + Math.sign(direction) * limit);
      if (nextOffset === currentOffset || nextOffset >= this.duplicateMemberTotal(group)) return;
      if (this.duplicateTrashTarget?.signature === signature) this.duplicateTrashTarget = null;
      const token = ++duplicateMemberRequestId;
      duplicateMemberTokens.set(signature, token);
      const generation = this.duplicateGeneration;
      this.duplicateGroupLoading = { ...this.duplicateGroupLoading, [signature]: true };
      this.duplicateGroupErrors = { ...this.duplicateGroupErrors, [signature]: "" };
      try {
        const payload = await this.api(`/api/duplicates/groups/${encodeURIComponent(signature)}?limit=${limit}&offset=${nextOffset}`);
        if (appDestroyed || duplicateMemberTokens.get(signature) !== token || generation !== this.duplicateGeneration) return;
        if (payload.cache_generation && payload.cache_generation !== generation) {
          this.invalidateDuplicateReads();
          await this.refreshDuplicates(false, 0);
          return;
        }
        this.duplicateGroups = this.duplicateGroups.map(current => current.signature === signature ? {
          ...current, items: (payload.items || []).slice(0, limit), group_items_offset: Number(payload.offset) || 0,
          group_items_limit: limit,
          group_items_total: Number(payload.group_items_total ?? payload.total) || this.duplicateMemberTotal(current),
          group_items_truncated: Number(payload.group_items_total ?? payload.total) > (payload.items || []).length,
        } : current);
        if (this.currentView === "duplicates") this.$nextTick(() => {
          document.querySelector(`[data-duplicate-signature="${this.cssEscape(signature)}"]`)?.scrollIntoView?.({ block: "start", behavior: "instant" });
        });
      } catch (error) {
        if (duplicateMemberTokens.get(signature) === token && generation === this.duplicateGeneration) {
          this.duplicateGroupErrors = { ...this.duplicateGroupErrors, [signature]: error.message || "读取贴文失败，请重试" };
        }
      } finally {
        if (duplicateMemberTokens.get(signature) === token) {
          this.duplicateGroupLoading = { ...this.duplicateGroupLoading, [signature]: false };
        }
      }
    },

    applyDuplicatePayload(payload) {
      const generation = payload?.cache_generation || payload?.cache_updated_at || null;
      const previousGroups = generation === this.duplicateGeneration
        ? new Map(this.duplicateGroups.map(group => [group.signature, group])) : new Map();
      this.duplicateGroups = (payload?.items || []).map(group => {
        const previous = previousGroups.get(group.signature);
        const limit = this.duplicateMemberPageSize(group);
        const bounded = { ...group, items: (group.items || []).slice(0, limit), group_items_limit: limit };
        return previous?.group_items_offset ? { ...bounded, items: previous.items,
          group_items_offset: previous.group_items_offset, group_items_total: previous.group_items_total,
          group_items_truncated: previous.group_items_truncated } : bounded;
      });
      this.duplicateOffset = Math.max(0, Number(payload?.offset) || 0);
      this.duplicateTotal = Math.max(0, Number(payload?.total ?? payload?.active_total) || 0);
      this.duplicateHasMore = !!payload?.has_more;
      if (generation !== this.duplicateGeneration) {
        this.duplicateTrashTarget = null;
        duplicateMemberTokens.clear();
        this.duplicateGroupLoading = {};
        this.duplicateGroupErrors = {};
      }
      this.duplicateGeneration = generation;
      this.duplicateScanning = !!payload?.scanning;
      this.duplicateScanQueued = !!payload?.scan_queued;
      this.duplicateError = payload?.scan_error || "";
      this.duplicateImageThreshold = Math.max(1, Number(payload?.image_threshold) || 2);
      this.duplicateHasCache = !!payload?.has_cache;
      this.duplicateCacheStale = !!payload?.cache_stale;
      this.duplicateCacheUpdatedAt = payload?.cache_updated_at || null;
      this.sidebarCounts = { ...this.sidebarCounts, duplicates: Math.max(0, Number(payload?.active_total ?? this.duplicateTotal) || 0) };
      this.lazyLoaded.duplicates = true;
      const signatures = new Set(this.duplicateGroups.map((group) => group.signature));
      for (const signature of duplicateMemberTokens.keys()) {
        if (!signatures.has(signature)) duplicateMemberTokens.delete(signature);
      }
      this.duplicateGroupLoading = Object.fromEntries(Object.entries(this.duplicateGroupLoading).filter(([signature]) => signatures.has(signature)));
      this.duplicateGroupErrors = Object.fromEntries(Object.entries(this.duplicateGroupErrors).filter(([signature]) => signatures.has(signature)));
      this.duplicateKeepSelections = Object.fromEntries(
        Object.entries(this.duplicateKeepSelections || {}).filter(([signature]) => signatures.has(signature)),
      );
      this.duplicateKeepLabels = Object.fromEntries(
        Object.entries(this.duplicateKeepLabels || {}).filter(([signature]) => signatures.has(signature)),
      );
      if (this.duplicateIgnoreConfirmSignature && !signatures.has(this.duplicateIgnoreConfirmSignature)) {
        this.duplicateIgnoreConfirmSignature = null;
      }
      if (this.duplicateCleanupConfirmSignature && !signatures.has(this.duplicateCleanupConfirmSignature)) {
        this.duplicateCleanupConfirmSignature = null;
      }
      const target = this.duplicateTrashTarget;
      if (target && !this.duplicateGroups.some(group => group.signature === target.signature
          && group.items.some(item => item.folder_name === target.folder))) this.duplicateTrashTarget = null;
    },

    removeFoldersFromLocalGallery(folderNames) {
      const removed = new Set((folderNames || []).map((name) => String(name || "")).filter(Boolean));
      if (!removed.size) {
        return;
      }
      this.removeFolderFromRecentUpdates([...removed]);
      const previous = this.gallery.items || [];
      const items = previous.filter((item) => !removed.has(String(item?.folder_name || "")));
      this.gallery = {
        ...this.gallery,
        items,
        total: Math.max(0, Number(this.gallery.total || 0) - (previous.length - items.length)),
      };
      for (const folderName of removed) {
        this.invalidateDetailCache(folderName);
      }
      this.clearLocalGalleryCaches();
    },

    duplicateKeepSelection(signature) {
      return this.duplicateKeepSelections[String(signature)] || "";
    },

    cancelDuplicateConfirmations() {
      this.duplicateTrashTarget = null;
      this.duplicateCleanupConfirmSignature = null;
      this.duplicateIgnoreConfirmSignature = null;
      if (Object.keys(this.duplicateKeepSelections).length) {
        this.duplicateKeepSelections = {};
        this.duplicateKeepLabels = {};
      }
    },

    duplicateKeeperOffPage(group) {
      const keep = this.duplicateKeepSelection(group.signature);
      return !!keep && !group.items.some(item => item.folder_name === keep);
    },

    duplicateGroupConfirmation(group) {
      if (this.duplicateCleanupConfirmSignature === group.signature) return "cleanup";
      if (this.duplicateIgnoreConfirmSignature === group.signature) return "ignore";
      return "";
    },

    duplicateGroupAction(group, action) {
      if (this.duplicateGroupPending(group.signature)) return;
      const pending = this.duplicateGroupConfirmation(group);
      // Keep each primary action in its own grid cell. The adjacent cell
      // cancels the choice, except when cleanup only reports an empty result.
      if (pending === "ignore") return action === "ignore" ? this.confirmIgnoreDuplicate(group) : this.cancelIgnoreDuplicate();
      if (pending === "cleanup") {
        if (group.cleanup_candidate_count) return action === "cleanup" ? this.confirmCleanupDuplicate(group) : this.cancelCleanupDuplicate();
        if (action === "cleanup") return this.cancelCleanupDuplicate();
      }
      this.cancelDuplicatePostAction(group.signature);
      return action === "cleanup" ? this.askCleanupDuplicate(group.signature) : this.askIgnoreDuplicate(group.signature);
    },

    duplicatePostConfirmation(group, item) {
      if (this.duplicateKeepSelection(group.signature) === item.folder_name) return "keep";
      const target = this.duplicateTrashTarget;
      return target?.signature === group.signature && target.folder === item.folder_name ? "trash" : "";
    },

    duplicatePostWarning(group, action) {
      if (!action) return "";
      const bin = this.immichCache.linked ? "Immich 回收站" : "垃圾桶";
      if (action === "trash") return `将此贴文移入${bin}。`;
      return `仅保留此贴文，其余 ${Math.max(0, group.post_count - 1)} 条将移入${bin}${this.duplicateMemberTotal(group) > group.items.length ? "（含其他批次）" : ""}。`;
    },

    cancelDuplicatePostAction(signature) {
      this.duplicateTrashTarget = null;
      if (this.duplicateKeepSelection(signature)) this.cancelDuplicateKeep(signature);
    },

    duplicatePostAction(group, item, action) {
      const signature = group.signature;
      if (!signature || !item.folder_name || this.duplicateGroupPending(signature)) return;
      const pending = this.duplicatePostConfirmation(group, item);
      if (pending && pending !== action) return this.cancelDuplicatePostAction(signature);
      if (action === "keep") {
        if (!item.can_keep_only || this.duplicateCacheStale) return;
        return pending ? this.resolveDuplicateGroup(group) : this.selectDuplicateKeep(group, item);
      }
      if (pending === "trash") return this.deleteDuplicateFolder(group, item);
      this.cancelDuplicateKeep(signature);
      this.duplicateCleanupConfirmSignature = null;
      this.duplicateIgnoreConfirmSignature = null;
      this.duplicateTrashTarget = {signature, folder: item.folder_name};
    },

    duplicatePendingKey(kind, signature, suffix = "") {
      return [String(kind || "action"), String(signature || ""), String(suffix || "")].join(":");
    },

    duplicateActionPending(kind, signature, suffix = "") {
      return !!this.duplicatePendingActions[this.duplicatePendingKey(kind, signature, suffix)];
    },

    duplicateGroupPending(signature) {
      return Object.entries(this.duplicatePendingActions).some(([key, pending]) => pending && key.split(":")[1] === String(signature));
    },

    duplicateMutationSnapshot(signature) {
      const index = this.duplicateGroups.findIndex(group => group.signature === signature);
      return { group: this.duplicateGroups[index], index, offset: this.duplicateOffset, generation: this.duplicateGeneration };
    },

    restoreDuplicateMutation(snapshot) {
      if (!snapshot?.group || snapshot.offset !== this.duplicateOffset || snapshot.generation !== this.duplicateGeneration) return;
      const index = this.duplicateGroups.findIndex(group => group.signature === snapshot.group.signature);
      if (index >= 0) {
        this.duplicateGroups = this.duplicateGroups.map((group, current) => current === index ? snapshot.group : group);
      } else {
        const groups = [...this.duplicateGroups];
        groups.splice(Math.max(0, Math.min(snapshot.index, groups.length)), 0, snapshot.group);
        this.duplicateGroups = groups;
        this.duplicateTotal += 1;
        this.sidebarCounts = { ...this.sidebarCounts, duplicates: Number(this.sidebarCounts.duplicates || 0) + 1 };
      }
    },

    setDuplicateActionPending(kind, signature, suffix, pending) {
      const key = this.duplicatePendingKey(kind, signature, suffix);
      const next = { ...(this.duplicatePendingActions || {}) };
      if (pending) {
        next[key] = true;
      } else {
        delete next[key];
      }
      this.duplicatePendingActions = next;
    },

    removeDuplicateGroupLocally(signature) {
      const normalized = String(signature || "");
      const removed = (this.duplicateGroups || []).some(group => String(group.signature) === normalized);
      this.duplicateGroups = (this.duplicateGroups || []).filter((group) => String(group.signature) !== normalized);
      if (removed) {
        this.duplicateTotal = Math.max(0, this.duplicateTotal - 1);
        this.sidebarCounts = { ...this.sidebarCounts, duplicates: Math.max(0, Number(this.sidebarCounts.duplicates || 0) - 1) };
      }
      this.cancelDuplicateKeep(normalized);
      if (this.duplicateCleanupConfirmSignature === normalized) {
        this.duplicateCleanupConfirmSignature = null;
      }
      if (this.duplicateIgnoreConfirmSignature === normalized) {
        this.duplicateIgnoreConfirmSignature = null;
      }
    },

    removeDuplicateFoldersLocally(signature, folderNames) {
      const normalized = String(signature || "");
      const removed = new Set((folderNames || []).map((name) => String(name || "")));
      const nextGroups = [];
      for (const group of this.duplicateGroups || []) {
        if (String(group.signature) !== normalized) {
          nextGroups.push(group);
          continue;
        }
        const items = (group.items || []).filter((item) => !removed.has(String(item.folder_name)));
        const postCount = Math.max(0, this.duplicateMemberTotal(group) - ((group.items || []).length - items.length));
        if (postCount < 2) {
          continue;
        }
        const matches = (group.matches || []).filter(
          (match) => !removed.has(String(match.left_folder_name)) && !removed.has(String(match.right_folder_name)),
        );
        nextGroups.push({
          ...group,
          items,
          matches,
          post_count: postCount,
          group_items_total: postCount,
        });
      }
      const removedGroups = this.duplicateGroups.length - nextGroups.length;
      this.duplicateGroups = nextGroups;
      this.duplicateTotal = Math.max(0, this.duplicateTotal - removedGroups);
      this.sidebarCounts = { ...this.sidebarCounts, duplicates: Math.max(0, Number(this.sidebarCounts.duplicates || 0) - removedGroups) };
    },

    taskWasSubmitted(result) {
      // queued=false means the worker started immediately, not that it finished.
      return typeof result?.queued === "boolean";
    },

    applyQueuedTaskFeedback(result) {
      submittedTaskStatusPending = true;
      const taskCount = Number(result?.sidebar_counts?.counts?.tasks);
      if (Number.isFinite(taskCount)) {
        this.sidebarCounts = { ...this.sidebarCounts, tasks: taskCount };
      }
      this.scheduleIdleWork(() => this.refreshTasks().catch(() => {}), 120);
      this.refreshStatus().catch(() => {}).finally(() => this.scheduleStatusRefresh());
      this.scheduleStatusRefresh();
    },

    selectDuplicateKeep(group, item) {
      if (!group?.signature || !item?.folder_name || this.duplicateGroupPending(group.signature)) {
        return;
      }
      this.duplicateTrashTarget = null;
      this.duplicateKeepSelections = {
        ...this.duplicateKeepSelections,
        [String(group.signature)]: String(item.folder_name),
      };
      this.duplicateKeepLabels = { ...this.duplicateKeepLabels, [String(group.signature)]: String(item.title || item.folder_name) };
      this.duplicateCleanupConfirmSignature = null;
      this.duplicateIgnoreConfirmSignature = null;
    },

    cancelDuplicateKeep(signature) {
      const next = { ...this.duplicateKeepSelections };
      delete next[String(signature)];
      this.duplicateKeepSelections = next;
      const labels = { ...this.duplicateKeepLabels };
      delete labels[String(signature)];
      this.duplicateKeepLabels = labels;
    },

    askIgnoreDuplicate(signature) {
      this.duplicateIgnoreConfirmSignature = String(signature || "");
      this.duplicateCleanupConfirmSignature = null;
    },

    cancelIgnoreDuplicate() {
      this.duplicateIgnoreConfirmSignature = null;
    },

    askCleanupDuplicate(signature) {
      this.duplicateCleanupConfirmSignature = String(signature || "");
      this.duplicateIgnoreConfirmSignature = null;
    },

    cancelCleanupDuplicate() {
      this.duplicateCleanupConfirmSignature = null;
    },

    async confirmCleanupDuplicate(group) {
      const signature = String(group?.signature || "");
      const candidateCount = Math.max(0, Number(group?.cleanup_candidate_count) || 0);
      if (!signature || !candidateCount || this.duplicateCleanupConfirmSignature !== signature || this.duplicateGroupPending(signature)) {
        return;
      }
      const snapshot = this.duplicateMutationSnapshot(signature);
      this.invalidateDuplicateReads();
      const affectedFolders = (group.items || []).map((item) => String(item.folder_name));
      this.setDuplicateActionPending("cleanup", signature, "", true);
      this.duplicateCleanupConfirmSignature = null;
      this.removeDuplicateGroupLocally(signature);
      try {
        const result = await this.api(`/api/duplicates/${encodeURIComponent(signature)}/cleanup`, {
          method: "POST",
          body: JSON.stringify({ confirmed: true }),
        });
        for (const folderName of affectedFolders) {
          this.invalidateDetailCache(folderName);
        }
        this.clearLocalGalleryCaches();
        this.applyQueuedTaskFeedback(result);
        this.notify("info", "删除任务已提交", result.message || "");
      } catch (error) {
        this.restoreDuplicateMutation(snapshot);
        this.notify("error", "清理失败", error.message || "请稍后重试。");
      } finally {
        this.setDuplicateActionPending("cleanup", signature, "", false);
      }
    },

    async confirmIgnoreDuplicate(group) {
      const signature = String(group?.signature || "");
      if (!signature || this.duplicateIgnoreConfirmSignature !== signature || this.duplicateGroupPending(signature)) {
        return;
      }
      this.setDuplicateActionPending("ignore", signature, "", true);
      try {
        const result = await this.api(`/api/duplicates/${encodeURIComponent(signature)}/ignore`, {
          method: "POST",
          body: JSON.stringify({ confirmed: true }),
        });
        this.duplicateIgnoreConfirmSignature = null;
        this.invalidateDuplicateReads();
        this.removeDuplicateGroupLocally(signature);
        await this.refreshDuplicates().catch(() => {});
        if (result.sidebar_counts) {
          this.applySidebarCounts(result.sidebar_counts);
        }
        this.notify("success", "已忽略重复项", "");
      } catch (error) {
        this.notify("error", "忽略失败", error.message || "请稍后重试。");
      } finally {
        this.setDuplicateActionPending("ignore", signature, "", false);
      }
    },

    async resolveDuplicateGroup(group) {
      const signature = String(group?.signature || "");
      const keepFolderName = this.duplicateKeepSelection(signature);
      if (!signature || !keepFolderName || this.duplicateGroupPending(signature)) {
        return;
      }
      const snapshot = this.duplicateMutationSnapshot(signature);
      this.invalidateDuplicateReads();
      const removedFolders = (group.items || [])
        .map((item) => String(item.folder_name))
        .filter((folderName) => folderName !== keepFolderName);
      this.setDuplicateActionPending("resolve", signature, "", true);
      this.removeDuplicateGroupLocally(signature);
      try {
        const result = await this.api(`/api/duplicates/${encodeURIComponent(signature)}/resolve`, {
          method: "POST",
          body: JSON.stringify({ keep_folder_name: keepFolderName, confirmed: true }),
        });
        this.cancelDuplicateKeep(signature);
        this.removeFoldersFromLocalGallery(removedFolders);
        this.applyQueuedTaskFeedback(result);
        this.notify("info", "删除任务已提交", result.message || "");
      } catch (error) {
        this.restoreDuplicateMutation(snapshot);
        this.clearLocalGalleryCaches();
        this.notify("error", "重复内容处理失败", error.message || "请稍后重试。");
      } finally {
        this.setDuplicateActionPending("resolve", signature, "", false);
      }
    },

    async deleteDuplicateFolder(group, item) {
      const signature = String(group?.signature || "");
      const folderName = String(item?.folder_name || "");
      if (!signature || !folderName || this.duplicateGroupPending(signature)
          || this.duplicateTrashTarget?.signature !== signature || this.duplicateTrashTarget.folder !== folderName) {
        return;
      }
      this.duplicateTrashTarget = null;
      const snapshot = this.duplicateMutationSnapshot(signature);
      this.invalidateDuplicateReads();
      this.setDuplicateActionPending("trash", signature, folderName, true);
      this.removeDuplicateFoldersLocally(signature, [folderName]);
      try {
        const result = await this.api(`/api/duplicates/${encodeURIComponent(signature)}/folders/${encodeURIComponent(folderName)}/trash`, {
          method: "POST",
        });
        this.removeFoldersFromLocalGallery([folderName]);
        this.applyQueuedTaskFeedback(result);
        this.notify("info", "删除任务已提交", result.message || "");
      } catch (error) {
        this.restoreDuplicateMutation(snapshot);
        this.clearLocalGalleryCaches();
        this.notify("error", "删除失败", error.message || "请稍后重试。");
      } finally {
        this.setDuplicateActionPending("trash", signature, folderName, false);
      }
    },

    async refreshTasks() {
      return this.loadPanel("tasks", "/api/tasks/runs", (payload) => {
        this.taskRuns = payload.items;
        this.queuedTasks = payload.queue || [];
        this.lazyLoaded.tasks = true;
        this.sidebarCounts = { ...this.sidebarCounts, tasks: this.taskRuns.length };
        if (this.queuedCancelConfirmId && !this.queuedTasks.some((item) => Number(item.queue_id) === this.queuedCancelConfirmId)) {
          this.queuedCancelConfirmId = null;
        }
      });
    },

    cancelRecentUpdatesRead() {
      recentUpdatesFetchController?.abort();
      recentUpdatesFetchController = null;
      recentUpdatesRequestKind = null;
      this.recentUpdatesRequestId += 1;
      this.recentUpdatesLoading = false;
      this.recentUpdatesPendingRefresh = false;
    },

    setRecentArchiveFilter(filter) {
      if (filter === this.recentArchiveFilter || !["all", "archived", "waiting"].includes(filter)) return;
      this.cancelTrashCurrentFolder();
      this.closeMediaContextMenu();
      // Keep disclosure keyed to the task. Resetting it here would also wake
      // the nested card loops before Alpine has replaced their filtered group.
      this.scrollViewTop();
      this.switchMediaList(() => {
        this.recentArchiveFilter = filter;
        this.$nextTick(() => this.scheduleRecentUpdatesMeasure());
      });
    },

    filteredRecentUpdates() {
      const filter = this.recentArchiveFilter;
      if (filter === "all") return this.recentUpdates;
      // Filter before collapsing or batching. Keep the source cards reactive so
      // archive polling and optimistic deletions also update the filtered grid.
      const groups = [];
      let total = 0;
      for (const group of this.recentUpdates.groups) {
        const items = group.items.filter(item => {
          const pending = item.archive_state === "waiting" || item.archive_state === "archiving";
          return filter === "waiting" ? pending : !pending;
        });
        if (!items.length) continue;
        total += items.length;
        groups.push(items.length === group.items.length ? group : {
          ...group, items, archiveItems: filter === "waiting" ? group.items : items,
        });
      }
      return { groups, total_groups: groups.length, total_items: total };
    },

    groupArchiveSummary(group) {
      // Count the full batch once, including posts outside the collapsed row.
      const items = (group.archiveItems || group.items).filter(item => !this.stagedTrash.has(item.folder_name));
      let active = false, retry = false, waiting = 0, done = 0;
      for (const item of items) {
        const state = item.archive_state;
        if (state === "archiving") active = true;
        else if (state === "waiting") waiting++;
        else if (state === "archived") done++;
        if (item.archive_error) retry = true;
      }
      return {
        canArchive: !active && waiting > 0, waiting, retry,
        label: active ? `归档中 ${done}/${items.length}` : items.length ? "已归档" : "待删除",
      };
    },

    async archiveGroup(group) {
      if (!this.groupArchiveSummary(group).canArchive) return;
      // Use the whole group, including the cards hidden by the collapsed grid.
      const targets = new Set(group.items.filter(item => item.archive_state === "waiting" && !this.stagedTrash.has(item.folder_name))
        .map(item => item.folder_name));
      const folders = [...targets].filter(name => !archivePending.has(name) && !archiveSubmitting.has(name));
      if (!folders.length) return;
      if (targets.has(this.pendingTrashFolder)) this.cancelTrashCurrentFolder();
      for (const name of folders) archiveSubmitting.add(name);
      for (const batch of this.recentUpdates.groups) {
        for (const item of batch.items) {
          if (targets.has(item.folder_name)) item.archive_state = "archiving";
        }
      }
      try {
        await this.api("/api/gallery/archive", {
          method: "POST", body: JSON.stringify({ folders }), timeoutMs: 15000,
        });
      } catch (error) {
        this.notify("error", "正在核对归档状态", error.message);
      } finally {
        for (const name of folders) {
          archiveSubmitting.delete(name);
          archivePending.add(name);
        }
        this.scheduleArchivePoll();
      }
    },

    scheduleArchivePoll(delay = 350) {
      if (appDestroyed || archivePolling || archiveTimer || !archivePending.size) return;
      archiveTimer = setTimeout(async () => {
        archiveTimer = 0;
        archivePolling = true;
        let retry = 500;
        try {
          const folders = Array.from(archivePending).slice(0, 32);
          const result = await this.api("/api/gallery/archive/status", {
            method: "POST", body: JSON.stringify({ folders }), timeoutMs: 10000,
          });
          const completed = new Map(result.items.filter(row => row.state !== "archiving").map(row => [row.folder_name, row]));
          if (!completed.size) return;
          for (const group of this.recentUpdates.groups) {
            for (const item of group.items) {
              const row = completed.get(item.folder_name);
              if (row) Object.assign(item, row.card || {}, { archive_state: row.state, archive_error: row.error });
            }
          }
          if (this.recentArchiveFilter === "archived") {
            this.$nextTick(() => this.scheduleRecentUpdatesMeasure());
          }
          const failure = result.items.find(row => row.error);
          if (failure) this.notify("error", "部分贴文归档失败", failure.error);
          for (const row of completed.values()) {
            const name = row.folder_name;
            archivePending.delete(name);
            this.invalidateDetailCache(name);
          }
          for (const card of this.gallery.items || []) {
            const row = completed.get(card.folder_name);
            if (row?.card && !card.item_key) Object.assign(card, row.card);
          }
          if (result.items.some(row => row.card)) this.clearLocalGalleryCaches();
        } catch {
          retry = 3000;
        } finally {
          archivePolling = false;
          this.scheduleArchivePoll(retry);
        }
      }, delay);
    },

    async refreshRecentUpdates() {
      if (appDestroyed || (this.currentView === "recent-updates" && this.stagedTrash.size)) return;
      const requestKind = ["all", "up", "site", "xhs"].includes(this.sourceKind) ? this.sourceKind : "all";
      if (this.recentUpdatesLoading && recentUpdatesRequestKind === requestKind) {
        // A same-source refresh may follow a mutation; keep one fresh reread.
        this.recentUpdatesPendingRefresh = true;
        return;
      }
      const requestId = ++this.recentUpdatesRequestId;
      recentUpdatesFetchController?.abort();
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      recentUpdatesFetchController = controller;
      recentUpdatesRequestKind = requestKind;
      this.recentUpdatesPendingRefresh = false;
      this.recentUpdatesLoading = true;
      try {
        const params = new URLSearchParams({ limit: "50" });
        if (requestKind !== "all") {
          params.set("source_kind", requestKind);
        }
        const payload = await this.api(`/api/gallery/recent-updates?${params.toString()}`, { signal: controller?.signal });
        if (appDestroyed || requestId !== this.recentUpdatesRequestId || requestKind !== this.sourceKind
            || (this.currentView === "recent-updates" && this.stagedTrash.size)) {
          return;
        }
        const groups = (Array.isArray(payload?.groups) ? payload.groups : [])
          .map(group => ({ ...group, items: this.filterDeletedGalleryItems(group.items) }))
          .filter(group => group.items.length);
        this.reconcileRecentUpdateDisclosure(groups);
        this.recentUpdates = {
          groups,
          total_groups: groups.length,
          total_items: groups.reduce((total, group) => total + group.items.length, 0),
        };
        for (const group of groups) {
          for (const item of group.items) {
            if (archiveSubmitting.has(item.folder_name)) item.archive_state = "archiving";
            else if (item.archive_state === "archiving") archivePending.add(item.folder_name);
            if (archivePending.has(item.folder_name)) item.archive_state = "archiving";
          }
        }
        this.scheduleArchivePoll();
        this.lazyLoaded.recentUpdates = true;
        this.$nextTick(() => this.scheduleRecentUpdatesMeasure());
      } catch (error) {
        if (appDestroyed || requestId !== this.recentUpdatesRequestId || error.name === "AbortError") return;
        this.notify("error", "更新读取失败", error.message || "请重试");
        return false;
      } finally {
        if (requestId === this.recentUpdatesRequestId) {
          recentUpdatesFetchController = null;
          recentUpdatesRequestKind = null;
          this.recentUpdatesLoading = false;
          if (this.recentUpdatesPendingRefresh && !appDestroyed) {
            this.recentUpdatesPendingRefresh = false;
            this.refreshRecentUpdates().catch(() => {});
          }
        }
      }
    },

    recentUpdatesEmptyHint() {
      if (this.recentArchiveFilter !== "all" && this.recentUpdates.groups.length) {
        return "切换到「全部」查看当前来源的其他动态。";
      }
      // 与搜索结果的“来源限定”提示同思路：过滤后为空时把原因摆到台面上，并告诉用户怎么切回去。
      if (this.currentView !== "recent-updates" || this.sourceKind === "all") {
        return "";
      }
      const option = this.sourceKindOptions.find((item) => item.key === this.sourceKind);
      return `仅显示「${option?.label || this.sourceKind}」来源的更新，试试切换回「全部来源」`;
    },

    recentUpdateGroupTime(group) {
      return this.formatDateTime(group?.updated_at || group?.finished_at || group?.created_at) || "未知时间";
    },

    recentUpdateTaskLabel(group) {
      if (group?.task_type === "waiting") return "待审区";
      return group?.task_type === 'xhs-sync' ? '小红书同步' : group?.task_type === "site-sync" ? "站点同步" : "B站拉取";
    },

    recentUpdateMessage(group) {
      const message = String(group.message || "").trim();
      return ["拉取完成", "B站拉取完成", "站点同步完成", "小红书同步完成"].includes(message) ? "" : message;
    },

    recentUpdateTaskKey(taskId) {
      return String(taskId ?? "");
    },

    recentUpdateGroupKey(group) {
      return this.recentUpdateTaskKey(group?.task_id);
    },

    isRecentUpdateExpanded(group) {
      return !!this.recentUpdateExpanded[this.recentUpdateGroupKey(group)];
    },

    recentUpdateRowSize(group) {
      // Until CSS grid reports its actual track count, start with a mobile row.
      return this.recentUpdateColumns[this.recentUpdateGroupKey(group)] ?? 2;
    },

    isRecentUpdateExpandable(group) {
      return group.items.length > this.recentUpdateRowSize(group);
    },

    visibleRecentUpdateItems(group, batch = 1) {
      if (!this.isRecentUpdateExpanded(group)) {
        return batch === 1 ? group.items.slice(0, this.recentUpdateRowSize(group)) : [];
      }
      const start = (batch - 1) * recentBatchSize;
      return group.items.slice(start, start + recentBatchSize);
    },

    advanceRecentBatches(grid, state, group) {
      // Each batch owns a small keyed loop. Adding a new one leaves all
      // previously painted cards alone, even for a very large import.
      const target = this.isRecentUpdateExpanded(group) ? Math.ceil(group.items.length / recentBatchSize) : 1;
      if (state.batches > target) state.batches = Math.max(1, target);
      if (state.batches >= target || this.currentView !== "recent-updates") return;
      const rendered = state.batches;
      window.requestAnimationFrame(() => {
        if (appDestroyed || !grid.isConnected || this.currentView !== "recent-updates"
            || !this.isRecentUpdateExpanded(group) || state.batches !== rendered) return;
        state.batches++;
      });
    },

    resetRecentUpdateDisclosure() {
      this.recentUpdateExpanded = {};
      this.recentUpdateColumns = {};
    },

    reconcileRecentUpdateDisclosure(groups) {
      const activeKeys = new Set((groups || []).map((group) => this.recentUpdateGroupKey(group)));
      // Invalidate only removed groups. Unchanged rows must first receive the
      // new group from the parent loop on refresh or optimistic deletion.
      for (const state of [this.recentUpdateExpanded, this.recentUpdateColumns]) {
        for (const key of Object.keys(state)) if (!activeKeys.has(key)) delete state[key];
      }
    },

    expandRecentUpdate(group, trigger = null) {
      const key = this.recentUpdateGroupKey(group);
      if (!this.isRecentUpdateExpandable(group) || this.isRecentUpdateExpanded(group)) {
        return;
      }
      // The collapsed grid contains one fully laid-out row. Use its height for
      // offscreen cards so the scrollbar keeps the same scale as they appear.
      const grid = trigger?.closest(".recent-update-group")?.querySelector("[data-recent-update-grid]");
      if (grid && group.items.length > recentBatchSize) {
        const height = grid.offsetHeight;
        if (height > 0) grid.style.setProperty("--recent-row-height", `${height}px`);
      }
      this.recentUpdateExpanded = {
        ...this.recentUpdateExpanded,
        [key]: true,
      };
    },

    collapseRecentUpdate(taskId, trigger = null) {
      const key = this.recentUpdateTaskKey(taskId);
      if (!this.recentUpdateExpanded[key]) {
        return;
      }
      // A pinned toolbar may be hundreds of rows below its natural position.
      // Bring the group's first row back under it before unmounting the rest.
      const actions = trigger?.closest(".recent-update-actions");
      const group = actions?.parentElement;
      if (group) {
        const pinned = actions.getBoundingClientRect().top - group.getBoundingClientRect().top - group.clientTop;
        if (pinned > 1) window.scrollBy({top: -pinned, behavior: "instant"});
      }
      const nextExpanded = { ...this.recentUpdateExpanded };
      delete nextExpanded[key];
      this.recentUpdateExpanded = nextExpanded;
      this.$nextTick(() => this.scheduleRecentUpdatesMeasure());
    },

    scheduleRecentUpdatesMeasure() {
      if (this.currentView !== "recent-updates" || this.recentUpdateMeasureRaf !== null) {
        return;
      }
      const requestFrame = window.requestAnimationFrame || ((callback) => window.setTimeout(callback, 0));
      this.recentUpdateMeasureRaf = requestFrame(() => {
        this.recentUpdateMeasureRaf = null;
        this.measureRecentUpdates();
      });
    },

    measureRecentUpdates() {
      if (this.currentView !== "recent-updates") {
        return;
      }
      const nextColumns = { ...this.recentUpdateColumns };
      let changed = false;
      for (const grid of document.querySelectorAll("[data-recent-update-grid]")) {
        const key = this.recentUpdateTaskKey(grid.dataset.recentUpdateTaskId);
        if (!key || !grid.clientWidth) continue;
        // The grid uses unnamed tracks; Chromium resolves auto-fill to one pixel width per column.
        const tracks = window.getComputedStyle(grid).gridTemplateColumns;
        if (!tracks || tracks === "none") continue;
        const columns = tracks.trim().split(/\s+/).length;
        if (nextColumns[key] !== columns) {
          nextColumns[key] = columns;
          changed = true;
        }
      }
      if (changed) this.recentUpdateColumns = nextColumns;
    },

    cardMediaIcon(item) {
      if (this.isStandaloneVideoFolder(item)) return "#icon-video";
      return item?.livephoto_count > 0 ? "#icon-livephoto" : "#icon-photos";
    },

    recentUpdateImageText(item) {
      // A standalone video can also have a still poster indexed as an image.
      if (this.isStandaloneVideoFolder(item)) {
        return `${Number(item.video_count || item.videos.length)} 条视频`;
      }
      const imageCount = Number(item?.image_count || item?.asset_count || 0);
      const livephotoCount = Number(item?.livephoto_count || 0);
      if (imageCount && livephotoCount) {
        return `${imageCount} 图 · ${livephotoCount} 动图`;
      }
      if (livephotoCount) {
        return `${livephotoCount} 个 Live Photo`;
      }
      return `${imageCount} 张图片`;
    },

    cloneRecentUpdates() {
      return {
        ...this.recentUpdates,
        groups: (this.recentUpdates?.groups || []).map((group) => ({
          ...group,
          items: [...(group.items || [])],
        })),
      };
    },

    cloneRecentUpdateDisclosure() {
      return {
        expanded: { ...this.recentUpdateExpanded },
        columns: { ...this.recentUpdateColumns },
      };
    },

    restoreRecentUpdateDisclosure(snapshot) {
      if (!snapshot) {
        return;
      }
      this.recentUpdateExpanded = { ...(snapshot.expanded || {}) };
      this.recentUpdateColumns = { ...(snapshot.columns || {}) };
    },

    removeFolderFromRecentUpdates(folderNames) {
      const removed = new Set(
        (Array.isArray(folderNames) ? folderNames : [folderNames])
          .map((name) => String(name || ""))
          .filter(Boolean),
      );
      if (!removed.size || !this.recentUpdates?.groups?.length) {
        return;
      }
      const groups = (this.recentUpdates.groups || [])
        .map((group) => ({
          ...group,
          items: (group.items || []).filter((item) => !removed.has(String(item?.folder_name || ""))),
        }))
        .filter((group) => group.items.length);
      this.recentUpdates = {
        ...this.recentUpdates,
        groups,
        total_groups: groups.length,
        total_items: groups.reduce((total, group) => total + group.items.length, 0),
      };
      this.reconcileRecentUpdateDisclosure(groups);
      this.$nextTick(() => this.scheduleRecentUpdatesMeasure());
    },

    async refreshTaskBoard() {
      await Promise.allSettled([this.refreshStatus(), this.refreshTasks()]);
    },

    runningTaskKey() {
      const status = this.pullStatus;
      return status.running ? [status.mode, status.last_run?.id, status.started_at].join("/") : "";
    },

    async controlCurrentTask(action) {
      if (this.taskControlBusy || !this.pullStatus.running || this.pullStatus.cancel_requested) return;
      if (action === "cancel" && this.cancelRunningKey !== this.runningTaskKey()) {
        this.cancelRunningKey = this.runningTaskKey();
        return;
      }
      this.cancelRunningKey = "";
      this.taskControlBusy = true;
      try {
        if (action === "cancel") await this.cancelTask();
        else if (action === "pause") await this.pauseTask();
        else await this.resumeTask();
      } catch (error) {
        this.notify("error", "任务操作失败", error.message);
        await this.refreshTaskBoard();
      } finally {
        this.taskControlBusy = false;
      }
    },

    hasTaskProgress(status) {
      // The task manager initializes all jobs with 0/1 and a nominal 1%.
      return Number(status?.total) > 0 && Number.isFinite(Number(status.processed))
        && !(Number(status.total) === 1 && Number(status.processed) === 0 && Number(status.progress || 0) <= 1);
    },

    taskContext(status) {
      const source = status.current_source || status.site_detail?.current_source;
      const post = status.current_post || status.site_detail?.current_post;
      return [source, post].filter(value => value && !status.message?.includes(value)).join(" · ");
    },

    taskFiltersActive() {
      return !!this.taskQuery.trim() || this.taskFilter !== "all";
    },

    filteredTaskRuns() {
      const query = this.taskQuery.trim().toLowerCase();
      const active = this.pullStatus.running ? this.pullStatus.last_run?.id : null;
      return (this.taskRuns || []).filter(item => {
        if (item.status === "running" && active != null && item.id === active) return false;
        if (this.taskFilter === "attention") {
          if (!["failed", "partial", "paused", "running"].includes(item.status)) return false;
        } else if (this.taskFilter !== "all" && this.taskFilter !== item.status) return false;
        return !query || [this.taskModeLabel(item.task_type), item.task_type, "#" + item.id,
          item.message, this.taskStatusText(item.status)].join(" ").toLowerCase().includes(query);
      });
    },

    visibleTaskRuns() {
      const runs = this.filteredTaskRuns();
      if (this.taskHistoryExpanded || this.taskFiltersActive()) {
        return runs;
      }
      const attention = runs.filter((item) => item.status !== "success");
      const recentSuccess = runs.filter((item) => item.status === "success").slice(0, 3);
      const seen = new Set();
      return [...attention, ...recentSuccess]
        .filter(item => !seen.has(item.id) && seen.add(item.id))
        .sort((left, right) => Number(right.id || 0) - Number(left.id || 0));
    },

    hasHiddenTaskRuns() {
      return !this.taskHistoryExpanded && this.visibleTaskRuns().length < this.filteredTaskRuns().length;
    },

    taskSummary(item) {
      const message = String(item?.message || item?.status || "");
      if (item?.status === "success" || item?.status === "running") {
        return message;
      }
      if (/timed out|timeout|超时/i.test(message)) {
        return "请求超时，请检查网络或提高超时设置。";
      }
      return "任务未完成，请查看日志与细节后重试。";
    },

    formatInspectorJson(payload) {
      try {
        return JSON.stringify(payload || {}, null, 2);
      } catch (error) {
        return String(payload || "");
      }
    },

    formatTaskDetail(taskLike = {}) {
      const details = taskLike.details || {};
      const stats = taskLike.stats || details || {};
      const taskDetail = taskLike.task_detail || details.task_detail || {};
      const events = taskLike.events || details.events || [];
      const completed = Array.isArray(taskDetail.completed) ? taskDetail.completed : [];
      const counters = this.taskCounterTags({ ...taskLike, stats, counters: taskLike.counters || details.counters || stats.counters || {} });
      const lines = [
        `目标：${taskDetail.target || taskLike.target || this.taskTargetText(taskLike)}`,
        `正在做：${taskDetail.doing || taskLike.current_step || taskLike.message || "已结束"}`,
        `即将做：${taskDetail.next || taskLike.next_step || this.taskNextText(taskLike)}`,
        `进度：${this.taskProgressText(taskLike)}`,
        "",
        "已完成：",
      ];
      if (completed.length) {
        completed.forEach((item, index) => lines.push(`${index + 1}. ${item}`));
      } else if (taskLike.status && taskLike.status !== "running") {
        lines.push(`1. ${taskLike.message || taskLike.status}`);
      } else {
        lines.push("暂无完成项，任务刚开始或正在准备范围。");
      }
      if (counters.length) {
        lines.push("", "量化统计：");
        counters.forEach((item) => lines.push(`${item.label}：${item.value}`));
      }
      const addedCount = Number(stats.added_items_total) || stats.added_items?.length || 0;
      if (addedCount) lines.push("", `本次新增：${addedCount} 条`);
      if (Array.isArray(stats.resolution_diagnostics) && stats.resolution_diagnostics.length) {
        lines.push("", "解析诊断：", this.formatInspectorJson(stats.resolution_diagnostics));
      }
      if (Array.isArray(stats.issues) && stats.issues.length) {
        const title = (taskLike.mode || taskLike.task_type) === "xhs-authors" ? "作者校验问题：" : "实况配对问题（最多显示 50 项）：";
        lines.push("", title, this.formatInspectorJson(stats.issues));
      }
      if ((taskLike.mode || taskLike.task_type) === "xhs-authors") {
        lines.push("", `全库检查 ${Number(stats.checked) || 0} 篇笔记，修复 ${Number(stats.repaired) || 0} 篇，正常 ${Number(stats.unchanged) || 0} 篇，待处理 ${Number(stats.unresolved) || 0} 篇`);
        (stats.issues || []).forEach((issue) => lines.push(this.xhsAuthText(issue.reason)));
        if (stats.unresolved_notes?.length) {
          lines.push("", "未能找到作者昵称的笔记：", this.formatInspectorJson(stats.unresolved_notes));
        }
      }
      if (events.length) {
        lines.push("", "事件日志：");
        events.slice(-40).forEach((event, index) => {
          const context = Object.entries(event)
            .filter(([key]) => !["at", "message"].includes(key))
            .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(",") : value}`)
            .join(" · ");
          lines.push(`${index + 1}. ${event.at || ""} ${event.message || ""}${context ? ` · ${context}` : ""}`.trim());
        });
      }
      return lines.join("\n");
    },

    taskTargetText(taskLike = {}) {
      const mode = taskLike.mode || taskLike.task_type;
      return {
        pull: "拉取订阅动态并刷新图库",
        "subscription-pull": "拉取当前订阅动态",
        "subscription-reload": "全量校验并拉取当前订阅",
        review: "处理待审核内容",
        validate: "校验图库完整性并修复缺失内容",
        index: "重建页面索引",
        "thumbnail-rebuild": "重建缩略图",
        "immich-enable": "检测并启用 Immich 缓存",
        "immich-refresh": "检测 Immich 索引",
        "immich-cleanup": "核对并卸载 ZZS 缩略图",
        "immich-disable": "恢复 ZZS 缩略图",
        "site-sync": "同步站点订阅",
        "xhs-import": "导入小红书点赞清单",
        "xhs-sync": "同步小红书本人点赞与媒体",
        "xhs-verify": "检查小红书本地归档完整性",
        "xhs-authors": "全库校验小红书作者昵称",
        "livephoto-check": "检查实况文件配对，不改动媒体",
        "livephoto-repair": "为可确定配对的实况文件补写配对标识",
        "livephoto-repair-errors": "自动找回实况原图并确认配对",
        "livephoto-manual": "按人工确认结果写入实况配对标识",
        "site-validate": "全量校验站点订阅",
        "storage-cleanup": "清理垃圾文件",
        startup: "启动后整理图库",
      }[mode] || "执行队列任务";
    },

    taskNextText(taskLike = {}) {
      if (taskLike.cancel_requested) {
        return "停止当前执行步骤并释放队列";
      }
      if (taskLike.status && taskLike.status !== "running") {
        return this.canRetryTask(taskLike) ? "可重新提交任务" : "无后续步骤";
      }
      return "继续执行队列中的下一步";
    },

    formatAddedItems(items) {
      const rows = Array.isArray(items) ? items : [];
      if (!rows.length) {
        return "本次没有新增内容。";
      }
      return rows
        .map((item, index) => {
          const lines = [
            `${index + 1}. ${item.title || `动态 ${item.top_dynamic_id}`}`,
            `   订阅: ${item.subscription_name || item.subscription_uid || "默认订阅"}`,
            `   时间: ${item.pub_time || "-"}`,
            `   类型: ${item.change_type === "updated" ? "补同步/更新" : "新增"}`,
            `   静态图: ${item.image_count || 0} · Live Photo: ${item.livephoto_count || 0} · 文件: ${item.saved_files || 0}`,
            `   动态ID: ${item.top_dynamic_id || "-"}`,
          ];
          return lines.join("\n");
        })
        .join("\n\n");
    },

    beginTaskInspectorMotion(trigger = null) {
      const opening = !this.taskInspector.open;
      window.clearTimeout(this.taskInspectorCloseTimer);
      this.taskInspectorCloseTimer = null;
      this.taskInspectorClosing = false;
      if (!opening) return 0;
      this.rememberControlMotionOrigin("task", trigger);
      return this.prepareLayerEntrance("task");
    },

    openCurrentTaskInspector(trigger = null) {
      const motion = this.beginTaskInspectorMotion(trigger);
      taskInspectorToken += 1;
      this.taskInspector = {
        open: true,
        title: this.pullStatus.running ? "当前运行任务" : "当前状态",
        subtitle: this.pullStatus.message || "空闲",
        body: this.formatTaskDetail(this.pullStatus),
      };
      this.taskInspectorLoading = false;
      this.syncBodyLock();
      this.enterGalleryLayer("task", motion);
    },

    openCurrentAddedItems(trigger = null) {
      const motion = this.beginTaskInspectorMotion(trigger);
      taskInspectorToken += 1;
      const items = this.pullStatus?.stats?.added_items || [];
      this.taskInspector = {
        open: true,
        title: "本次新增内容",
        subtitle: this.pullStatus.message || "当前任务",
        body: this.formatAddedItems(items) + (Number(this.pullStatus?.stats?.added_items_total) > items.length
          ? `\n\n共 ${this.pullStatus.stats.added_items_total} 条，当前显示最近 ${items.length} 条；完整记录可在任务结束后打开任务详情。` : ""),
      };
      this.taskInspectorLoading = false;
      this.syncBodyLock();
      this.enterGalleryLayer("task", motion);
    },

    async openTaskInspector(item, trigger = null) {
      const motion = this.beginTaskInspectorMotion(trigger);
      const token = ++taskInspectorToken;
      this.taskInspectorLoading = true;
      this.taskInspector = {
        open: true,
        title: `${item.task_type} #${item.id}`,
        subtitle: item.message || item.status,
        body: "正在加载日志与执行细节...",
      };
      this.syncBodyLock();
      this.enterGalleryLayer("task", motion);
      try {
        const payload = await this.api(`/api/tasks/${item.id}`);
        if (token !== taskInspectorToken || !this.taskInspector.open) return;
        const task = payload.item || item;
        this.taskInspector = {
          open: true,
          title: `${task.task_type} #${task.id}`,
          subtitle: task.message || task.status,
          body: this.formatTaskDetail(task),
        };
      } catch (error) {
        if (token !== taskInspectorToken || !this.taskInspector.open) return;
        this.taskInspector = {
          open: true,
          title: `${item.task_type} #${item.id}`,
          subtitle: item.message || item.status,
          body: `加载任务详情失败：${error.message}`,
        };
      } finally {
        if (token === taskInspectorToken) this.taskInspectorLoading = false;
      }
    },

    async openTaskAddedItems(item, trigger = null) {
      const motion = this.beginTaskInspectorMotion(trigger);
      const token = ++taskInspectorToken;
      this.taskInspectorLoading = true;
      this.taskInspector = {
        open: true,
        title: `任务 #${item.id} 的新增内容`,
        subtitle: item.message || item.status,
        body: "正在加载本次新增列表...",
      };
      this.syncBodyLock();
      this.enterGalleryLayer("task", motion);
      try {
        const payload = await this.api(`/api/tasks/${item.id}`);
        if (token !== taskInspectorToken || !this.taskInspector.open) return;
        const task = payload.item || item;
        const items = task?.details?.added_items || [];
        this.taskInspector = {
          open: true,
          title: `任务 #${task.id} 的新增内容`,
          subtitle: task.message || task.status,
          body: this.formatAddedItems(items),
        };
      } catch (error) {
        if (token !== taskInspectorToken || !this.taskInspector.open) return;
        this.taskInspector = {
          open: true,
          title: `任务 #${item.id} 的新增内容`,
          subtitle: item.message || item.status,
          body: `加载新增内容失败：${error.message}`,
        };
      } finally {
        if (token === taskInspectorToken) this.taskInspectorLoading = false;
      }
    },

    openQueuedTaskInspector(item, trigger = null) {
      const motion = this.beginTaskInspectorMotion(trigger);
      taskInspectorToken += 1;
      this.taskInspector = {
        open: true,
        title: `排队任务 #${item.queue_id}`,
        subtitle: item.label || item.kind,
        body: [
          `目标：${item.label || this.taskTargetText({ mode: item.kind })}`,
          `正在做：等待前序任务完成`,
          `即将做：排到第 ${item.position || "-"} 位后开始执行`,
          `进度：排队中`,
          "",
          `任务类型：${this.taskModeLabel(item.kind)}`,
          `入队时间：${item.queued_at || "-"}`,
        ].join("\n"),
      };
      this.taskInspectorLoading = false;
      this.syncBodyLock();
      this.enterGalleryLayer("task", motion);
    },

    closeTaskInspector(skipAnimation = false) {
      taskInspectorToken += 1;
      this.taskInspectorLoading = false;
      if (!this.taskInspector.open && !this.taskInspectorClosing) return;
      const generation = this.prepareLayerExit("task");
      window.clearTimeout(this.taskInspectorCloseTimer);
      this.taskInspectorCloseTimer = null;
      this.taskInspectorClosing = !skipAnimation && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      this.taskInspector = { ...this.taskInspector, open: false };
      const finish = () => {
        if (this.taskInspector.open || layerMotionGenerations.task !== generation) return;
        this.taskInspector = { open: false, title: "", subtitle: "", body: "" };
        this.taskInspectorClosing = false;
        this.taskInspectorCloseTimer = null;
        layerMotionOrigins.delete("task");
        this.syncBodyLock();
      };
      this.syncBodyLock();
      if (!this.finishGalleryLayer("task", generation, finish, skipAnimation || !this.taskInspectorClosing)) {
        this.taskInspectorCloseTimer = window.setTimeout(finish, 240);
      }
    },

    taskHasAddedItems(item) {
      return Number(item?.details?.added_items_total || item?.added_items_total) > 0
        || (Array.isArray(item?.details?.added_items) && item.details.added_items.length > 0);
    },

    currentTaskHasAddedItems() {
      return Number(this.pullStatus?.stats?.added_items_total) > 0
        || (Array.isArray(this.pullStatus?.stats?.added_items) && this.pullStatus.stats.added_items.length > 0);
    },

    taskModeLabel(mode) {
      const labels = {
        pull: "拉取",
        "subscription-pull": "订阅拉取",
        "subscription-reload": "全量订阅",
        review: "待审核",
        validate: "校验",
        index: "索引",
        "data-upgrade": "数据维护",
        "database-backup": "数据库备份",
        "thumbnail-rebuild": "缩略图",
        "immich-enable": "启用 Immich 缓存",
        "immich-refresh": "检测 Immich 索引",
        "immich-cleanup": "卸载 ZZS 缩略图",
        "immich-disable": "恢复 ZZS 缩略图",
        "immich-link": "启用 Immich 回收站",
        "immich-unlink": "关闭回收站联动",
        "immich-sync": "同步 Immich 变更",
        "immich-cache": "Immich 缓存",
        thumbnails: "缩略图",
        "site-sync": "站点同步",
        "xhs-import": "小红书导入",
        "xhs-sync": "小红书同步",
        "xhs-verify": "小红书归档检查",
        "xhs-authors": "小红书作者校验",
        "livephoto-check": "实况配对检查",
        "livephoto-repair": "修复实况配对",
        "livephoto-repair-errors": "修复实况异常",
        "livephoto-manual": "确认实况配对",
        "site-validate": "站点校验",
        "storage-cleanup": "存储清理",
        "storage-stats": "存储统计",
        "file-cleanup": "文件清理",
        "gallery-delete": "图库删除",
        clear: "清空内容",
        unsubscribe: "退订并删除",
        restore: "恢复内容",
        icons: "图标刷新",
        "subscription-icons": "动态图标",
        "site-icons": "站点图标",
        "duplicate-scan": "重复内容检测",
        "duplicate-trash": "重复贴文删除",
        "xhs-unlike": "小红书点赞操作（历史）",
        "duplicate-resolve": "仅保留贴文",
        "duplicate-cleanup": "重复图片清理",
        startup: "启动整理",
        idle: "空闲",
      };
      return labels[mode] || mode || "任务";
    },

    taskProgressValue(status) {
      const explicit = Number(status?.progress);
      if (Number.isFinite(explicit)) {
        return Math.max(0, Math.min(100, explicit));
      }
      const processed = Number(status?.processed);
      const total = Number(status?.total);
      if (Number.isFinite(processed) && Number.isFinite(total) && total > 0) {
        return Math.max(0, Math.min(100, Math.round((processed / total) * 100)));
      }
      return status?.running ? 8 : 0;
    },

    taskProgressText(status) {
      const processed = Number(status?.processed);
      const total = Number(status?.total);
      if (Number.isFinite(processed) && Number.isFinite(total) && total > 0) {
        return `${Math.min(processed, total)} / ${total} · ${this.taskProgressValue(status)}%`;
      }
      return status?.running ? `${status.current_step || status.message || "执行中"} · ${this.taskProgressValue(status)}%` : "无运行任务";
    },

    taskCounterTags(status) {
      const stats = status?.stats || {};
      const counters = status?.counters || status?.site_detail?.counters || {};
      const rows = [
        ["发现", counters.discovered ?? stats.matched],
        ["入库", counters.posts ?? stats.downloaded_candidates],
        ["下载", counters.downloaded ?? stats.saved_files],
        ["拦截", counters.blocked ?? stats.review_candidates],
        ["跳过", counters.skipped ?? stats.skipped],
        ["失败", counters.errors ?? stats.errors],
        ["检查组数", stats.checked],
        ["已配对", stats.paired],
        ["本次修复", stats.repaired],
        ["需修复", stats.needs_repair],
        ["缺失或歧义", stats.unpaired],
      ];
      return rows
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([label, value]) => ({ label, value: Number(value) || 0 }));
    },

    async pauseTask() {
      this.setImmediateTaskFeedback("正在暂停当前任务...", { paused: true });
      await this.api("/api/tasks/pause", { method: "POST" });
      await this.refreshStatus();
      await this.refreshTasks();
    },

    async resumeTask() {
      this.setImmediateTaskFeedback("正在继续当前任务...", { paused: false });
      await this.api("/api/tasks/resume", { method: "POST" });
      await this.refreshStatus();
      await this.refreshTasks();
    },

    async cancelTask() {
      this.setImmediateTaskFeedback("正在请求取消当前任务...", { cancel_requested: true });
      const result = await this.api("/api/tasks/cancel", { method: "POST" });
      await this.refreshStatus();
      await this.refreshTasks();
      this.notify("info", "已请求取消", result.message);
    },

    clearTaskLogsButtonLabel() {
      return this.taskLogsClearing ? "清理中…" : this.clearTaskLogsConfirmStep ? "确认清理" : "清理日志";
    },

    askClearTaskLogs() {
      if (!this.taskLogsClearing && this.taskRuns.length) this.clearTaskLogsConfirmStep = 1;
    },

    cancelClearTaskLogs() {
      this.clearTaskLogsConfirmStep = 0;
    },

    async confirmClearTaskLogs() {
      if (this.taskLogsClearing || this.clearTaskLogsConfirmStep < 1) {
        return;
      }
      const previousTaskRuns = [...(this.taskRuns || [])];
      const previousRecentUpdates = this.cloneRecentUpdates();
      const previousRecentUpdateDisclosure = this.cloneRecentUpdateDisclosure();
      this.taskRuns = (this.taskRuns || []).filter((item) => item.status === "running");
      this.clearTaskLogsConfirmStep = 0;
      this.notify("info", "正在清理任务日志", "页面已先更新，后台正在处理。");
      this.taskLogsClearing = true;
      try {
        const result = await this.api("/api/tasks/clear-finished", { method: "POST" });
        await Promise.all([
          this.refreshTasks(),
          this.lazyLoaded.recentUpdates || this.currentView === "recent-updates" ? this.refreshRecentUpdates() : Promise.resolve(),
        ]);
        this.notify("success", "任务日志已清理", result.message);
      } catch (error) {
        this.taskRuns = previousTaskRuns;
        this.recentUpdates = previousRecentUpdates;
        this.restoreRecentUpdateDisclosure(previousRecentUpdateDisclosure);
        this.notify("error", "清理失败", error.message || "任务日志已恢复。");
      } finally {
        this.taskLogsClearing = false;
      }
    },

    openImmichTrash() {
      this.closeGalleryLayers();
      this.currentView = "immichTrash";
      this.closeSidebarDrawer();
      this.scrollViewTop();
      this.loadImmichTrash().catch(() => {});
    },

    async loadImmichTrash() {
      const generation = linkedWriteGeneration;
      return this.loadPanel("immichTrash", "/api/immich-trash", payload => {
        this.immichTrash = payload.items || [];
        this.applyImmichStatus(payload.status, false, generation);
      });
    },

    visibleImmichTrash() {
      const query = this.immichTrashSearch.trim().toLowerCase();
      return this.immichTrash.filter(item => !query || [item.title, item.folder_name, item.subscription_name]
        .join(" ").toLowerCase().includes(query));
    },

    async restoreImmich(item) {
      if (this.immichRestoring) return;
      this.immichRestoring = this.pairDeleteKey(item.folder_name, item.pair_index);
      try {
        await this.api("/api/immich-trash/restore", {
          method: "POST", body: JSON.stringify({ folder_name: item.folder_name, pair_index: item.pair_index }),
        });
        delete this.deletedFolders[item.folder_name];
        delete this.deletedPairs[this.immichRestoring];
        this.invalidateDetailCache(item.folder_name);
        await Promise.allSettled([this.loadImmichTrash(), this.refreshMeta(), this.refreshSidebarCounts()]);
        this.notify("success", "已恢复到图库", item.title || item.folder_name);
      } finally {
        this.immichRestoring = "";
      }
    },

    async refreshTrash() {
      return this.loadPanel("trash", "/api/trash/items", (payload) => {
        this.trashItems = payload.items;
        this.lazyLoaded.trash = true;
        this.sidebarCounts = { ...this.sidebarCounts, trash: this.trashItems.length };
        const previousExpanded = { ...(this.trashGroupExpanded || {}) };
        this.trashGroupExpanded = Object.fromEntries(
          this.trashGroups().map((group) => [group.key, previousExpanded[group.key] ?? false]),
        );
      });
    },

    trashGroupKey(item) {
      const uid = String(item?.subscription_uid || "").trim();
      if (uid) {
        return uid;
      }
      const name = String(item?.subscription_name || "").trim();
      return name ? `name:${name}` : "unknown";
    },

    trashGroups() {
      const groups = new Map();
      for (const item of this.trashItems || []) {
        const query = this.trashSearch.trim().toLowerCase();
        if (query && ![item.folder_name, item.folder?.title, item.subscription_name, item.deleted_at].join(" ").toLowerCase().includes(query)) continue;
        const key = this.trashGroupKey(item);
        const uid = String(item?.subscription_uid || "").trim();
        const name = String(item?.subscription_name || "").trim()
          || (uid.startsWith("site:") ? "站点订阅" : uid ? `UID ${uid}` : "未归属内容");
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            uid,
            name,
            is_site: uid.startsWith("site:"),
            latest_deleted_at: item.deleted_at || "",
            items: [],
          });
        }
        const group = groups.get(key);
        group.items.push(item);
        if (String(item.deleted_at || "") > String(group.latest_deleted_at || "")) {
          group.latest_deleted_at = item.deleted_at || "";
        }
      }
      return [...groups.values()].sort((left, right) => String(right.latest_deleted_at || "").localeCompare(String(left.latest_deleted_at || "")));
    },

    isTrashGroupExpanded(key) {
      return this.trashGroupExpanded[String(key)] === true;
    },

    toggleTrashGroup(key) {
      this.cancelRestoreTrash();
      const normalized = String(key);
      this.trashGroupExpanded = {
        ...this.trashGroupExpanded,
        [normalized]: !this.isTrashGroupExpanded(normalized),
      };
    },

    trashGroupIconUrl(group) {
      if (!group?.uid) {
        return "";
      }
      const item = (this.subscriptions || []).find((entry) => String(entry.uid) === String(group.uid));
      return item ? this.subscriptionIconUrl(item) : "";
    },

    currentViewerDeleteKey() {
      if (!this.viewer.folder?.folder_name || !this.viewer.pair?.pair_index) {
        return null;
      }
      return `${this.viewer.folder.folder_name}::${this.viewer.pair.pair_index}`;
    },

    pairDeleteKey(folderName, pairIndex) {
      if (!folderName || !pairIndex) {
        return null;
      }
      return `${folderName}::${pairIndex}`;
    },

    pairPlaceholderKey(folderName, pairIndex) {
      return `${folderName}:${pairIndex}`;
    },

    deletePairButtonLabel() {
      if (this.deletePairConfirmStep === 0) {
        return "删除";
      }
      return this.linkedForFolder(this.viewer.folder?.folder_name) ? "确认移入回收站" : "确认永久删除";
    },

    askDeleteViewerPair() {
      const key = this.currentViewerDeleteKey();
      if (!key) {
        return;
      }
      this.askDeletePair(this.viewer.folder.folder_name, this.viewer.pair.pair_index);
    },

    askDeletePair(folderName, pairIndex) {
      const key = this.pairDeleteKey(folderName, pairIndex);
      if (!key) {
        return;
      }
      this.cancelTrashCurrentFolder();
      this.deletePairConfirmKey = key;
      this.deletePairConfirmStep = 1;
    },

    cancelDeleteViewerPair() {
      this.deletePairConfirmKey = null;
      this.deletePairConfirmStep = 0;
    },

    async confirmDeleteViewerPair() {
      const folderName = this.viewer.folder?.folder_name;
      const pairIndex = this.viewer.pair?.pair_index;
      const key = this.currentViewerDeleteKey();
      if (!folderName || !pairIndex || this.deletePairConfirmKey !== key || this.deletePairConfirmStep < 1) {
        return;
      }
      await this.confirmDeletePair(folderName, pairIndex);
    },

    pairAssetDelta(pair) {
      const hasImage = !!(pair?.image || pair?.has_images);
      const hasLivephoto = !!(pair?.livephoto || pair?.has_livephoto);
      return {
        images: hasImage ? 1 : 0,
        livephotos: hasLivephoto ? 1 : 0,
        total: (hasImage ? 1 : 0) + (hasLivephoto ? 1 : 0),
      };
    },

    releaseFinishedPairCards(keepFolder = null) {
      for (const [key, card] of this.stagedPairTrash) {
        if (card.done && card.delivery.folder !== keepFolder) this.stagedPairTrash.delete(key);
      }
    },

    async trashDetailPair(pair, host) {
      const folder = this.detail.folder;
      const folderName = folder?.folder_name;
      const pairIndex = Number(pair?.pair_index);
      const key = this.pairDeleteKey(folderName, pairIndex);
      if (!key || pair.placeholder || !this.detail.open || this.detailClosing
          || folder.archive_state === "archiving" || this.stagedTrash.has(folderName)
          || this.stagedPairTrash.has(key) || this.pairDeletingKeys[key]
          || (host && host.dataset.detailKey !== key)
          || !this.detail.pairs.some(p => !p.placeholder && Number(p.pair_index) === pairIndex)
          || this.isGalleryItemDeleted({folder_name: folderName, pair_index: pairIndex})) return;
      this.cancelDeleteViewerPair();
      this.cancelTrashCurrentFolder();
      const linked = this.cardUsesImmichTrash(folder);
      const post = [folder.top_dynamic_id, folder.source_dynamic_id].map(id => String(id ?? ""));
      const image = host?.querySelector(".detail-preview-image");
      const frame = {back: image?.currentSrc || image?.getAttribute("src") || this.detailPairPreviewUrl(pair)};
      if (host && this.hoverPreviewCard === host) {
        window.clearTimeout(this.hoverPreviewTimer);
        this.hoverPreviewTimer = null;
        this.hoverPreviewCard = null;
      }
      const video = host?.querySelector(".hover-preview-video");
      if (video) {
        video.__hoverPlayRequest = (video.__hoverPlayRequest || 0) + 1;
        video.pause();
      }
      const card = this.createTrashCard(folderName, pairIndex, linked, post.some(Boolean) ? post : undefined, frame);
      const galleryRequestId = this.galleryRequestId;
      this.pairDeletingKeys[key] = true;
      try {
        const result = await this.runFolderMutation(folderName, () => this.sendDeletion(card.delivery), linked);
        if (appDestroyed || card.delivery.cancelled) return;
        if (result?.state === "cancelled") return this.restoreTrashCard(card);
        if (result?.state !== "success" && result?.ok !== true) throw new Error("未收到删除完成回执");
        this.expireTrashCard(card);
        card.done = true;
        this.beginGalleryDeletion(folderName, pairIndex);
        const delta = this.pairAssetDelta(pair);
        const here = this.detail.folder?.folder_name === folderName && (this.detail.open || this.detailClosing);
        const pairs = this.detailCache[folderName]?.pairs || (here ? this.detail.pairs : []);
        this.removeCachedDetailPair(folderName, pairIndex);
        // Keep the visible slot and its key until this post closes. Only the
        // saved detail, lightbox sequence and list cover lose the removed pair.
        if (here) {
          const current = this.detail.folder;
          this.detail.folder = {...current,
            image_count: Math.max(0, (current.image_count || 0) - delta.images),
            livephoto_count: Math.max(0, (current.livephoto_count || 0) - delta.livephotos),
            asset_count: Math.max(0, (current.asset_count || 0) - delta.total)};
        } else {
          this.stagedPairTrash.delete(key);
        }
        if (this.galleryViewMode === "pair") this.removePairFromGallery(folderName, pairIndex, {placeholder: true});
        this.finishPairDeletion(folderName, pairIndex, result, delta, pairs, galleryRequestId);
      } catch (error) {
        if (appDestroyed || card.delivery.cancelled) return;
        this.restoreTrashCard(card);
        this.notify("error", "图片删除未完成", error.message || "请刷新后核对。");
      } finally {
        delete this.pairDeletingKeys[key];
      }
    },

    finishPairDeletion(folderName, pairIndex, result, delta, pairs, galleryRequestId) {
      if (result.remove_empty_folder) {
        this.deletedFolders[folderName] = true;
        this.removeFolderFromGallery(folderName, {placeholder: this.galleryViewMode !== "pair"});
        this.invalidateDetailCache(folderName);
        if (this.detail.folder?.folder_name === folderName && !this.detail.pairs.length) this.closeDetail();
      } else {
        // Acknowledging our own trash revision skips a page reload. Update only
        // the affected covers, including copies shown in different recent groups.
        const covers = new Set();
        if (this.galleryViewMode === "folder" && galleryRequestId === this.galleryRequestId) {
          const card = this.galleryFolderCard(folderName);
          if (card && !card.__deleted_placeholder) covers.add(card);
        }
        for (const group of this.recentUpdates.groups || []) {
          const card = group.items?.find(item => item.folder_name === folderName);
          if (card) covers.add(card);
        }
        const removed = tile => Number(tile?.pair_index) === Number(pairIndex);
        for (const card of covers) {
          const tiles = (card.preview_tiles || []).filter(tile => !removed(tile));
          for (const pair of pairs) {
            if (tiles.length >= 4) break;
            if (removed(pair) || !pair.image || this.deletedPairs[this.pairDeleteKey(folderName, pair.pair_index)]
                || tiles.some(tile => tile.pair_index === pair.pair_index)) continue;
            tiles.push(pair.image);
          }
          card.preview_tiles = tiles;
          if (removed(card.random_cover)) card.random_cover = null;
          card.image_count = Math.max(0, (card.image_count || 0) - delta.images);
          card.asset_count = Math.max(0, (card.asset_count || 0) - delta.images);
          card.livephoto_count = Math.max(0, (card.livephoto_count || 0) - delta.livephotos);
          card.has_livephoto = card.livephoto_count > 0;
        }
      }
      this.schedulePostMutationRefresh(result, ["all", "favorites", "livephoto", "trash", "tasks"]);
    },

    async confirmDeletePair(folderName, pairIndex) {
      const key = this.pairDeleteKey(folderName, pairIndex);
      if (!folderName || !pairIndex || this.deletePairConfirmKey !== key || this.deletePairConfirmStep < 1 || this.pairDeletingKeys[key] || this.isGalleryItemDeleted({ folder_name: folderName, pair_index: pairIndex })) {
        return;
      }
      const useTrash = this.linkedForFolder(folderName);
      this.pairDeletingKeys[key] = true;
      this.beginGalleryDeletion(folderName, pairIndex);
      const galleryRequestId = this.galleryRequestId;
      const currentIndex = this.viewerIndex;
      const previousGallery = {
        items: [...(this.gallery.items || [])],
        total: this.gallery.total || 0,
      };
      const previousCache = this.detailCache[folderName] ? this.cloneDetailPayload(this.detailCache[folderName]) : null;
      const removedPair = (this.detail.folder?.folder_name === folderName ? this.detail.pairs || [] : []).find((pair) => Number(pair.pair_index) === Number(pairIndex))
        || (previousCache?.pairs || []).find((pair) => Number(pair.pair_index) === Number(pairIndex))
        || (this.gallery.items || []).find((item) => item.folder_name === folderName && Number(item.pair_index) === Number(pairIndex));
      const delta = this.pairAssetDelta(removedPair);
      const nextDetailPairs = (this.detail.pairs || []).filter((pair) => Number(pair.pair_index) !== Number(pairIndex));
      const nextSequence = (this.viewerSequence || []).filter(
        (entry) => !(entry.folder?.folder_name === folderName && Number(entry.pair?.pair_index) === Number(pairIndex)),
      );
      this.cancelDeleteViewerPair();
      if (this.detail.folder?.folder_name === folderName) {
        this.detail = {
          open: true,
          pairs: nextDetailPairs,
          folder: this.detail.folder
            ? {
                ...this.detail.folder,
                image_count: Math.max(0, (this.detail.folder.image_count || 0) - delta.images),
                livephoto_count: Math.max(0, (this.detail.folder.livephoto_count || 0) - delta.livephotos),
                asset_count: Math.max(0, (this.detail.folder.asset_count || 0) - delta.total),
              }
            : this.detail.folder,
          videos: this.detail.videos || [],
        };
        this.cacheDetailPayload(folderName, this.detail);
      }
      if (this.galleryViewMode === "pair") {
        this.removePairFromGallery(folderName, pairIndex, { placeholder: true });
      }
      if (this.detail.folder?.folder_name !== folderName) {
        this.removeCachedDetailPair(folderName, pairIndex);
      }
      if (this.viewer.open && this.viewer.folder?.folder_name === folderName && Number(this.viewer.pair?.pair_index) === Number(pairIndex)) {
        if (!nextSequence.length) {
          this.closeViewer();
        } else {
          this.viewerSequence = nextSequence;
          this.viewerIndex = Math.min(currentIndex, nextSequence.length - 1);
          this.openViewerEntry(nextSequence[this.viewerIndex], true, false);
        }
      } else if (this.viewer.open) {
        this.viewerSequence = nextSequence;
      }
      try {
        const result = await this.runFolderMutation(folderName,
          linked => this.submitDeletion(folderName, pairIndex, linked), useTrash);
        this.clearLocalGalleryCaches();
        const pairs = previousCache?.pairs || (this.detail.folder?.folder_name === folderName ? nextDetailPairs : []);
        this.finishPairDeletion(folderName, pairIndex, result, delta, pairs, galleryRequestId);
      } catch (error) {
        delete this.deletedPairs[key];
        this.clearLocalGalleryCaches();
        if (this.detail.folder?.folder_name === folderName) {
          this.detail = this.restoreDeletedDetailPair(this.detail, removedPair, delta);
        }
        if (this.detailCache[folderName]) {
          this.cacheDetailPayload(folderName, this.restoreDeletedDetailPair(this.detailCache[folderName], removedPair, delta));
        }
        this.restoreDeletedGalleryItems(previousGallery.items,
          item => item.folder_name === folderName && Number(item.pair_index) === Number(pairIndex), galleryRequestId);
        this.notify("error", "删除失败", error.message || "后台删除失败，页面内容已恢复。");
      } finally {
        delete this.pairDeletingKeys[key];
      }
    },

    async createSubscription() {
      const uid = String(this.newSubscriptionUid || "").trim();
      if (!uid) {
        this.notify("error", "无法添加订阅", "请输入有效的 UID。");
        return;
      }
      if (pendingSubscriptionUids.has(uid)) return;
      pendingSubscriptionUids.add(uid);
      const tempUid = `pending-${uid}`;
      this.newSubscriptionUid = "";
      if (!this.subscriptions.some((item) => String(item.uid) === uid)) {
        this.subscriptions = [{
          uid: tempUid,
          pendingUid: uid,
          uname: `正在添加 ${uid}`,
          status: "pending",
          pull_images: true,
          image_min_count: 6,
          pull_livephoto: true,
          include_forwarded: false,
          folder_count: 0,
          image_count: 0,
          livephoto_count: 0,
        }, ...this.subscriptions];
      }
      this.notify("info", "正在添加订阅", `已开始添加 UID ${uid}。`);
      let result;
      try {
        result = await this.api("/api/subscriptions", {
          method: "POST",
          body: JSON.stringify({ uid }),
        });
      } catch (error) {
        this.subscriptions = this.subscriptions.filter((item) => item.uid !== tempUid);
        if (!this.newSubscriptionUid) this.newSubscriptionUid = uid;
        this.notify("error", "添加订阅失败", error.message || "请稍后重试。");
        return;
      } finally {
        pendingSubscriptionUids.delete(uid);
      }
      const existing = this.subscriptions.find((item) => String(item.uid) === uid);
      const saved = this.normalizeSubscriptionItem({ ...existing, ...result.item });
      const others = this.subscriptions.filter((item) => item.uid !== tempUid && String(item.uid) !== uid);
      this.subscriptions = [saved, ...others];
      this.sidebarCounts = {
        ...this.sidebarCounts,
        subscriptions: this.subscriptions.filter((item) => !item.pendingUid).length,
      };
      this.notify("success", "订阅已添加", result.message);
      await Promise.allSettled([this.loadSubscriptions(), this.refreshMeta()]);
    },

    async updateSubscriptionSetting(item, field, value) {
      const allowed = ["pull_images", "image_min_count", "pull_livephoto", "include_forwarded"];
      if (!allowed.includes(field)) {
        return;
      }
      const normalizeImageThreshold = (input, fallback = 6) => {
        const parsed = Number(input);
        if (!Number.isFinite(parsed)) {
          return fallback;
        }
        return Math.max(-1, Math.min(12, parsed));
      };
      const previous = {
        pull_images: !!item.pull_images,
        image_min_count: normalizeImageThreshold(item.image_min_count, 6),
        pull_livephoto: !!item.pull_livephoto,
        include_forwarded: !!item.include_forwarded,
      };
      if (field === "image_min_count") {
        item.image_min_count = normalizeImageThreshold(value, 6);
        item.pull_images = item.image_min_count >= 0;
      } else {
        item[field] = !!value;
      }
      try {
        const result = await this.api(`/api/subscriptions/${encodeURIComponent(item.uid)}`, {
          method: "PUT",
          body: JSON.stringify({
            pull_images: item.pull_images,
            image_min_count: item.image_min_count,
            pull_livephoto: item.pull_livephoto,
            include_forwarded: item.include_forwarded,
          }),
        });
        Object.assign(item, {
          ...result.item,
          pull_images: !!result.item.pull_images,
          image_min_count: normalizeImageThreshold(result.item.image_min_count, 6),
          pull_livephoto: !!result.item.pull_livephoto,
          include_forwarded: !!result.item.include_forwarded,
        });
        this.notify("success", "订阅策略已更新", result.message);
      } catch (error) {
        Object.assign(item, previous);
      }
    },

    async refreshSubscriptionProfile(uid) {
      const target = (this.subscriptions || []).find((item) => String(item.uid) === String(uid));
      const previousName = target?.uname;
      this.replaceSubscriptionLocally(uid, (item) => ({ ...item, uname: "正在刷新昵称..." }));
      try {
        const result = await this.api(`/api/subscriptions/${encodeURIComponent(uid)}/refresh-profile`, { method: "POST" });
        const refreshed = result.item || {};
        this.subscriptions = this.subscriptions.map((item) =>
          String(item.uid) === String(uid)
            ? {
                ...item,
                ...refreshed,
                icon_url: refreshed.icon_url || refreshed.avatar_url || item.icon_url || "",
                avatar_url: refreshed.avatar_url || item.avatar_url || "",
                pull_images: !!refreshed.pull_images,
                image_min_count: Number.isFinite(Number(refreshed.image_min_count)) ? Number(refreshed.image_min_count) : 6,
                pull_livephoto: !!refreshed.pull_livephoto,
                include_forwarded: !!refreshed.include_forwarded,
              }
            : item,
        );
        await this.refreshMeta();
        this.notify("success", "昵称已刷新", result.message);
      } catch (error) {
        this.replaceSubscriptionLocally(uid, (item) => ({ ...item, uname: previousName || item.uname || item.uid }));
        this.notify("error", "刷新昵称失败", error.message || "订阅名称已恢复。");
      }
    },

    async refreshSubscriptionIcon(uid) {
      const normalized = String(uid);
      if (!normalized || this.subscriptionIconRefreshingUid === normalized) {
        return;
      }
      if (normalized.startsWith("site:")) {
        this.subscriptionIconRefreshingUid = normalized;
        try {
          await this.refreshSiteSourceIcon({ id: normalized.replace(/^site:/, "") });
        } finally {
          this.subscriptionIconRefreshingUid = null;
        }
        return;
      }
      this.subscriptionIconRefreshingUid = normalized;
      this.iconLoadFailures = { ...this.iconLoadFailures, [normalized]: false };
      this.notify("info", "正在刷新订阅头像", "正在重新获取并下载该订阅的网站 icon。");
      try {
        const result = await this.api(`/api/subscriptions/${encodeURIComponent(normalized)}/refresh-icon`, { method: "POST" });
        const refreshed = result.item || {};
        this.subscriptions = (this.subscriptions || []).map((item) =>
          String(item.uid) === normalized
            ? this.normalizeSubscriptionItem({
                ...item,
                ...refreshed,
                icon_url: Object.prototype.hasOwnProperty.call(refreshed, "avatar_url")
                  ? (refreshed.icon_url || refreshed.avatar_url || "")
                  : (refreshed.icon_url || item.icon_url || ""),
                avatar_url: Object.prototype.hasOwnProperty.call(refreshed, "avatar_url")
                  ? (refreshed.avatar_url || "")
                  : (item.avatar_url || ""),
                avatar_tiny_url: Object.prototype.hasOwnProperty.call(refreshed, "avatar_tiny_url")
                  ? (refreshed.avatar_tiny_url || "")
                  : (item.avatar_tiny_url || ""),
                icon_tiny_url: Object.prototype.hasOwnProperty.call(refreshed, "avatar_tiny_url")
                  ? (refreshed.icon_tiny_url || refreshed.avatar_tiny_url || "")
                  : (refreshed.icon_tiny_url || item.icon_tiny_url || ""),
                image_min_count: Number.isFinite(Number(refreshed.image_min_count)) ? Number(refreshed.image_min_count) : item.image_min_count,
              })
            : item,
        );
        this.notify("success", "头像已刷新", result.message || "已更新订阅头像。");
      } catch (error) {
        this.notify("error", "头像刷新失败", error.message || "请稍后重试。");
      } finally {
        this.subscriptionIconRefreshingUid = null;
      }
    },

    jumpToSubscriptionSpace(uid) {
      const target = `https://space.bilibili.com/${encodeURIComponent(uid)}/dynamic`;
      window.open(target, "_blank", "noopener,noreferrer");
    },

    askSubscriptionReload(uid) {
      const normalized = String(uid);
      if (this.subscriptionReloadConfirmUid !== normalized) {
        this.subscriptionReloadConfirmUid = normalized;
        this.subscriptionReloadConfirmStep = 1;
        return;
      }
      this.subscriptionReloadConfirmStep = 2;
    },

    cancelSubscriptionReload() {
      this.subscriptionReloadConfirmUid = null;
      this.subscriptionReloadConfirmStep = 0;
    },

    async confirmSubscriptionReload(uid) {
      if (this.subscriptionReloadConfirmUid !== String(uid) || this.subscriptionReloadConfirmStep < 2) {
        return;
      }
      this.cancelSubscriptionReload();
      this.setImmediateTaskFeedback("正在提交当前订阅的全量校验拉取任务...");
      const result = await this.api(`/api/subscriptions/${encodeURIComponent(uid)}/reload`, { method: "POST" });
      await Promise.all([this.refreshStatus(), this.refreshTasks()]);
      this.notify("info", "任务已提交", result.message);
    },

    askSubscriptionDelete(uid) {
      if (this.unsubscribingUid) return;
      const key = String(uid);
      if (this.subscriptionDeleteConfirmUid !== key) {
        this.cancelSubscriptionReload();
        this.subscriptionDeleteConfirmUid = key;
        this.subscriptionDeleteLinked = !!this.immichCache.linked;
        this.subscriptionDeleteConfirmStep = 1;
        return;
      }
      this.subscriptionDeleteConfirmStep = 2;
    },

    cancelSubscriptionDelete() {
      this.subscriptionDeleteConfirmUid = null;
      this.subscriptionDeleteConfirmStep = 0;
      this.subscriptionDeleteLinked = false;
    },

    async confirmSubscriptionDelete(uid) {
      const key = String(uid);
      if (this.unsubscribingUid || this.subscriptionDeleteConfirmUid !== key || this.subscriptionDeleteConfirmStep < 2) return;
      const linked = this.subscriptionDeleteLinked;
      this.cancelSubscriptionDelete();
      if (linked !== !!this.immichCache.linked) {
        this.notify("error", "联动状态已变化", "请重新确认退订和删除方式。");
        return;
      }
      this.unsubscribingUid = key;
      try {
        const result = await this.api(`/api/subscriptions/${encodeURIComponent(key)}?linked=${linked}`, { method: "DELETE" });
        this.applyQueuedTaskFeedback(result);
        this.notify("info", "退订任务已提交", result.message || "完成后更新订阅列表，可在任务页面查看进度。");
      } catch (error) {
        this.notify("error", "退订提交失败", error.message || "请稍后重试。");
      } finally {
        this.unsubscribingUid = null;
      }
    },

    subscriptionReloadLabel(uid) {
      if (this.subscriptionReloadConfirmUid !== String(uid)) {
        return "全量校验拉取";
      }
      return this.subscriptionReloadConfirmStep >= 2 ? "确认全量校验拉取" : "再次确认拉取";
    },

    subscriptionDeleteLabel(uid) {
      const key = String(uid);
      if (this.unsubscribingUid === key) return "正在提交…";
      if (this.subscriptionDeleteConfirmUid !== key) return "退订并删除内容";
      return this.subscriptionDeleteConfirmStep === 1 ? "继续退订" : "确认退订并删除";
    },

    async toggleSubscriptionStatus(uid) {
      const target = (this.subscriptions || []).find((item) => String(item.uid) === String(uid));
      const previousStatus = target?.status;
      this.replaceSubscriptionLocally(uid, (item) => ({
        ...item,
        status: item.status === "paused" ? "active" : "paused",
      }));
      try {
        const result = await this.api(`/api/subscriptions/${encodeURIComponent(uid)}/toggle`, { method: "POST" });
        await this.loadSubscriptions();
        this.notify("success", "订阅状态已更新", result.message);
      } catch (error) {
        this.replaceSubscriptionLocally(uid, (item) => ({ ...item, status: previousStatus || item.status }));
        this.notify("error", "订阅状态更新失败", error.message || "订阅状态已恢复。");
      }
    },

    applyFolderFavorite(folderName, favorite) {
      for (const items of [this.gallery.items, this.videoFeed.items]) {
        if (!items?.length) continue;
        const record = galleryIndex(this, items).folders.get(folderName);
        if (!record) continue;
        items[record.offset].is_favorite = !!favorite;
        for (const offset of record.more || []) items[offset].is_favorite = !!favorite;
      }
      for (const folder of [this.detail.folder, this.videoNote.folder]) {
        if (folder?.folder_name === folderName) folder.is_favorite = !!favorite;
      }
      this.updateCachedDetailFavorite(folderName, !!favorite);
    },

    async toggleFavorite(item, event = null) {
      event?.stopPropagation();
      if (!item?.folder_name || this.favoritePending[item.folder_name]) return;
      const folderName = item.folder_name;
      this.favoritePending[folderName] = true;
      const favorite = !item.is_favorite;
      const previous = !!item.is_favorite;
      item.is_favorite = favorite;
      this.applyFolderFavorite(folderName, favorite);
      if (this.category === "favorites" && !favorite) this.removeFolderFromGallery(folderName);
      try {
        const result = await this.api(`/api/gallery/folders/${encodeURIComponent(folderName)}/favorite`, {
          method: "POST",
          body: JSON.stringify({ favorite }),
        });
        item.is_favorite = result.favorite;
        this.applyFolderFavorite(folderName, result.favorite);
        await Promise.all([this.refreshMeta(), this.applyMutationSidebarCounts(result, ["all", "favorites", "livephoto"])]);
        this.notify("success", result.favorite ? "已收藏" : "已取消收藏", result.message);
      } catch (error) {
        item.is_favorite = previous;
        this.applyFolderFavorite(folderName, previous);
        await this.refreshGallery(true).catch(() => {});
        this.notify("error", "收藏失败", error.message || "请稍后重试");
      } finally {
        delete this.favoritePending[folderName];
      }
    },

    cardPrimaryText(item) {
      if (this.isSiteGalleryItem(item)) {
        return item.title || item.folder_name || "";
      }
      return item.text_prefix || item.title || item.folder_name || "";
    },

    cardSecondaryText(item) {
      if (this.isSiteGalleryItem(item)) {
        return this.truncateCardText(item.text_prefix || item.folder_name || "");
      }
      return item.title || item.folder_name || "";
    },

    isSiteGalleryItem(item) {
      return String(item?.subscription_uid || "").startsWith("site:");
    },

    truncateCardText(text) {
      const compact = String(text || "").trim();
      return compact.length > 20 ? `${compact.slice(0, 20)}…` : compact;
    },

    reviewItemRemoving(id) {
      return !!this.reviewRemovingIds[String(id)];
    },

    animateReviewItemRemoval(id) {
      const normalized = Number(id);
      this.reviewRemovingIds = { ...this.reviewRemovingIds, [String(normalized)]: true };
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || this.resolvedPerformanceMode === 'low';
      return new Promise((resolve) => {
        window.setTimeout(() => {
          this.animateCardLayout("review", ".review-card[data-review-id]", "data-review-id", () => {
            this.reviewItems = (this.reviewItems || []).filter((item) => Number(item.id) !== normalized);
            this.sidebarCounts = {
              ...this.sidebarCounts,
              review: Math.max(0, Number(this.sidebarCounts.review || 0) - 1),
            };
          }, 260);
          this.$nextTick(() => {
            const nextRemoving = { ...this.reviewRemovingIds };
            delete nextRemoving[String(normalized)];
            this.reviewRemovingIds = nextRemoving;
            resolve();
          });
        }, reduced ? 0 : 180);
      });
    },

    async approveReview(id) {
      const normalized = Number(id);
      if (!normalized || this.reviewActionId) {
        return;
      }
      const previousItems = [...(this.reviewItems || [])];
      this.reviewActionId = normalized;
      this.closeSourcePreview();
      this.setImmediateTaskFeedback("正在提交待审核放行任务...");
      const removal = this.animateReviewItemRemoval(normalized);
      try {
        const [result] = await Promise.all([
          this.api(`/api/review/${normalized}/approve`, { method: "POST" }),
          removal,
        ]);
        await Promise.all([this.refreshReview(), this.refreshStatus(), this.refreshMeta()]);
        this.notify("success", "已开始处理", result.message);
      } catch (error) {
        await removal;
        this.reviewItems = previousItems;
        this.sidebarCounts = { ...this.sidebarCounts, review: previousItems.length };
        this.notify("error", "拉取提交失败", error.message || "待审核列表已恢复。");
      } finally {
        this.reviewActionId = null;
      }
    },

    queuedTaskCancelLabel(task) {
      return this.queuedCancelConfirmId === Number(task.queue_id) ? "再次确认撤销" : "撤销任务";
    },

    askCancelQueuedTask(queueId) {
      const normalized = Number(queueId);
      if (!normalized) {
        return;
      }
      if (this.queuedCancelConfirmId !== normalized) {
        this.queuedCancelConfirmId = normalized;
        return;
      }
      this.confirmCancelQueuedTask(normalized);
    },

    cancelQueuedTaskPrompt() {
      this.queuedCancelConfirmId = null;
    },

    async confirmCancelQueuedTask(queueId) {
      const normalized = Number(queueId);
      if (!normalized || this.queuedCancelConfirmId !== normalized) {
        return;
      }
      const index = (this.queuedTasks || []).findIndex(item => Number(item.queue_id) === normalized);
      const previousItem = this.queuedTasks[index];
      const requestToken = panelRequestTokens.tasks || 0;
      this.queuedCancelConfirmId = null;
      this.queuedTasks = (this.queuedTasks || []).filter((item) => Number(item.queue_id) !== normalized);
      this.notify("info", "正在撤销排队任务", "页面已先更新，后台正在处理。");
      try {
        const result = await this.api(`/api/tasks/queue/${normalized}/cancel`, { method: "POST" });
        await Promise.allSettled([
          this.refreshTasks(), this.refreshStatus(),
          this.currentView === "review" ? this.refreshReview() : Promise.resolve(),
          this.currentView === "trash" ? this.refreshTrash() : Promise.resolve(),
        ]);
        this.notify("success", "已撤销排队任务", result.message);
      } catch (error) {
        if (previousItem && requestToken === (panelRequestTokens.tasks || 0)
            && !this.queuedTasks.some(item => Number(item.queue_id) === normalized)) {
          const items = [...this.queuedTasks];
          items.splice(Math.max(0, Math.min(index, items.length)), 0, previousItem);
          this.queuedTasks = items;
        }
        this.notify("error", "撤销未确认", error.message || "请刷新任务状态后重试。");
        this.refreshTasks().catch(() => {});
      }
    },

    canRetryTask(item) {
      const action = item?.details?.retry_action;
      if (action?.kind === "thumbnail-rebuild" && !["small", "thumb"].includes(action.level)) {
        return false;
      }
      return (item?.status === "failed" || (["partial", "cancelled"].includes(item?.status)
        && ["xhs-sync", "xhs-verify", "xhs-authors", "livephoto-check", "livephoto-repair", "livephoto-repair-errors",
          "livephoto-manual", "file-cleanup", "restore"].includes(item?.task_type))) && !!item?.details?.retry_action?.kind;
    },

    async retryTask(item) {
      if (!this.canRetryTask(item) || this.taskRetryPending[item.id]) {
        return;
      }
      this.taskRetryPending = { ...this.taskRetryPending, [item.id]: true };
      try {
        const result = await this.api(`/api/tasks/${item.id}/retry`, { method: "POST" });
        this.applyQueuedTaskFeedback(result);
        this.notify("info", "任务已重新提交", result.message);
      } catch (error) {
        this.notify("error", "重试提交失败", error.message || "请检查连接后重试。");
      } finally {
        const pending = { ...this.taskRetryPending };
        delete pending[item.id];
        this.taskRetryPending = pending;
      }
    },

    reviewApproveLabel(item) {
      return item?.payload?.validation_mode ? "重新拉取" : "放行下载";
    },

    async rejectReview(id) {
      const normalized = Number(id);
      if (!normalized || this.reviewActionId) {
        return;
      }
      const previousItems = [...(this.reviewItems || [])];
      this.reviewActionId = normalized;
      this.closeSourcePreview();
      const removal = this.animateReviewItemRemoval(normalized);
      this.notify("info", "已提交删除", "");
      try {
        const [result] = await Promise.all([
          this.api(`/api/review/${normalized}/reject`, { method: "POST" }),
          removal,
        ]);
        await Promise.all([this.refreshReview(), this.refreshMeta(), this.refreshTrash()]);
        void result;
      } catch (error) {
        await removal;
        this.reviewItems = previousItems;
        this.sidebarCounts = { ...this.sidebarCounts, review: previousItems.length };
        this.notify("error", "忽略失败", error.message || "待审核列表已恢复。");
      } finally {
        this.reviewActionId = null;
      }
    },

    async refreshLogs() {
      return this.loadPanel("logs", "/api/filter/logs", (payload) => {
        this.logs = payload.items;
        this.lazyLoaded.logs = true;
        this.sidebarCounts = { ...this.sidebarCounts, logs: this.logs.length };
      });
    },

    clearFilterLogsButtonLabel() {
      return this.filterLogsClearing ? "清理中…" : this.clearFilterLogsConfirmStep ? "确认清理" : "清理日志";
    },

    askClearFilterLogs() {
      if (!this.filterLogsClearing && this.logs.length) this.clearFilterLogsConfirmStep = 1;
    },

    cancelClearFilterLogs() {
      this.clearFilterLogsConfirmStep = 0;
    },

    async confirmClearFilterLogs() {
      if (this.filterLogsClearing || this.clearFilterLogsConfirmStep < 1) {
        return;
      }
      const previousLogs = [...(this.logs || [])];
      this.logs = [];
      this.clearFilterLogsConfirmStep = 0;
      this.notify("info", "正在清理过滤日志", "页面已先更新，后台正在处理。");
      this.filterLogsClearing = true;
      try {
        const result = await this.api("/api/filter/logs/clear", { method: "POST" });
        await this.refreshLogs();
        this.notify("success", "过滤日志已清理", result.message);
      } catch (error) {
        this.logs = previousLogs;
        this.notify("error", "清理失败", error.message || "过滤日志已恢复。");
      } finally {
        this.filterLogsClearing = false;
      }
    },

    connectIntranet() {
      try {
        window.galleryNetwork.connect(this.settings);
      } catch (error) {
        this.settingsError = error.message || "内网地址无效";
      }
    },

    async loadSettings() {
      const token = ++settingsReadToken;
      settingsAuxController?.abort();
      settingsAuxController = null;
      if (this.settingsDirty()) return;
      const fingerprint = this.settingsFingerprint();
      let applied = false;
      const loaded = await this.loadPanel("settings", "/api/settings", (settings) => {
        if (token !== settingsReadToken || this.settingsSaving || this.settingsDirty() || fingerprint !== this.settingsFingerprint()) return;
        this.settings = interfaceSettings(settings);
        this.hasLocalInterfacePreferences = ["gallery_performance_mode", "livephoto_hover_preview", "video_hover_preview"]
          .some(key => settings[key] == null && localStorage.getItem(key) != null);
        this.savedGalleryDefaultRandom = settings.gallery_default_random === true;
        this.settingsError = settings.intranet_config_error || "";
        document.title = settings.app_title || document.title;
        this.keywordText = (settings.ad_filter_keywords || []).join("\n");
        this.syncThemeState(settings);
        this.settingsBaseline = this.settingsFingerprint();
        this.lazyLoaded.settings = true;
        applied = true;
      });
      if (!loaded || !applied || token !== settingsReadToken || appDestroyed || this.currentView !== "settings") return;
      // Secondary maintenance statistics never hold the settings form hostage.
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      settingsAuxController = controller;
      const writeGeneration = linkedWriteGeneration;
      const read = (url, apply) => this.api(url, { signal: controller?.signal }).then(payload => {
        if (token === settingsReadToken && !appDestroyed && this.currentView === "settings"
            && !controller?.signal.aborted) apply(payload);
      });
      try {
        await Promise.allSettled([
          read("/api/health", health => {
            this.galleryIndexStatus = health.gallery_index || {};
            this.applyImmichStatus(health.immich_cache, true, writeGeneration);
          }),
          read("/api/settings/storage-stats", result => { this.storageStats = result.stats || {}; }),
          read("/api/settings/theme", spec => { if (!this.settingsDirty()) this.applyThemeSpec(spec); }),
          read("/api/settings/data-upgrade", result => { this.dataUpgrade = result; }),
        ]);
      } finally {
        if (settingsAuxController === controller) settingsAuxController = null;
      }
    },

    async checkDataUpgrade() {
      this.dataUpgrade = await this.api('/api/settings/data-upgrade');
    },

    async startDataUpgrade(action = 'upgrade') {
      if (this.dataUpgradeSubmitting) return;
      this.dataUpgradeSubmitting = true;
      try {
        await this.api('/api/settings/data-upgrade/start', { method: 'POST', body: JSON.stringify({ action }) });
        window.location.reload();
      } catch (error) {
        this.notify('error', '无法开始数据维护', error.message);
      } finally { this.dataUpgradeSubmitting = false; }
    },

    async loadDataCheckReport() {
      try {
        this.dataCheckReport = await this.api('/api/settings/data-upgrade/report');
        this.dataCheckReportPage = 1;
      } catch (error) { this.notify('error', '读取检查明细失败', error.message); }
    },

    dataCheckReportRows() {
      return (this.dataCheckReport?.items || []).slice((this.dataCheckReportPage - 1) * 50, this.dataCheckReportPage * 50);
    },

    formatBytes(value) {
      const bytes = Math.max(0, Number(value) || 0);
      if (bytes < 1024) {
        return `${bytes} B`;
      }
      const units = ["KB", "MB", "GB", "TB"];
      let size = bytes / 1024;
      let index = 0;
      while (size >= 1024 && index < units.length - 1) {
        size /= 1024;
        index += 1;
      }
      return `${size >= 10 ? size.toFixed(1) : size.toFixed(2)} ${units[index]}`;
    },

    storageStatsUpdatedText() {
      if (!this.storageStats?.updated_at) {
        return "尚未统计";
      }
      return this.formatDateTime(this.storageStats.updated_at);
    },

    formatDateTime(value) {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) {
        return String(value || "");
      }
      return date.toLocaleString("zh-CN", { hour12: false });
    },

    formatDateYMD(value) {
      const date = this.parseDateValue(value);
      if (!date) {
        return "";
      }
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, "0");
      const day = String(date.getDate()).padStart(2, "0");
      return `${year}/${month}/${day}`;
    },

    parseDateValue(value) {
      if (value === null || value === undefined || value === "") {
        return null;
      }
      if (typeof value === "number" && Number.isFinite(value)) {
        if (value <= 0) {
          return null;
        }
        const timestamp = value > 100000000000 ? value : value * 1000;
        const date = new Date(timestamp);
        return Number.isNaN(date.getTime()) ? null : date;
      }
      const raw = String(value).trim();
      if (!raw) {
        return null;
      }
      if (/^\d+$/.test(raw)) {
        return this.parseDateValue(Number(raw));
      }
      if (/[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(raw)) {
        const zoned = new Date(raw.replace(" ", "T"));
        return Number.isNaN(zoned.getTime()) ? null : zoned;
      }
      const match = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
      if (match) {
        const date = new Date(
          Number(match[1]),
          Number(match[2]) - 1,
          Number(match[3]),
          Number(match[4] || 0),
          Number(match[5] || 0),
          Number(match[6] || 0),
        );
        return Number.isNaN(date.getTime()) ? null : date;
      }
      const date = new Date(raw);
      return Number.isNaN(date.getTime()) ? null : date;
    },

    async refreshStorageStats(force = false) {
      if (this.storageStatsLoading) {
        return;
      }
      this.storageStatsLoading = true;
      try {
        const endpoint = force ? "/api/settings/storage-stats/refresh" : "/api/settings/storage-stats";
        const result = await this.api(endpoint, { method: force ? "POST" : "GET" });
        this.storageStats = result.stats || {};
        if (force && this.taskWasSubmitted(result)) {
          this.storageStatsQueued = true;
          this.applyQueuedTaskFeedback(result);
          this.notify("info", "统计任务已提交", result.message || "完成后更新统计数据，可在任务页面查看进度。");
        }
      } catch (error) {
        this.notify("error", force ? "统计提交失败" : "统计读取失败", error.message || "请稍后重试。");
      } finally {
        this.storageStatsLoading = false;
      }
    },

    async cleanupStorageTrash() {
      if (this.storageCleanupRunning) {
        return;
      }
      this.storageCleanupRunning = true;
      this.setImmediateTaskFeedback("正在提交垃圾文件清理任务...");
      try {
        const result = await this.api("/api/settings/storage-cleanup", { method: "POST" });
        await Promise.all([this.refreshStatus(), this.refreshTasks()]);
        this.notify("info", "垃圾清理已提交", result.message || "后台正在清理垃圾文件。");
      } catch (error) {
        this.notify("error", "垃圾清理提交失败", error.message || "请稍后重试。");
      } finally {
        this.storageCleanupRunning = false;
      }
    },

    async saveSettings() {
      if (this.settingsSaving) return;
      this.settingsError = "";
      const invalid = [...document.querySelectorAll('.settings-pane input')].find((input) => !input.checkValidity());
      if (invalid) {
        this.settingsError = `${invalid.closest('label')?.textContent?.trim() || '字段'}：请输入有效范围内的数值`;
        this.settingsGroup = invalid.closest('[data-settings-group]')?.dataset.settingsGroup || this.settingsGroup;
        this.$nextTick(() => invalid.reportValidity());
        return;
      }
      this.settingsSaving = true;
      try {
        const { auth, intranet_config_error, tiny_thumb_edge, tiny_thumb_quality, thumb_edge, thumb_quality, ...settingsPayload } = this.settings || {};
        const payload = {
          ...settingsPayload,
          wide_single_cover: Boolean(settingsPayload.wide_single_cover),
          hover_multi_cover: Boolean(settingsPayload.hover_multi_cover),
          random_cover_enabled: settingsPayload.random_cover_enabled !== false,
          gallery_default_random: settingsPayload.gallery_default_random === true,
          scheduler_enabled: Boolean(settingsPayload.scheduler_enabled),
          scheduler_interval_hours: Math.max(1, Number(settingsPayload.scheduler_interval_hours) || 12),
          site_scheduler_enabled: Boolean(settingsPayload.site_scheduler_enabled),
          site_scheduler_interval_hours: Math.max(1, Number(settingsPayload.site_scheduler_interval_hours) || 12),
          site_request_timeout: Math.max(30, Math.min(900, Number(settingsPayload.site_request_timeout) || 300)),
          site_request_sleep: Math.max(0, Number(settingsPayload.site_request_sleep) || 0),
          site_max_media_per_post: Math.max(1, Math.min(500, Number(settingsPayload.site_max_media_per_post) || 100)),
          site_proxy_enabled: Boolean(settingsPayload.site_proxy_enabled),
          site_proxy_host: String(settingsPayload.site_proxy_host || "127.0.0.1").trim() || "127.0.0.1",
          site_proxy_port: Math.max(1, Math.min(65535, Number(settingsPayload.site_proxy_port) || 7890)),
          review_source_open_mode: settingsPayload.review_source_open_mode === "popup" ? "popup" : "browser",
          duplicate_image_threshold: Math.max(1, Math.min(100, Number(settingsPayload.duplicate_image_threshold) || 2)),
          app_title: String(settingsPayload.app_title || "RC-WebGallery").trim() || "RC-WebGallery",
          video_default_loop: settingsPayload.video_default_loop !== false,
          video_default_volume: Math.max(0, Math.min(100, Math.round(Number(settingsPayload.video_default_volume) || 0))),
          small_thumb_edge: Math.max(64, Math.min(1024, Number(settingsPayload.small_thumb_edge) || 368)),
          small_thumb_quality: Math.max(1, Math.min(100, Number(settingsPayload.small_thumb_quality) || 50)),
          ad_filter_keywords: this.keywordText
            .split("\n")
            .map((item) => item.trim())
            .filter(Boolean),
        };
        this.notify("info", "正在保存设置", "前端已保留当前改动，后台正在写入。");
        const savedSettings = await this.api("/api/settings", {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        this.settings = { ...savedSettings, auth: auth || this.settings.auth };
        this.hasLocalInterfacePreferences = false;
        this.savedGalleryDefaultRandom = this.settings.gallery_default_random === true;
        this.keywordText = (this.settings.ad_filter_keywords || []).join("\n");
        this.settingsBaseline = this.settingsFingerprint();
        document.title = this.settings.app_title || document.title;
        await Promise.all([this.refreshMeta(), this.loadSettings()]);
        this.scheduleIdleWork(() => this.refreshDuplicates().catch(() => {}), 500);
        this.notify("success", "设置已保存", "配置已写入，内网跳转将在下次打开或刷新页面时生效。");
      } catch (error) {
        this.settingsError = error.message || "保存失败，当前改动仍然保留，请重试";
        if (this.settingsError.includes("内网") || this.settingsError.includes("config.json")) this.settingsGroup = "network";
        this.notify("error", "设置未保存", this.settingsError);
      } finally {
        this.settingsSaving = false;
      }
    },

    validateButtonLabel() {
      return this.validateConfirmStep === 0 ? "校验当前内容" : "再次确认校验";
    },

    revealValidateActions() {
      this.validateActionsRevealed = true;
    },

    askValidateContent() {
      this.validateConfirmStep = Math.min(this.validateConfirmStep + 1, 2);
    },

    cancelValidateContent() {
      this.validateConfirmStep = 0;
      this.validateActionsRevealed = false;
    },

    async confirmValidateContent() {
      if (this.validateConfirmStep < 1 || this.validateContentSubmitting) {
        return;
      }
      this.validateContentSubmitting = true;
      try {
        this.setImmediateTaskFeedback("正在提交内容校验任务...");
        const result = await this.api("/api/settings/validate-content", { method: "POST" });
        this.cancelValidateContent();
        await this.refreshStatus();
        await this.refreshTasks();
        this.notify("info", "校验任务已提交", result.message);
      } finally {
        this.validateContentSubmitting = false;
      }
    },

    // 危险操作总抽屉：收起时连同内部抽屉一起合上，并丢掉未完成的两步/三步确认，
    // 避免下次展开直接落在「确认清空」这类高危按钮上。
    collapseDangerOperations(element) {
      if (!element || element.open) {
        return;
      }
      for (const inner of element.querySelectorAll("details")) {
        inner.open = false;
      }
      this.cancelValidateContent();
      this.clearDataConfirmStep = 0;
    },

    rebuildIndexButtonLabel() {
      return this.rebuildIndexConfirmStep === 0 ? "重建页面索引" : "再次确认重建";
    },

    livephotoTaskKindSet() {
      return new Set(["livephoto-check", "livephoto-repair", "livephoto-repair-errors", "livephoto-manual"]);
    },

    livephotoTaskActive() {
      const kinds = this.livephotoTaskKindSet();
      if ((this.pullStatus?.queue || []).some((item) => kinds.has(item.kind))) return true;
      if ((this.queuedTasks || []).some((item) => kinds.has(item.kind))) return true;
      if ((this.taskRuns || []).some((item) => kinds.has(item.task_type) && item.status === "running")) return true;
      return kinds.has(String(this.pullStatus?.mode || ""));
    },

    livephotoLatestResult() {
      const kinds = this.livephotoTaskKindSet();
      const task = (this.taskRuns || []).find((item) => kinds.has(item.task_type)
        && ["success", "partial"].includes(item.status)
        && item.details
        && item.details.completed !== false);
      if (!task) return null;
      const details = task.details;
      const exceptionTargets = Array.isArray(details.exception_targets)
        ? details.exception_targets
        : (details.issues || []).filter((issue) => issue?.code && issue.code !== "metadata_error");
      return {
        id: task.id,
        label: this.taskModeLabel(task.task_type) || "实况配对检查",
        finishedAt: task.finished_at || "",
        subset: details.scan_scope === "subset" || Array.isArray(details.scope_folders)
          || (details.scan_scope !== "all" && !("scope_folders" in details) && !!details.source_task_id),
        checked: Number(details.checked) || 0,
        paired: Number(details.paired) || 0,
        repairable: Number(details.repairable) || (details.repairable_targets || []).length || 0,
        exceptions: exceptionTargets.length || Number(details.unpaired) || 0,
      };
    },

    livephotoRepairVisible() {
      const result = this.livephotoLatestResult();
      return !this.livephotoTaskActive() && !!result && result.repairable > 0;
    },

    livephotoExceptionVisible() {
      const result = this.livephotoLatestResult();
      return !this.livephotoTaskActive() && !!result && result.repairable === 0 && result.exceptions > 0;
    },

    livephotoResultText() {
      const result = this.livephotoLatestResult();
      if (!result) return "";
      const time = this.formatDateTime(result.finishedAt);
      const parts = [`检查 ${result.checked} 组`, `已配对 ${result.paired} 组`];
      if (result.repairable) parts.push(`待修复配对 ${result.repairable} 组`);
      if (result.exceptions) parts.push(`异常 ${result.exceptions} 组`);
      return `${result.label}（${result.subset ? "局部复查" : "全库检查"}）：${parts.join(" · ")}${time ? `（${time}）` : ""}`;
    },

    xhsAuthorTaskActive() {
      return this.pullStatus?.mode === "xhs-authors"
        || (this.pullStatus?.queue || []).some((item) => item.kind === "xhs-authors")
        || (this.queuedTasks || []).some((item) => item.kind === "xhs-authors")
        || (this.taskRuns || []).some((item) => item.task_type === "xhs-authors" && ["queued", "running", "paused"].includes(item.status));
    },

    xhsAuthorLatestTask() {
      return (this.taskRuns || []).find((item) => item.task_type === "xhs-authors");
    },

    async submitXhsAuthorCheck() {
      if (this.xhsAuthorSubmitting || this.xhsAuthorTaskActive()) return;
      this.xhsAuthorSubmitting = true;
      try {
        const result = await this.api("/api/settings/xhs/authors/check", { method: "POST" });
        await Promise.all([this.refreshStatus(), this.refreshTasks()]);
        this.notify("info", "作者校验已提交", result.message);
      } catch (error) {
        this.notify("error", "作者校验提交失败", error.message);
      } finally {
        this.xhsAuthorSubmitting = false;
      }
    },

    async submitLivephotoCheck() {
      if (this.livephotoSubmitting) return;
      this.livephotoSubmitting = true;
      try {
        const result = await this.api("/api/settings/livephoto/check", { method: "POST" });
        await Promise.all([this.refreshStatus(), this.refreshTasks()]);
        this.notify("info", "实况检查已提交", result.message);
      } catch (error) {
        this.notify("error", "实况任务提交失败", error.message);
      } finally {
        this.livephotoSubmitting = false;
      }
    },

    async submitLivephotoFollowup(action) {
      const source = this.livephotoLatestResult();
      if (!source || this.livephotoSubmitting) return;
      this.livephotoSubmitting = true;
      try {
        const result = await this.api(`/api/settings/livephoto/${source.id}/followup/${action}`, { method: "POST" });
        await Promise.all([this.refreshStatus(), this.refreshTasks()]);
        this.notify("info", action === "repair" ? "修复配对已提交" : "修复异常已提交", result.message);
      } catch (error) {
        this.notify("error", "实况修复任务提交失败", error.message);
      } finally {
        this.livephotoSubmitting = false;
      }
    },

    askRebuildGalleryIndex() {
      this.rebuildIndexConfirmStep = Math.min(this.rebuildIndexConfirmStep + 1, 2);
    },

    cancelRebuildGalleryIndex() {
      this.rebuildIndexConfirmStep = 0;
    },

    async confirmRebuildGalleryIndex() {
      if (this.rebuildIndexConfirmStep < 1 || this.rebuildIndexSubmitting) {
        return;
      }
      this.rebuildIndexSubmitting = true;
      try {
        this.setImmediateTaskFeedback("正在提交页面索引重建任务...");
        const result = await this.api("/api/settings/rebuild-gallery-index", { method: "POST" });
        this.cancelRebuildGalleryIndex();
        await Promise.all([this.refreshStatus(), this.refreshTasks(), this.loadSettings()]);
        this.notify("info", "索引任务已提交", result.message);
      } finally {
        this.rebuildIndexSubmitting = false;
      }
    },

    immichTaskMessage() {
      const status = this.pullStatus || {};
      if (status.running && status.mode?.startsWith("immich-")) return status.message || "正在处理";
      if (status.queue?.some(item => item.kind?.startsWith("immich-"))) return "已加入任务队列";
      return this.immichSubmitting ? "正在提交" : "";
    },

    discardImmichProfile() {
      for (const name of ["immichKey", "immichTrashKey"]) {
        const input = this.$refs?.[name];
        if (input) input.value = "";
      }
      this.immichProfile = { api: "", library: "", root: "/zzs", separate: false };
      this.immichProfileSaved = null;
      this.immichProfileChanged = false;
      this.immichProfileReset = false;
      this.immichProfileError = "";
      this.immichLibraries = [];
      this.immichMatches = [];
      this.immichAdvanced = false;
      this.immichManual = false;
      this.immichProfileOpen = false;
    },

    acceptImmichProfile(data) {
      this.discardImmichProfile();
      this.immichProfileSaved = data;
      this.immichProfile = { api: data.api, library: data.library, root: data.root, separate: data.has_trash_key };
      this.immichProfileError = data.error || "";
      this.immichProfileOpen = !data.has_key || !data.api || !data.library || !!data.error;
    },

    async readImmichProfile() {
      if (this.immichProfileBusy || this.immichProfileSaved) return;
      this.immichProfileBusy = "read";
      try {
        const data = await this.api("/api/settings/immich-cache/config", { cache: "no-store" });
        if (this.currentView === "settings") this.acceptImmichProfile(data);
      } catch (error) {
        this.immichProfileError = error.message || "读取连接配置失败";
      } finally {
        this.immichProfileBusy = "";
      }
    },

    editImmichProfile() {
      this.immichProfileChanged = true;
      this.immichMatches = [];
      this.immichProfileError = "";
      this.immichProfileReset = false;
      this.immichCleanupPlan = null;
      this.immichConfirmed = false;
      this.immichLinkConfirmed = false;
    },

    immichKeyHint(trash = false) {
      const saved = this.immichProfileSaved;
      const exists = trash ? saved?.has_trash_key : saved?.has_key;
      return exists && saved.api === this.immichProfile.api.trim() ? "已配置 · 留空保留" : "粘贴 API 密钥";
    },

    async submitImmichProfile(action, match = null) {
      if (this.immichProfileBusy || !this.immichProfileSaved) return;
      this.immichProfileBusy = action;
      this.immichProfileError = "";
      try {
        const profile = this.immichProfile;
        const payload = action === "reset" ? { action, confirmed: this.immichProfileReset } :
          { action, api: profile.api.trim(), key: this.$refs.immichKey.value.trim() };
        if (action === "save") {
          if (match) Object.assign(payload, { library: match.library, root: match.root });
          else if (this.immichManual && !this.immichCache.enabled) {
            Object.assign(payload, { library: profile.library.trim(), root: profile.root.trim() });
          }
          if (profile.separate) Object.assign(payload, {
            separate: true, trash_key: this.$refs.immichTrashKey.value.trim(),
          });
        }
        const result = await this.api("/api/settings/immich-cache/config", {
          method: "POST", headers: { "X-ZZS-Settings": "immich" }, body: JSON.stringify(payload),
          cache: "no-store", redirect: "error", timeoutMs: 60000,
        });
        if (result.matches) {
          if (!this.immichProfileSaved) return;
          this.immichMatches = result.matches;
          this.immichProfileError = result.error;
          if (!result.matches.length) this.immichAdvanced = true;
          return;
        }
        if (action === "libraries") {
          if (!this.immichProfileSaved) return;
          this.immichLibraries = result.libraries || [];
          if (!this.immichLibraries.length) this.immichProfileError = "未找到外部库，请先在 Immich 中接入图库";
          if (this.immichLibraries.length === 1 && !profile.library) {
            profile.library = this.immichLibraries[0].id;
            this.editImmichProfile();
          }
          return;
        }
        if (this.currentView === "settings" && this.settingsGroup === "media") this.acceptImmichProfile(result.connection);
        this.applyImmichStatus(result.status);
        this.notify("success", action === "reset" ? "已移除页面保存的配置" : "已保存 Immich 配置",
          action === "save" ? "图库挂载位置 " + result.connection.root : "");
      } catch (error) {
        this.immichProfileError = error.message || "配置操作失败";
      } finally {
        this.immichProfileBusy = "";
      }
    },

    applyImmichStatus(next, reloadTrash = true, generation = linkedWriteGeneration) {
      if (!next) return;
      if (generation !== linkedWriteGeneration || linkedWrites.size) return;
      const changed = this.immichCache.enabled !== next.enabled;
      const connectionChanged = !!this.immichCache.configured !== !!next.configured;
      const recycled = this.immichCache.trash_revision !== next.trash_revision || this.immichCache.linked !== next.linked;
      if (this.immichCleanupPlan !== next.plan || !next.can_clean) this.immichCleanupPlan = null;
      this.immichCache = next;
      if (connectionChanged && !recycled && this.searchActive() && this.searchQuery) this.refreshGalleryImmediately(true, false);
      if (next.enabled && this.currentView === "duplicates") this.openRecentUpdates();
      if (recycled) {
        this.immichLinkConfirmed = false;
        if (this.currentView === "immichTrash" && reloadTrash) this.loadImmichTrash().catch(() => {});
        if (!activeFolderMutations.size && !Object.keys(this.pairDeletingKeys).length) {
          this.deletedFolders = {};
          this.deletedPairs = {};
        }
        if (this.currentView === "gallery" && !this.stagedTrash.size) this.refreshGallery(true).catch(() => {});
        if (this.currentView === "recent-updates") this.refreshRecentUpdates().catch(() => {});
      }
      if (!changed && !recycled) return;
      this.immichConfirmed = false;
      this.cancelThumbnailRebuild();
      this.clearLocalGalleryCaches();
      this.detailCache = {};
      this.detailCacheOrder = [];
      if (changed && this.currentView !== "gallery") this.refreshGallery(true).catch(() => {});
    },

    async runImmichAction(action) {
      if (this.immichTaskMessage()) return;
      const cleanup = action === "cleanup";
      if (cleanup && (!this.immichCleanupPlan || this.immichCleanupPlan !== this.immichCache.plan)) return;
      this.immichSubmitting = true;
      try {
        const result = await this.api(`/api/settings/immich-cache/${action}`, {
          method: "POST",
          body: JSON.stringify({ confirmed: action === "link" ? this.immichLinkConfirmed : cleanup || this.immichConfirmed,
            plan: this.immichCleanupPlan }),
        });
        this.immichCleanupPlan = null;
        this.applyQueuedTaskFeedback(result);
        this.notify("info", "Immich 缓存", result.message);
      } catch (error) {
        this.immichCleanupPlan = null;
        this.refreshStatus().catch(() => {});
      } finally {
        this.immichSubmitting = false;
      }
    },

    askThumbnailRebuild(level) {
      this.thumbnailRebuildConfirmLevel = level;
    },

    cancelThumbnailRebuild() {
      this.thumbnailRebuildConfirmLevel = null;
    },

    async confirmThumbnailRebuild(level) {
      if (this.thumbnailRebuildConfirmLevel !== level || this.thumbnailRebuildSubmitting) {
        return;
      }
      this.thumbnailRebuildSubmitting = true;
      try {
        this.setImmediateTaskFeedback(`正在提交 ${level} 缩略图重建任务...`);
        const result = await this.api(`/api/settings/rebuild-thumbnails/${encodeURIComponent(level)}`, { method: "POST" });
        this.cancelThumbnailRebuild();
        await Promise.all([this.refreshStatus(), this.refreshTasks(), this.loadSettings()]);
        this.notify("info", "缩略图任务已提交", result.message);
      } finally {
        this.thumbnailRebuildSubmitting = false;
      }
    },

    askResetSubscriptionIcons() {
      if (!this.resetSubscriptionIconsRunning) {
        this.resetSubscriptionIconsConfirmStep = 1;
      }
    },

    cancelResetSubscriptionIcons() {
      if (!this.resetSubscriptionIconsRunning) {
        this.resetSubscriptionIconsConfirmStep = 0;
      }
    },

    async confirmResetSubscriptionIcons() {
      if (this.resetSubscriptionIconsConfirmStep < 1 || this.resetSubscriptionIconsRunning) {
        return;
      }
      this.resetSubscriptionIconsRunning = true;
      this.resetSubscriptionIconsConfirmStep = 0;
      this.notify("info", "正在提交动态图标重置", "后台会逐个重新获取动态订阅头像。");
      try {
        const result = await this.api("/api/settings/reset-icons/subscriptions", { method: "POST" });
        this.iconLoadFailures = {};
        await Promise.all([this.refreshStatus(), this.refreshTasks()]);
        this.notify("success", "动态图标任务已提交", result.message || "后台正在刷新动态订阅头像。");
      } catch (error) {
        this.notify("error", "动态图标重置提交失败", error.message || "请稍后重试。");
      } finally {
        this.resetSubscriptionIconsRunning = false;
      }
    },

    askResetSiteIcons() {
      if (!this.resetSiteIconsRunning) {
        this.resetSiteIconsConfirmStep = 1;
      }
    },

    cancelResetSiteIcons() {
      if (!this.resetSiteIconsRunning) {
        this.resetSiteIconsConfirmStep = 0;
      }
    },

    async confirmResetSiteIcons() {
      if (this.resetSiteIconsConfirmStep < 1 || this.resetSiteIconsRunning) {
        return;
      }
      this.resetSiteIconsRunning = true;
      this.resetSiteIconsConfirmStep = 0;
      this.notify("info", "正在提交站点图标重置", "后台会逐个重新获取站点订阅图标。");
      try {
        const result = await this.api("/api/settings/reset-icons/sites", { method: "POST" });
        this.iconLoadFailures = {};
        await Promise.all([this.refreshStatus(), this.refreshTasks()]);
        this.notify("success", "站点图标任务已提交", result.message || "后台正在刷新站点订阅图标。");
      } catch (error) {
        this.notify("error", "站点图标重置提交失败", error.message || "请稍后重试。");
      } finally {
        this.resetSiteIconsRunning = false;
      }
    },

    askResetXhsIcons() {
      if (!this.resetXhsIconsRunning) {
        this.resetXhsIconsConfirmStep = 1;
      }
    },

    cancelResetXhsIcons() {
      if (!this.resetXhsIconsRunning) {
        this.resetXhsIconsConfirmStep = 0;
      }
    },

    async confirmResetXhsIcons() {
      if (this.resetXhsIconsConfirmStep < 1 || this.resetXhsIconsRunning) {
        return;
      }
      this.resetXhsIconsRunning = true;
      this.resetXhsIconsConfirmStep = 0;
      this.notify("info", "正在提交小红书图标重置", "后台会重新检查小红书登录状态并刷新图标。");
      try {
        const result = await this.api("/api/settings/reset-icons/xhs", { method: "POST" });
        this.iconLoadFailures = {};
        await Promise.all([this.refreshStatus(), this.refreshTasks()]);
        this.notify("success", "小红书图标任务已提交", result.message || "后台正在刷新小红书订阅图标。");
      } catch (error) {
        this.notify("error", "小红书图标重置提交失败", error.message || "请稍后重试。");
      } finally {
        this.resetXhsIconsRunning = false;
      }
    },

    // 界面配色：滑杆只改本地草稿，服务端派生才是最终结果，因此预览用同一套算法在前端复刻。
    applyThemeSpec(spec) {
      if (!spec || typeof spec !== "object") {
        return;
      }
      if (spec.defaults && typeof spec.defaults === "object") {
        this.themeDefaults = UI_THEME_ENGINE.normalize(spec.defaults);
      }
      if (spec.bounds && typeof spec.bounds === "object") {
        for (const key of ["hue", "saturation", "value"]) {
          const bound = spec.bounds[key];
          if (Array.isArray(bound) && bound.length === 2 && bound.every((item) => Number.isFinite(Number(item)))) {
            this.themeBounds = { ...this.themeBounds, [key]: [Number(bound[0]), Number(bound[1])] };
          }
        }
      }
    },

    syncThemeState(settings) {
      const saved = UI_THEME_ENGINE.normalize(settings?.ui_theme);
      const stamp = UI_THEME_ENGINE.revision(saved);
      if (stamp === this.themeSavedRevision && Object.keys(this.themeSwatches || {}).length) {
        // 已同步过：保留用户正在调整的草稿，别让别处的保存动作把它冲掉。
        return;
      }
      this.themeSaved = saved;
      this.themeSavedRevision = stamp;
      this.themeDraft = { ...saved };
      this.refreshThemeSwatches();
    },

    refreshThemeSwatches() {
      const theme = UI_THEME_ENGINE.normalize(this.themeDraft);
      this.themeDraft = theme;
      const tint = (key) => UI_THEME_ENGINE.transformHex(UI_THEME_BASE_COLORS[key], theme);
      const accent = tint("accent");
      this.themeSwatches = {
        text: tint("text"),
        muted: tint("muted"),
        accent,
        accentSoft: UI_THEME_ENGINE.rgba(accent, 0.09),
        accent2: tint("accent2"),
        accentWarm: tint("accentWarm"),
        danger: tint("danger"),
        line: UI_THEME_ENGINE.rgba(tint("line"), 0.10),
        lineStrong: UI_THEME_ENGINE.rgba(tint("line"), 0.20),
        surface: tint("surface"),
        page: tint("page"),
        onAccent: "#ffffff",
      };
      this.themeContrastRatio = UI_THEME_ENGINE.contrast("#ffffff", accent);
    },

    selectThemePreset(preset) {
      if (this.themeSaving) return;
      this.themeDraft = UI_THEME_ENGINE.normalize(preset);
      this.themeResetConfirmStep = 0;
      this.refreshThemeSwatches();
    },

    themePresetActive(preset) {
      return UI_THEME_ENGINE.revision(preset) === UI_THEME_ENGINE.revision(this.themeDraft);
    },

    themePresetColor(preset) {
      return UI_THEME_ENGINE.transformHex(UI_THEME_BASE_COLORS.accent, preset);
    },

    themeSwatchList() {
      const entries = [
        ["主色", "accent"],
        ["强调色", "accent2"],
        ["暖色", "accentWarm"],
        ["警示", "danger"],
        ["正文", "text"],
        ["次要文字", "muted"],
        ["页面底色", "page"],
        ["卡片底色", "surface"],
      ];
      return entries.map(([label, key]) => ({ label, color: this.themeSwatches[key] || "#000000" }));
    },

    themePickerHex() {
      // 取色器只承担「选主色」这一件事：固定饱和度与明度，呈现该色相下的典型主色。
      return UI_THEME_ENGINE.rgbToHex(UI_THEME_ENGINE.hsvToRgb(this.themeDraft.hue, 0.62, 0.72));
    },

    setThemeHueFromHex(hex) {
      const rgb = UI_THEME_ENGINE.hexToRgb(hex);
      if (!rgb) {
        return;
      }
      const [hue] = UI_THEME_ENGINE.rgbToHsv(rgb);
      this.themeDraft = { ...this.themeDraft, hue: Math.round(hue * 10) / 10 };
      this.refreshThemeSwatches();
    },

    onThemeInput() {
      this.refreshThemeSwatches();
    },

    setThemeNumber(key, raw) {
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        return;
      }
      this.themeDraft = { ...this.themeDraft, [key]: value };
      this.refreshThemeSwatches();
    },

    themeParamText(key) {
      const value = Number(this.themeDraft[key] || 0);
      if (key === "hue") {
        return `${Math.round(value)}°`;
      }
      return `${Math.round(value * 100)}%`;
    },

    themeDraftChanged() {
      return UI_THEME_ENGINE.revision(this.themeDraft) !== this.themeSavedRevision;
    },

    themeHintText() {
      if (this.themeDraftChanged()) {
        return "有未保存的配色调整，点击「保存配色」后全站生效。";
      }
      const ratio = Number(this.themeContrastRatio || 0).toFixed(2);
      return Number(ratio) >= 4.5
        ? `已保存 · 按钮白字对比度 ${ratio}:1`
        : `按钮白字对比度 ${ratio}:1，建议降低明度。`;
    },

    themeBound(key, index) {
      const bound = this.themeBounds[key] || UI_THEME_BOUNDS[key];
      return bound[index];
    },

    async saveTheme() {
      if (this.themeSaving || !this.themeDraftChanged()) {
        return;
      }
      this.themeSaving = true;
      try {
        const result = await this.api("/api/settings/theme", {
          method: "POST",
          body: JSON.stringify(UI_THEME_ENGINE.normalize(this.themeDraft)),
        });
        const saved = UI_THEME_ENGINE.normalize(result?.theme);
        this.themeSaved = saved;
        this.themeSavedRevision = UI_THEME_ENGINE.revision(saved);
        this.themeDraft = { ...saved };
        this.notify("success", "配色已保存", "界面配色已写入，页面即将刷新以套用新色板。");
        setTimeout(() => window.location.reload(), 400);
      } catch (error) {
        this.notify("error", "配色保存失败", error.message || "请稍后重试。");
        this.themeSaving = false;
      }
    },

    askResetTheme() {
      if (!this.themeSaving) {
        this.themeResetConfirmStep = 1;
      }
    },

    cancelResetTheme() {
      if (!this.themeSaving) {
        this.themeResetConfirmStep = 0;
      }
    },

    async confirmResetTheme() {
      if (this.themeResetConfirmStep < 1 || this.themeSaving) {
        return;
      }
      this.themeSaving = true;
      this.themeResetConfirmStep = 0;
      try {
        const result = await this.api("/api/settings/theme/reset", { method: "POST" });
        const saved = UI_THEME_ENGINE.normalize(result?.theme);
        this.themeSaved = saved;
        this.themeSavedRevision = UI_THEME_ENGINE.revision(saved);
        this.themeDraft = { ...saved };
        this.refreshThemeSwatches();
        this.notify("success", "配色已恢复默认", "界面配色已重置为默认方案，页面即将刷新。");
        setTimeout(() => window.location.reload(), 400);
      } catch (error) {
        this.notify("error", "配色重置失败", error.message || "请稍后重试。");
        this.themeSaving = false;
      }
    },

    fullReloadButtonLabel() {
      return ["全量拉取", "确认拉取 1/3", "确认拉取 2/3", "确认全量拉取"][this.fullReloadConfirmStep];
    },

    askFullReload() {
      this.fullReloadConfirmStep = Math.min(this.fullReloadConfirmStep + 1, 3);
    },

    cancelFullReload() {
      this.fullReloadConfirmStep = 0;
    },

    async confirmFullReload() {
      if (this.fullReloadConfirmStep < 3) {
        return;
      }
      this.setImmediateTaskFeedback("正在提交全量拉取任务...");
      const result = await this.api("/api/pull/reload-all", { method: "POST" });
      this.fullReloadConfirmStep = 0;
      await Promise.all([this.refreshStatus(), this.refreshTasks()]);
      this.notify("info", "已提交全量拉取", result.message);
    },

    clearDataButtonLabel() {
      return ["清空所有内容数据", "确认清空 1/3", "确认清空 2/3", "确认清空全部内容"][this.clearDataConfirmStep];
    },

    askClearAllData() {
      this.clearDataConfirmStep = Math.min(this.clearDataConfirmStep + 1, 3);
    },

    cancelClearAllData() {
      this.clearDataConfirmStep = 0;
    },

    async confirmClearAllData() {
      if (this.clearDataConfirmStep < 3 || this.clearDataSubmitting) {
        return;
      }
      this.clearDataSubmitting = true;
      this.clearDataConfirmStep = 0;
      try {
        const result = await this.api("/api/settings/clear-data", { method: "POST" });
        this.clearLocalGalleryCaches();
        if (this.taskWasSubmitted(result)) {
          this.applyQueuedTaskFeedback(result);
          this.notify("info", "清空任务已提交", result.message || "完成后更新内容，可在任务页面查看进度。");
        } else {
          this.applyClearedContent();
          await Promise.allSettled([this.refreshMeta(), this.refreshStatus()]);
          this.notify("success", "内容已清空", result.message);
        }
      } catch (error) {
        this.notify("error", "清空提交失败", error.message || "请稍后重试。");
      } finally {
        this.clearDataSubmitting = false;
      }
    },

    applyClearedContent() {
      this.closeGalleryLayers();
      this.clearLocalGalleryCaches();
      this.galleryRequestId += 1;
      this.galleryRenderToken += 1;
      galleryFetchController?.abort();
      this.cancelGalleryBatchWork();
      this.galleryLoading = false;
      this.galleryHasLocalEdits = false;
      for (const card of this.stagedTrash.values()) window.clearTimeout(card.timer);
      for (const card of this.stagedPairTrash.values()) window.clearTimeout(card.timer);
      this.stagedTrash.clear();
      this.stagedPairTrash.clear();
      this.gallery = { ...this.gallery, items: [], total: 0, page: 1 };
      this.reviewItems = [];
      this.logs = [];
      this.taskRuns = [];
      this.queuedTasks = [];
      this.trashItems = [];
      this.duplicateGroups = [];
      this.invalidateDuplicateReads();
      this.cancelDuplicateConfirmations();
      this.duplicateGroupLoading = {};
      this.duplicateGroupErrors = {};
      this.duplicateTotal = 0;
      this.duplicateOffset = 0;
      this.duplicateHasMore = false;
      for (const key of ["review", "logs", "tasks", "trash"]) {
        panelRequestTokens[key] = (panelRequestTokens[key] || 0) + 1;
        panelFetchControllers.get(key)?.abort();
        panelFetchControllers.delete(key);
        this.panelLoading = { ...this.panelLoading, [key]: false };
      }
      this.cancelRecentUpdatesRead();
      this.resetRecentUpdateDisclosure();
      this.recentUpdates = { groups: [], total_groups: 0, total_items: 0 };
    },

    async pullAllSubscriptions() {
      if (this.currentView !== 'subscriptions' || this.allSubscriptionsPullPending) return;
      this.allSubscriptionsPullPending = true;
      try {
        const sources = [
          ['UP 主动态', '/api/pull/run'],
          ['站点订阅', '/api/site-sync'],
          ['小红书', '/api/xhs/sync'],
        ];
        const results = await Promise.allSettled(sources.map(([, url]) => this.api(url, { method: 'POST', body: '{}' })));
        const submitted = [], failed = [];
        results.forEach((result, index) => {
          const name = sources[index][0];
          if (result.status === 'fulfilled') submitted.push(name);
          else failed.push(`${name}：${result.reason?.message || '提交失败'}`);
        });
        if (submitted.length) this.clearLocalGalleryCaches();
        this.scheduleStatusRefresh();
        await Promise.allSettled([this.refreshStatus(), this.refreshTasks()]);
        this.notify(submitted.length ? (failed.length ? 'info' : 'success') : 'error',
          submitted.length ? (failed.length ? '部分订阅拉取已提交' : '全部订阅拉取已提交') : '拉取未能提交',
          [submitted.length ? `已提交：${submitted.join('、')}` : '', ...failed].filter(Boolean).join('；'));
      } finally {
        this.allSubscriptionsPullPending = false;
      }
    },

    async runPull() {
      if (this.currentView !== 'subscriptions' || this.subscriptionPanel !== 'up' || this.subscriptionPullPending) return;
      this.subscriptionPullPending = true;
      try {
        this.setImmediateTaskFeedback('正在提交 UP 主动态拉取任务...');
        const result = await this.api('/api/pull/run', { method: 'POST' });
        this.clearLocalGalleryCaches();
        this.scheduleStatusRefresh();
        await Promise.all([this.refreshStatus(), this.refreshTasks(), this.applyMutationSidebarCounts(result, ['all', 'video', 'livephoto', 'tasks'])]);
        this.notify('info', 'UP 主拉取已提交', result.message);
      } catch (error) {
        this.notify('error', '拉取失败', error.message || '请稍后重试');
      } finally {
        this.subscriptionPullPending = false;
      }
    },

    refreshStatus() {
      if (appDestroyed) return Promise.resolve();
      if (statusRefreshPromise) return statusRefreshPromise;
      const pending = this.refreshStatusNow();
      const result = Promise.resolve(pending).finally(() => {
        if (statusRefreshPromise === result) statusRefreshPromise = null;
      });
      statusRefreshPromise = result;
      return result;
    },

    async refreshStatusNow() {
      const previousRunning = this.lastRunning;
      const previousTaskId = this.lastTaskId;
      const previousSiteRunning = this.lastSiteRunning;
      const previousSiteTaskId = this.lastSiteTaskId;
      const generation = linkedWriteGeneration;
      const health = await this.api("/api/health");
      if (appDestroyed) return;
      const submittedTask = submittedTaskStatusPending;
      submittedTaskStatusPending = false;
      this.pullStatus = health.status || {};
      if (health.pending_deletions?.length && !readingDeletions && !activeFolderMutations.size) {
        this.pendingDeletions = health.pending_deletions;
        this.scheduleDeletionPoll(0);
      }
      this.applyImmichStatus(health.immich_cache, true, generation);
      this.siteStatus = health.site_status || {};
      this.siteStats = health.site_stats || {};
      this.galleryIndexStatus = health.gallery_index || this.galleryIndexStatus || {};
      if (health.sidebar_counts) {
        this.applySidebarCounts(health.sidebar_counts);
      }
      const hadStatus = statusObserved || previousTaskId != null || previousSiteTaskId != null;
      statusObserved = true;
      const completed = status => status.last_completed || (
        status.last_run && !["running", "queued", "pending"].includes(status.last_run.status)
          && (status.last_run.status || !status.running) ? status.last_run : null
      );
      const signature = task => task?.id ? JSON.stringify([task.id, task.status || "", task.finished_at || ""]) : null;
      const task = completed(this.pullStatus), siteTask = completed(this.siteStatus);
      const taskSignature = signature(task), siteSignature = signature(siteTask);
      const taskChanged = hadStatus && !!taskSignature && taskSignature !== completedTaskSignature;
      const siteChanged = hadStatus && !!siteSignature && siteSignature !== completedSiteTaskSignature;
      if (taskSignature) completedTaskSignature = taskSignature;
      if (siteSignature) completedSiteTaskSignature = siteSignature;
      const currentTaskId = this.pullStatus.last_run?.id || null;
      const currentSiteTaskId = this.siteStatus.last_run?.id || null;
      this.lastRunning = !!this.pullStatus.running;
      this.lastTaskId = currentTaskId;
      this.lastSiteRunning = !!this.siteStatus.running;
      this.lastSiteTaskId = currentSiteTaskId;
      const stopped = hadStatus && ((previousRunning && !this.pullStatus.running) || (previousSiteRunning && !this.siteStatus.running));
      if (taskChanged && task.task_type === "clear" && task.status === "success") this.applyClearedContent();
      if (taskChanged && ["failed", "partial", "cancelled"].includes(task.status)) {
        this.notify(task.status === "failed" ? "error" : "info", `${this.taskModeLabel(task.task_type)}${this.taskStatusText(task.status)}`,
          `${task.message || "任务未全部完成"}；请打开任务页面查看日志和可用的重试操作。`);
      }
      if (this.storageStatsQueued && !(this.pullStatus.running && this.pullStatus.mode === "storage-stats")
          && !(this.pullStatus.queue || []).some(item => (item.kind || item.task_type) === "storage-stats")) {
        this.storageStatsQueued = false;
        this.refreshStorageStats().catch(() => {});
      }
      if (taskChanged || siteChanged || stopped || submittedTask) {
        // A short task may finish between polls while its successor is already
        // running. The completed record is independent from the current worker.
        // One visible-panel refresh covers both worker completion signals.
        await Promise.allSettled([
          this.refreshMeta(),
          this.loadSubscriptions(),
          this.currentView === "review" ? this.refreshReview() : Promise.resolve(),
          this.currentView === "tasks" ? this.refreshTasks() : Promise.resolve(),
          this.currentView === "recent-updates" ? this.refreshRecentUpdates() : Promise.resolve(),
          this.currentView === "duplicates" ? this.refreshDuplicates() : Promise.resolve(),
          this.currentView === "logs" ? this.refreshLogs() : Promise.resolve(),
          this.currentView === "trash" ? this.refreshTrash() : Promise.resolve(),
          this.isSitePanelActive() ? this.refreshSites() : Promise.resolve(),
          this.refreshGalleryAfterTask(),
          this.currentView === "settings" ? this.loadSettings() : Promise.resolve(),
        ]);
      }
    },

    openTasks() {
      this.closeGalleryLayers();
      this.currentView = "tasks";
      this.closeSidebarDrawer();
      this.scrollViewTop();
      this.refreshTasks().catch(() => {});
      this.refreshSidebarCounts(["tasks"]).catch(() => {});
    },

    openTrash() {
      this.closeGalleryLayers();
      this.currentView = "trash";
      this.closeSidebarDrawer();
      this.scrollViewTop();
      this.refreshTrash().catch(() => {});
      this.refreshSidebarCounts(["trash"]).catch(() => {});
    },

    trashCardSource(folderName) {
      if (this.currentView === "gallery" && this.galleryViewMode === "folder") {
        return this.galleryFolderCard(folderName);
      }
      if (this.currentView === "recent-updates") {
        for (const group of this.recentUpdates.groups) {
          const item = group.items.find(entry => entry.folder_name === folderName);
          if (item) return item;
        }
      }
      return null;
    },

    requestFolderTrash(item) {
      const folder = item?.folder_name;
      if (!folder) return;
      if (this.trashCardSource(folder)) return this.trashFolderCard(folder, item);
      this.askTrashFolder(folder);
    },

    askTrashFolder(folderName) {
      this.cancelDeleteViewerPair();
      this.pendingTrashFolder = folderName || null;
    },

    cardUsesImmichTrash(item) {
      return !!this.immichCache.linked && !item?.waiting && item?.archive_state !== "waiting";
    },

    folderTrashLabel(item, confirm = false) {
      const action = this.cardUsesImmichTrash(item)
        ? "整帖移入 Immich 回收站" : "整帖移入垃圾桶并清理本地文件";
      return (confirm ? "确认" : "") + action;
    },

    cancelTrashCurrentFolder() {
      this.pendingTrashFolder = null;
    },

    galleryCardRects() {
      if (typeof document === "undefined" || !document.querySelectorAll) {
        return new Map();
      }
      const rects = new Map();
      document.querySelectorAll(".gallery-item-card[data-gallery-key]").forEach((element) => {
        const key = element.getAttribute("data-gallery-key");
        if (!key || element.classList.contains("deleted-placeholder-card")) {
          return;
        }
        rects.set(key, element.getBoundingClientRect());
      });
      return rects;
    },

    galleryCardRectFor(item) {
      const key = this.galleryItemKey(item);
      if (!key) {
        return null;
      }
      const element = document.querySelector(`[data-gallery-key="${this.cssEscape(key)}"]`);
      return element ? element.getBoundingClientRect() : null;
    },

    animateGalleryReflow(update) {
      this.animateCardLayout("gallery", ".gallery-item-card[data-gallery-key]", "data-gallery-key", update, 420);
    },

    animateCardLayout(group, selector, attribute, update, duration) {
      const generation = (cardLayoutGenerations[group] || 0) + 1;
      cardLayoutGenerations[group] = generation;
      const view = this.currentView;
      const request = group === "detail" ? this.detailRequestId : this.galleryRenderToken;
      const allowed = () => !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        && !document.hidden
        && this.resolvedPerformanceMode !== 'low'
        && (group === 'detail' ? this.detail.open && !this.detailClosing
          && !this.layerMotionPending.detail
          && !document.querySelector('.detail-shell')?.hasAttribute?.('data-layer-motion-active')
          : this.currentView === group && this.bodyLockTop === null);
      const movingAllowed = allowed();
      const scrollTop = window.scrollY || 0;
      const anchor = group === "gallery" && this.currentView === "gallery"
        && this.bodyLockTop === null && scrollTop > 0 ? this.captureGalleryAnchor() : null;
      const usable = element => element.isConnected !== false && !element.classList.contains('deleted-placeholder-card');
      const before = new Map();
      if (movingAllowed) {
        document.querySelectorAll(selector).forEach(element => {
          if (usable(element)) before.set(element.getAttribute(attribute), element.getBoundingClientRect());
        });
      }
      // Capture the rendered position before replacing an interrupted effect.
      for (const record of cardLayoutAnimations.values()) {
        if (record.group === group) record.release();
      }
      update();
      if (group !== "gallery" && (!movingAllowed || !before.size)) return;
      this.$nextTick(() => {
        if (cardLayoutGenerations[group] !== generation || this.currentView !== view
            || request !== (group === 'detail' ? this.detailRequestId : this.galleryRenderToken)) return;
        if (group === "gallery") {
          // Compensate before measuring animation deltas, even with reduced motion.
          if (anchor && this.bodyLockTop === null && Math.abs(window.scrollY - scrollTop) <= 1) {
            const card = document.querySelector(`[data-gallery-key="${this.cssEscape(anchor.key)}"]`);
            const delta = card && card.getBoundingClientRect().top - anchor.top;
            if (Math.abs(delta) > 1) window.scrollBy({ top: delta, left: 0, behavior: "instant" });
          }
        }
        if (!movingAllowed || !before.size || !allowed()) return;
        const moving = [];
        // Finish every geometry read before the first animation write.
        document.querySelectorAll(selector).forEach(element => {
          const previous = before.get(element.getAttribute(attribute));
          if (!previous || !usable(element) || typeof element.animate !== 'function') return;
          const current = element.getBoundingClientRect();
          const deltaX = previous.left - current.left;
          const deltaY = previous.top - current.top;
          if (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1) return;
          const viewport = window.innerHeight || Infinity;
          if ((previous.bottom < 0 && current.bottom < 0) || (previous.top > viewport && current.top > viewport)) return;
          moving.push({ element, deltaX, deltaY });
        });
        moving.forEach(({ element, deltaX, deltaY }) => {
          try {
            // Individual translate composes with hover/entrance transforms;
            // it never overwrites their transform or transition declarations.
            const animation = element.animate([
              { translate: `${deltaX}px ${deltaY}px` }, { translate: '0px 0px' },
            ], { duration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
            const record = { group, animation, timer: null, release: null };
            record.release = () => {
              if (cardLayoutAnimations.get(element) !== record) return;
              cardLayoutAnimations.delete(element);
              window.clearTimeout(record.timer);
              try { animation.cancel(); } catch (_) {}
            };
            cardLayoutAnimations.set(element, record);
            animation.finished?.then(record.release, record.release);
            record.timer = window.setTimeout(record.release, duration + 100);
          } catch (_) { /* Layout is already committed if WAAPI is unavailable. */ }
        });
      });
    },

    detailPairKey(pair) {
      return `${this.detail.folder?.folder_name || "detail"}::${pair?.pair_index || 0}`;
    },

    detailCardRects() {
      if (typeof document === "undefined" || !document.querySelectorAll) {
        return new Map();
      }
      const rects = new Map();
      document.querySelectorAll(".detail-card[data-detail-key]").forEach((element) => {
        const key = element.getAttribute("data-detail-key");
        if (key) {
          rects.set(key, element.getBoundingClientRect());
        }
      });
      return rects;
    },

    animateDetailReflow(update) {
      this.animateCardLayout("detail", ".detail-card[data-detail-key]", "data-detail-key", update, 360);
    },

    galleryDeletedPlaceholder(folderName, sourceItem, sourceRect = null, placeholderKey = folderName) {
      const ratio = sourceItem?.display_ratio || "4 / 5";
      return {
        __deleted_placeholder: true,
        __placeholder_id: `${folderName}:${Date.now()}`,
        __placeholder_key: placeholderKey,
        item_key: `deleted:${placeholderKey}:${Date.now()}`,
        folder_name: folderName,
        pair_index: sourceItem?.pair_index || null,
        title: sourceItem?.title || folderName,
        display_ratio: ratio,
        __placeholder_height: sourceRect?.height || null,
        __placeholder_width: sourceRect?.width || null,
        preview_tiles: [],
        asset_count: 0,
        image_count: 0,
        livephoto_count: 0,
      };
    },

    schedulePlaceholderCollapse() {
      window.clearTimeout(this.deletedGalleryTimer);
      collapseAfterUnlock = false;
      this.deletedGalleryTimer = window.setTimeout(() => {
        this.deletedGalleryTimer = null;
        // syncBodyLock resumes this after the last overlay finishes closing.
        if (this.bodyLockTop !== null) {
          collapseAfterUnlock = true;
          return;
        }
        if (this.galleryScrollSettling || this.pendingTrashFolder || this.deletePairConfirmKey || activeFolderMutations.size
            || Object.keys(this.pairDeletingKeys).length) {
          this.schedulePlaceholderCollapse();
          return;
        }
        if (!this.gallery.items?.some(item => item.__deleted_placeholder)) return;
        // One layout read and one reflow for the whole burst, after rollbacks.
        this.animateGalleryReflow(() => {
          const items = this.gallery.items.filter(item => !item.__deleted_placeholder);
          const removedBefore = this.gallery.items.slice(0, this.galleryRenderStart).filter(item => item.__deleted_placeholder).length;
          const columns = this.galleryGridColumns || 1;
          const remaining = Math.max(0, this.galleryRenderStart - removedBefore);
          const last = Math.max(0, Math.ceil((items.length - this.galleryWindowSize()) / columns));
          this.galleryRenderStart = Math.min(last, Math.floor(remaining / columns)) * columns;
          this.galleryRenderEnd = Math.min(items.length, this.galleryRenderStart + this.galleryWindowSize());
          this.gallery = { ...this.gallery, items };
        });
      }, 1500);
    },

    async trashCurrentFolder() {
      return this.trashFolderCard(this.detail.folder?.folder_name);
    },

    trashCoverFrame(host, item) {
      const collage = host.querySelector(".photo-collage");
      const image = collage?.querySelector(".photo-collage-tile img:not(.progressive-image-old)");
      const tiles = this.galleryPreviewTiles(item);
      // The opening tile is the original cover, including a random pick.
      // Resolve it once, before the hover grid can change or the row recycles.
      const back = image?.currentSrc || image?.getAttribute("src") || this.galleryTileUrl(tiles[0]);
      const expanded = collage?.dataset.coverHover === "open";
      if (expanded) this.expandPreviewTiles(tiles, item);
      const video = host.querySelector("video[data-cover-video]:not(.hidden)");
      if (video?.readyState >= 2) {
        video.pause();
        video.style.opacity = window.getComputedStyle(video).opacity;
        video.style.transition = "none";
      }
      return {back, expanded, front: tiles.map(tile => ({
        url: this.galleryTileUrl(tile), thumbhash: tile.thumbhash, width: tile.width, height: tile.height,
      }))};
    },

    // Only the server commits the deletion. Finishing this timer removes
    // the undo affordance, never the card or its original grid position.
    expireTrashCard(card) {
      if (card.expired) return;
      window.clearTimeout(card.timer);
      card.expired = true;
      card.frame = null;
      this.scheduleDeletionPoll(0);
    },

    resumeTrashCards() {
      for (const cards of [this.stagedTrash, this.stagedPairTrash]) {
        for (const card of cards.values()) {
          if (Date.now() >= card.deadline) this.expireTrashCard(card);
        }
      }
      this.scheduleDeletionPoll(0);
    },

    releaseTrashCards() {
      if (!this.stagedTrash.size) return;
      const names = [];
      for (const [folder, card] of this.stagedTrash) {
        window.clearTimeout(card.timer);
        if (card.delivery.cancelled) continue;
        this.deletedFolders[folder] = true;
        names.push(folder);
      }
      this.stagedTrash.clear();
      this.removeFoldersFromLocalGallery(names);
    },

    flipTrashFace(face, returning = false) {
      const card = face.parentElement;
      if (!card?.animate || document.hidden || this.resolvedPerformanceMode === "low"
          || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
      // Exchange the two faces edge-on. Rotate the card frame with its
      // contents, without rotating the grid cell or mirroring text.
      const duration = returning ? 320 : 390;
      const timing = {duration, direction: returning ? "reverse" : "normal"};
      const edge = "perspective(960px) scale(.944) rotateY(";
      const flat = "perspective(960px) scale(1) rotateY(0deg)";
      const turn = card.animate([
        {transform: flat, easing: "cubic-bezier(.45,0,.78,.56)"},
        {transform: edge + "-90deg)", offset: .45, easing: "steps(1,end)"},
        {transform: edge + "90deg)", offset: .451, easing: "cubic-bezier(.16,.7,.26,1)"},
        {transform: flat},
      ], timing);
      const show = (node, front) => node.animate([
        {visibility: front ? "visible" : "hidden", easing: "steps(1,end)"},
        {visibility: front ? "hidden" : "visible", offset: .451},
        {visibility: front ? "hidden" : "visible"},
      ], timing);
      show(face, false);
      card.querySelectorAll(":scope > .gallery-card-content, :scope > .photo-visual, :scope > .photo-meta, :scope > .detail-thumb")
        .forEach(node => show(node, true));
      return turn;
    },

    mountTrashFace(face, card, item) {
      if (!card || card.expired) return;
      const elapsed = Math.max(0, Date.now() - card.delivery.created);
      if (elapsed >= card.duration) return this.expireTrashCard(card);
      // Only the back uses a single cover. The mounted front keeps all of
      // its tiles until the card is edge-on, including on the reverse turn.
      const art = face.querySelector(".card-undo-cover");
      if (!card.frame) card.frame = this.trashCoverFrame(face.parentElement, item);
      const layer = document.createElement("i");
      if (card.frame.back) layer.style.backgroundImage = "url(" + JSON.stringify(card.frame.back) + ")";
      art.append(layer);
      art.style.animationDelay = -elapsed + "ms";
      art.style.animationDuration = card.duration + "ms";
      const turn = elapsed < 160 && this.flipTrashFace(face);
      const host = face.parentElement;
      if (card.delivery.pair !== null && host.querySelector(".hover-preview-video")) {
        const retire = () => {
          if (face.isConnected && !card.delivery.cancelled) this.stopHoverPreviewByCard(host);
        };
        if (turn) turn.finished.then(retire, retire);
        else retire();
      }
    },

    restoreTrashCard(card) {
      if (card.delivery.cancelled) return;
      const {folder, token, pair} = card.delivery;
      const cards = pair === null ? this.stagedTrash : this.stagedPairTrash;
      const key = pair === null ? folder : this.pairDeleteKey(folder, pair);
      card.delivery.cancelled = true;
      window.clearTimeout(card.timer);
      if (pair === null) delete this.deletedFolders[folder];
      this.clearLocalGalleryCaches();
      if (cards.get(key)?.delivery.token !== token) {
        this.reloadAfterRemoteDeletion();
        return;
      }
      const release = () => {
        if (cards.get(key)?.delivery.token !== token) return;
        for (const face of faces) {
          if (pair === null) restoreExpandedPreview?.(face.parentElement);
          else if (face.parentElement?.querySelector(".hover-preview-video:not(.hidden)")) {
            this.stopHoverPreviewByCard(face.parentElement);
          }
        }
        cards.delete(key);
      };
      const faces = document.querySelectorAll('.card-undo[data-trash-token="' + token + '"]');
      let turn;
      for (const face of faces) turn = this.flipTrashFace(face, true);
      if (turn) turn.finished.then(release, release);
      else release();
    },

    async undoCardTrash(folderName, pairIndex = null) {
      const card = pairIndex === null ? this.stagedTrash.get(folderName)
        : this.stagedPairTrash.get(this.pairDeleteKey(folderName, pairIndex));
      if (!card || card.expired || card.undoing || card.delivery.cancelled) return;
      if (Date.now() >= card.deadline) return this.expireTrashCard(card);
      card.undoing = true;
      try {
        await this.sendDeletion({...card.delivery, undo: true});
        if (!appDestroyed) this.restoreTrashCard(card);
      } catch (error) {
        if (appDestroyed) return;
        card.undoing = false;
        if (error.httpStatus === 409) this.expireTrashCard(card);
        this.notify("error", "撤销未完成", error.message || "请核对删除状态。");
      }
    },

    createTrashCard(folder, pair, linked, expectedPost, frame) {
      const delivery = {...this.newDeletion(folder, pair, linked, expectedPost), undoable: true};
      const cards = pair === null ? this.stagedTrash : this.stagedPairTrash;
      const key = pair === null ? folder : this.pairDeleteKey(folder, pair);
      const duration = pair === null ? cardUndoMs : pairUndoMs;
      cards.set(key, {delivery, duration, deadline: delivery.created + duration,
        frame, expired: false, done: false, undoing: false});
      const card = cards.get(key);
      card.timer = window.setTimeout(() => this.expireTrashCard(card), duration);
      this.clearLocalGalleryCaches();
      return card;
    },

    stageCardTrash(folder, linked, expectedPost, frame = null) {
      const card = this.createTrashCard(folder, null, linked, expectedPost, frame);
      this.runFolderMutation(folder, () => this.sendDeletion(card.delivery), linked)
        .then(result => {
          if (appDestroyed || card.delivery.cancelled) return;
          if (result?.state === "cancelled") return this.restoreTrashCard(card);
          if (result?.state !== "success" && result?.ok !== true) throw new Error("未收到删除完成回执");
          this.expireTrashCard(card);
          card.done = true;
          this.deletedFolders[folder] = true;
          this.invalidateDetailCache(folder);
          this.clearLocalGalleryCaches();
          this.schedulePostMutationRefresh(result, null, {trash: true, tasks: true});
        }).catch(error => {
          if (appDestroyed || card.delivery.cancelled) return;
          this.restoreTrashCard(card);
          this.notify("error", "整帖删除未完成", error.message || "请刷新后核对。");
        });
    },

    async trashFolderCard(folderName, card = null, host = null) {
      if (!folderName || this.stagedTrash.has(folderName)
          || this.isGalleryItemDeleted({ folder_name: folderName })) return;
      if (card && (card.folder_name !== folderName || card.archive_state === "archiving")) return;
      const useTrash = card ? this.cardUsesImmichTrash(card) : this.linkedForFolder(folderName);
      const source = this.trashCardSource(folderName);
      if (!source && this.pendingTrashFolder !== folderName) return;
      if (source?.__deleted_placeholder) return;
      if (source) {
        if (source.archive_state === "archiving") return;
        const expectedPost = [source.top_dynamic_id, source.source_dynamic_id].map(id => String(id ?? ""));
        const frame = host?.dataset.motionFolder === folderName ? this.trashCoverFrame(host, source) : null;
        this.stageCardTrash(folderName, useTrash, expectedPost.some(Boolean) ? expectedPost : undefined, frame);
        this.pendingTrashFolder = null;
        if (this.videoNote.folder?.folder_name === folderName) this.closeVideoNote();
        if (this.viewer.folder?.folder_name === folderName) this.closeViewer();
        if (this.detail.folder?.folder_name === folderName) this.closeDetail();
        return;
      }
      const previousGalleryItems = [...(this.gallery.items || [])];
      const galleryRequestId = this.galleryRequestId;
      const previousRecentUpdates = this.cloneRecentUpdates();
      const recentRequestId = this.recentUpdatesRequestId;
      const previousCache = this.detailCache[folderName] ? this.cloneDetailPayload(this.detailCache[folderName]) : null;
      this.beginGalleryDeletion(folderName);
      this.pendingTrashFolder = null;
      if (this.videoNote.folder?.folder_name === folderName) this.closeVideoNote();
      if (this.viewer.folder?.folder_name === folderName) this.closeViewer();
      if (this.detail.folder?.folder_name === folderName) this.closeDetail();
      this.removeFolderFromGallery(folderName, { placeholder: true });
      this.invalidateDetailCache(folderName);
      try {
        const result = await this.runFolderMutation(folderName,
          linked => this.submitDeletion(folderName, null, linked), useTrash);
        this.clearLocalGalleryCaches();
        this.schedulePostMutationRefresh(result, ["all", "favorites", "livephoto", "trash", "tasks"], { trash: true, tasks: true });
      } catch (error) {
        delete this.deletedFolders[folderName];
        this.clearLocalGalleryCaches();
        this.restoreDeletedGalleryItems(previousGalleryItems, item => item.folder_name === folderName, galleryRequestId);
        if (recentRequestId === this.recentUpdatesRequestId) {
          const groups = [...(this.recentUpdates.groups || [])];
          for (const previous of previousRecentUpdates.groups || []) {
            const restored = this.filterDeletedGalleryItems(previous.items).filter(item => item.folder_name === folderName);
            if (!restored.length) continue;
            const group = groups.find(item => this.recentUpdateGroupKey(item) === this.recentUpdateGroupKey(previous));
            if (group) group.items = this.mergeGalleryItems(group.items || [], restored);
            else groups.push({ ...previous, items: restored });
          }
          this.recentUpdates = { ...this.recentUpdates, groups,
            total_groups: groups.length, total_items: groups.reduce((count, group) => count + group.items.length, 0) };
        }
        if (previousCache) this.cacheDetailPayload(folderName, previousCache);
        this.notify("error", this.immichCache.linked ? "移入回收站失败" : "移入垃圾桶失败", error.message || "后端删除没有成功，内容已恢复。");
      }
    },

    removeFolderFromGallery(folderName, options = {}) {
      this.removeFolderFromRecentUpdates(folderName);
      const currentItems = this.gallery.items || [];
      const firstIndex = currentItems.findIndex((item) => item.folder_name === folderName && !item.__deleted_placeholder);
      const sourceItem = firstIndex >= 0 ? currentItems[firstIndex] : null;
      const sourceRect = sourceItem ? this.galleryCardRectFor(sourceItem) : null;
      const nextItems = currentItems.filter((item) => item.folder_name !== folderName || item.__deleted_placeholder);
      const removedCount = currentItems.length - nextItems.length;
      if (removedCount <= 0) {
        return;
      }
      if (options.placeholder && firstIndex >= 0) {
        nextItems.splice(firstIndex, 0, this.galleryDeletedPlaceholder(folderName, sourceItem, sourceRect));
      }
      this.gallery = {
        ...this.gallery,
        items: nextItems,
        total: Math.max(0, (this.gallery.total || 0) - removedCount),
      };
      if (options.placeholder) {
        this.schedulePlaceholderCollapse();
      }
    },

    removePairFromGallery(folderName, pairIndex, options = {}) {
      const currentItems = this.gallery.items || [];
      const firstIndex = currentItems.findIndex(
        (item) => item.folder_name === folderName && Number(item.pair_index) === Number(pairIndex) && !item.__deleted_placeholder,
      );
      const sourceItem = firstIndex >= 0 ? currentItems[firstIndex] : null;
      const sourceRect = sourceItem ? this.galleryCardRectFor(sourceItem) : null;
      const nextItems = currentItems.filter(
        (item) => !(item.folder_name === folderName && Number(item.pair_index) === Number(pairIndex)),
      );
      const removedCount = currentItems.length - nextItems.length;
      if (removedCount <= 0) {
        return;
      }
      const placeholderKey = this.pairPlaceholderKey(folderName, pairIndex);
      if (options.placeholder && firstIndex >= 0) {
        nextItems.splice(firstIndex, 0, this.galleryDeletedPlaceholder(folderName, sourceItem, sourceRect, placeholderKey));
      }
      this.gallery = {
        ...this.gallery,
        items: nextItems,
        total: Math.max(0, (this.gallery.total || 0) - removedCount),
      };
      if (options.placeholder) {
        this.schedulePlaceholderCollapse();
      }
    },

    replaceSubscriptionLocally(uid, mapper) {
      const normalized = String(uid);
      this.subscriptions = (this.subscriptions || []).map((item) =>
        String(item.uid) === normalized ? mapper({ ...item }) : item,
      );
    },

    askRestoreTrash(itemId) {
      this.pendingRestoreTrashId = itemId;
    },

    cancelRestoreTrash() {
      this.pendingRestoreTrashId = null;
    },

    async restoreTrash(itemId, repullNow) {
      const index = (this.trashItems || []).findIndex(item => Number(item.id) === Number(itemId));
      const previousItem = this.trashItems[index];
      const requestToken = panelRequestTokens.trash || 0;
      const restoredFolder = previousItem?.folder_name;
      this.pendingRestoreTrashId = null;
      this.trashItems = (this.trashItems || []).filter((item) => Number(item.id) !== Number(itemId));
      this.notify("info", "正在恢复内容", repullNow ? "页面已先更新，后台会继续尝试立即拉取。" : "页面已先更新，后台正在恢复。");
      try {
        const result = await this.api(`/api/trash/${itemId}/restore`, {
          method: "POST",
          body: JSON.stringify({ repull_now: !!repullNow }),
        });
        if (restoredFolder) {
          delete this.deletedFolders[restoredFolder];
          for (const key of Object.keys(this.deletedPairs)) {
            if (key.startsWith(`${restoredFolder}::`)) delete this.deletedPairs[key];
          }
        }
        this.clearLocalGalleryCaches();
        if (this.taskWasSubmitted(result)) {
          this.applyQueuedTaskFeedback(result);
          this.notify("info", "恢复任务已提交", result.message || "可在任务页面查看进度。");
        } else {
          await Promise.allSettled([this.refreshTrash(), this.refreshMeta(), this.refreshGalleryAfterTask()]);
          this.notify("success", "恢复完成", result.message);
        }
      } catch (error) {
        if (previousItem && requestToken === (panelRequestTokens.trash || 0)
            && !this.trashItems.some(item => Number(item.id) === Number(itemId))) {
          const items = [...this.trashItems];
          items.splice(Math.max(0, Math.min(index, items.length)), 0, previousItem);
          this.trashItems = items;
        }
        this.notify("error", "恢复失败", error.message || "该项已恢复到垃圾桶列表。");
      }
    },

    async startQrLogin() {
      const revision = ++qrStatusRevision;
      const payload = await this.api("/api/auth/qr/start", { method: "POST" });
      if (revision !== qrStatusRevision || appDestroyed) return;
      this.qr = payload;
      this.scheduleQrStatusRefresh();
      this.notify("info", "二维码已生成", "请使用哔哩哔哩客户端扫码。");
    },

    scheduleQrStatusRefresh() {
      window.clearTimeout(this.qrStatusTimer);
      this.qrStatusTimer = null;
      if (appDestroyed || document.hidden || this.currentView !== "settings"
          || !this.qr.image_data_url || ["done", "expired"].includes(this.qr.status)) return;
      this.qrStatusTimer = window.setTimeout(async () => {
        this.qrStatusTimer = null;
        try { await this.pollQrStatus(); } catch (_) { /* Retry while the login remains active. */ }
        finally { this.scheduleQrStatusRefresh(); }
      }, 3000);
    },

    pollQrStatus() {
      if (qrStatusPromise) return qrStatusPromise;
      const pending = this.pollQrStatusNow(qrStatusRevision);
      const result = Promise.resolve(pending).finally(() => {
        if (qrStatusPromise === result) qrStatusPromise = null;
      });
      qrStatusPromise = result;
      return result;
    },

    async pollQrStatusNow(revision) {
      const payload = await this.api("/api/auth/qr/status");
      if (revision !== qrStatusRevision || appDestroyed) return;
      this.qr = { ...this.qr, ...payload };
      if (payload.status === "scanned") {
        return;
      }
      if (payload.status === "done") {
        await this.loadSettings();
        if (revision !== qrStatusRevision || appDestroyed) return;
        this.qr = { status: "done", message: payload.message };
        this.notify("success", "登录成功", payload.user?.message || "账号权限已经导入到当前页面。");
        return;
      }
      if (payload.status === "expired") {
        this.notify("error", "二维码已过期", payload.message || "请重新生成二维码。");
      }
    },

    async checkAuth() {
      this.settings.auth = await this.api("/api/auth/check");
    },

    async logout() {
      qrStatusRevision += 1;
      window.clearTimeout(this.qrStatusTimer);
      this.qrStatusTimer = null;
      await this.api("/api/auth/logout", { method: "POST" });
      this.qr = {};
      await this.loadSettings();
      this.notify("success", "已退出登录", "本地保存的 Cookie 已清除。");
    },

    async refreshSites() {
      await Promise.all([
        this.loadSiteSources(),
        this.loadSiteRules(),
        this.loadSiteLogs(),
      ]);
      this.lazyLoaded.sites = true;
    },

    async loadSiteSources() {
      return this.loadPanel("sites", "/api/site-sources", (payload) => {
        const nextSources = (payload.items || []).filter((source) => source.source_type !== "xhs_likes");
        const previousDrafts = { ...(this.siteSourceDrafts || {}) };
        const previousExpanded = { ...(this.siteSourceExpanded || {}) };
        this.siteSourceDrafts = Object.fromEntries(
          nextSources.map((source) => [
            String(source.id),
            previousDrafts[String(source.id)] || this.siteSourceDraftFromSource(source),
          ]),
        );
        this.siteSourceExpanded = Object.fromEntries(
          nextSources.map((source) => [String(source.id), !!previousExpanded[String(source.id)]]),
        );
        this.siteSources = nextSources;
        this.sidebarCounts = { ...this.sidebarCounts, sites: nextSources.length };
      });
    },

    async syncAllXhs() {
      if (this.xhsBusy) return;
      this.xhsBusy = true;
      try {
        const result = await this.api('/api/xhs/sync', { method: 'POST', body: '{}' });
        await Promise.all([this.refreshTasks(), this.refreshStatus(), this.loadXhsSources()]);
        this.notify('success', '小红书同步已提交', result.message);
      } catch (error) { this.notify('error', '无法开始同步', error.message); }
      finally { this.xhsBusy = false; }
    },

    async loadXhsSources() {
      const loginRevision = this.xhsLoginRevision;
      const payload = await this.api("/api/xhs/status");
      if (loginRevision !== this.xhsLoginRevision) return;
      this.xhsWorker = payload.worker || { state: 'NOT_CONFIGURED', owner_key: null };
      if (this.xhsWorker.state === 'LOGIN_IN_PROGRESS' && !this.xhsLoginSession && !this.xhsLoginStarting) {
        this.xhsLoginSession = { state: 'LOGIN_IN_PROGRESS' };
        this.startXhsQrPolling();
      } else if (this.xhsWorker.state !== 'LOGIN_IN_PROGRESS' && !this.xhsLoginStarting) {
        this.xhsLoginSession = null;
        this.clearXhsLoginUi();
      }
      this.xhsAutomaticAvailable = !!payload.automatic_sync_available;
      if (!this.xhsNewSource.owner_key && this.xhsWorker.owner_key) this.xhsNewSource.owner_key = this.xhsWorker.owner_key;
      this.xhsSources = payload.items || [];
      this.xhsChecks = Object.fromEntries(this.xhsSources.map(source => [String(source.id), this.xhsChecks[String(source.id)] ||
        { owner_confirmed: false, paging_confirmed: false, rules_reviewed: false, ordering_stable: false }]));
      this.xhsDrafts = Object.fromEntries(this.xhsSources.map((source) => {
        const draft = this.xhsDrafts[String(source.id)];
        return [String(source.id), draft?.config_version === source.config_version ? draft : this.xhsDraft(source)];
      }));
    },

    xhsDraft(source) {
      return { anchor_count: source.anchor_count, initial_fetch_limit: source.initial_fetch_limit,
        enabled: !!source.enabled, config_version: source.config_version,
        refresh_enabled: !!source.refresh_enabled, refresh_interval_minutes: source.refresh_interval_minutes,
        ordering_stable: !!source.ordering_stable, full_scan_interval_days: source.full_scan_interval_days ?? 7 };
    },

    xhsLimitValue(value) {
      if (value === null || value === "") return null;
      const number = Number(value);
      if (!Number.isInteger(number) || number < 1 || number > 10000) throw new Error("首次拉取条数须为 1–10000，留空为不限");
      return number;
    },

    xhsAuthText(state) {
      return { NOT_CONFIGURED: '当前运行环境缺少内置浏览器', LOGIN_REQUIRED: '等待扫码登录', MANUAL_ONLY: '清单导入模式',
        LOGIN_IN_PROGRESS: '等待扫码确认', READY: '已登录', RUNNING: '正在读取', NEEDS_REAUTH: '登录已失效',
        NEEDS_REBIND: '账号不一致', NEEDS_MANUAL_VERIFICATION: '需要人工验证', RATE_LIMITED: '请求受限，已暂停',
        STRUCTURE_CHANGED: '页面结构变化，已暂停', CURSOR_ERROR: '分页异常，已暂停',
        UNAUTHORIZED: '浏览器服务凭证不匹配', BROWSER_UNAVAILABLE: '浏览器暂不可用',
        BROWSER_SANDBOX_BLOCKED: '容器配置阻止了浏览器沙箱',
        BROWSER_DISPLAY_UNAVAILABLE: '浏览器显示服务未就绪', BROWSER_NOT_INSTALLED: '镜像缺少浏览器',
        BROWSER_MISSING_DEPENDENCIES: '浏览器运行库缺失', BROWSER_UNSUPPORTED_CPU: '处理器与浏览器不兼容',
        BROWSER_OUT_OF_MEMORY: '浏览器启动内存不足',
        CANCELLED: '已取消', WORKER_ERROR: '浏览器服务暂不可用' }[state] || state;
    },

    clearXhsLoginUi() {
      this.stopXhsQrPolling();
      this.xhsQr = null;
      this.xhsBrowserVisible = false;
    },

    xhsQrText(phase) {
      return { preparing: '正在准备登录二维码…', await_scan: '请使用小红书 App 扫码并在手机上确认登录。',
        scanned: '已扫码，请在手机上确认登录。', refreshing: '二维码已刷新，请重新扫码。',
        finalizing: '已检测到登录，正在确认账号信息…', logged_in: '登录成功，正在完成…',
        captcha: '请在下方验证画面中完成安全验证，然后继续扫码登录。',
        blocked: '小红书显示安全限制，请查看验证画面中的提示。',
        missing: '未能取得二维码，可打开验证画面检查当前页面。',
        error: '二维码获取失败，请重新启动登录。' }[phase] || '正在准备登录二维码…';
    },

    startXhsQrPolling() {
      this.stopXhsQrPolling();
      this.xhsQrErrors = 0;
      this.xhsQrAutoFinishTried = false;
      this.xhsQrFinishRetryAt = 0;
      this.scheduleXhsQrPoll(0);
    },

    scheduleXhsQrPoll(delay = 2500) {
      window.clearTimeout(this.xhsQrTimer);
      this.xhsQrTimer = null;
      if (appDestroyed || document.hidden || !this.xhsLoginSession || this.xhsQrErrors >= 8) return;
      const generation = xhsPollGeneration;
      this.xhsQrTimer = window.setTimeout(async () => {
        this.xhsQrTimer = null;
        await this.pollXhsLoginQr();
        if (generation === xhsPollGeneration) this.scheduleXhsQrPoll();
      }, delay);
    },

    stopXhsQrPolling() {
      xhsPollGeneration += 1;
      if (this.xhsQrTimer !== null && this.xhsQrTimer !== undefined) window.clearTimeout(this.xhsQrTimer);
      this.xhsQrTimer = null;
    },

    async pollXhsLoginQr() {
      if (this.xhsQrBusy || this.xhsQrFinishing || !this.xhsLoginSession) return;
      this.xhsQrBusy = true;
      const revision = this.xhsLoginRevision;
      try {
        const result = await this.api('/api/xhs/login/qr', { method: 'POST', body: '{}', timeoutMs: 20000 });
        if (revision !== this.xhsLoginRevision) return;
        this.xhsQrErrors = 0;
        if (['captcha', 'missing', 'blocked'].includes(result.phase) && result.phase !== this.xhsQr?.phase) {
          this.xhsBrowserVisible = true;
        }
        this.xhsQr = { image_data_url: result.image_data_url || null,
          phase: result.phase || 'preparing', message: result.message || '' };
        if (result.phase === 'logged_in' && !this.xhsQrAutoFinishTried && !this.xhsBusy && Date.now() >= (this.xhsQrFinishRetryAt || 0)) {
          this.xhsQrAutoFinishTried = true;
          this.xhsQrFinishing = true;
          try { await this.xhsLogin('finish'); } finally { this.xhsQrFinishing = false; }
        }
      } catch (error) {
        if (revision !== this.xhsLoginRevision) return;
        this.xhsQrErrors += 1;
        if (this.xhsQrErrors >= 8) {
          this.stopXhsQrPolling();
          this.xhsQr = { image_data_url: null, phase: 'error',
            message: error.message || '二维码获取失败，请重新启动登录。' };
        }
      } finally {
        this.xhsQrBusy = false;
      }
    },

    async xhsLogin(action) {
      if (this.xhsBusy) return;
      if (action === 'revoke' && !this.xhsRevokeConfirm) {
        this.xhsRevokeConfirm = true;
        return;
      }
      this.xhsRevokeConfirm = false;
      this.xhsLoginRevision += 1;
      if (action === 'start') {
        // 二维码直接在页面展示，登录检测失败时保留会话供重试。
        this.xhsLoginStarting = true;
        this.stopXhsQrPolling();
        this.xhsQr = null;
        this.xhsBrowserVisible = false;
      }
      this.xhsBusy = true;
      try {
        const result = await this.api(`/api/xhs/login/${action}`, { method: 'POST',
          body: JSON.stringify(action === 'revoke' ? { confirm_revoke: true } : {}) });
        if (action === 'start') {
          window.clearTimeout(this.xhsLoginTimer);
          this.xhsLoginSession = result;
          this.startXhsQrPolling();
          this.xhsLoginTimer = window.setTimeout(() => {
            this.xhsLoginSession = null; this.clearXhsLoginUi();
          }, (result.expires_in || 600) * 1000);
        } else if (action !== 'check' || result.state !== 'LOGIN_IN_PROGRESS') {
          window.clearTimeout(this.xhsLoginTimer);
          this.xhsLoginSession = null;
          this.clearXhsLoginUi();
        }
        await Promise.all([this.loadXhsSources(), this.loadSubscriptions()]);
        this.notify('success', '小红书账号状态已更新', this.xhsAuthText(result.state));
      } catch (error) {
        if (action === 'finish' && this.xhsLoginSession) {
          this.xhsQrAutoFinishTried = false;
          this.xhsQrFinishRetryAt = Date.now() + 10000;
        }
        if (action === 'start') {
          window.clearTimeout(this.xhsLoginTimer);
          this.xhsLoginSession = null;
          this.clearXhsLoginUi();
        }
        this.notify('error', '账号操作未完成', error.message);
        await this.loadXhsSources().catch(() => {});
      }
      finally { this.xhsBusy = false; this.xhsLoginStarting = false; }
    },

    async xhsRelogin() {
      // Also expose the status and fallback controls in the subscription card.
      this.xhsCreateExpanded = true;
      await this.xhsLogin('start');
    },

    async verifyXhsSource(source) {
      this.xhsBusy = true;
      try {
        await this.api(`/api/xhs/sources/${source.id}/verify`, { method: 'POST', body: JSON.stringify(this.xhsChecks[String(source.id)]) });
        await this.loadXhsSources();
        this.notify('success', '本人点赞源已验证', '可立即同步，自动刷新使用此来源独立设置的周期。');
      } catch (error) { this.notify('error', '验证未完成', error.message); }
      finally { this.xhsBusy = false; }
    },

    async syncXhsSource(source, options = {}) {
      if (this.xhsBusy) return;
      this.xhsBusy = true;
      try {
        const result = await this.api(`/api/xhs/sources/${source.id}/sync`, { method: 'POST', body: JSON.stringify(options) });
        await Promise.all([this.refreshTasks(), this.refreshStatus()]);
        this.notify('success', '小红书同步已提交', result.message);
      } catch (error) { this.notify('error', '无法开始同步', error.message); }
      finally { this.xhsBusy = false; }
    },

    async releaseXhsNote(source, note) {
      await this.api(`/api/xhs/sources/${source.id}/notes/${encodeURIComponent(note.note_id)}/release`, { method: 'POST', body: '{}' });
      await this.loadXhsNotes(source);
      this.notify('success', '笔记已放行', '点击重试媒体完成下载。');
    },

    async checkXhsFiles(source) {
      if (this.xhsBusy) return;
      this.xhsBusy = true;
      try {
        const result = await this.api(`/api/xhs/sources/${source.id}/check-files`, { method: 'POST', body: '{}' });
        await Promise.all([this.refreshTasks(), this.refreshStatus()]);
        this.notify('success', '本地归档检查已提交', result.message);
      } catch (error) { this.notify('error', '无法检查归档', error.message); }
      finally { this.xhsBusy = false; }
    },

    xhsSourceDirty(source) {
      const draft = this.xhsDrafts[String(source.id)];
      if (!draft) return false;
      return Number(draft.anchor_count) !== source.anchor_count || draft.enabled !== !!source.enabled
        || draft.ordering_stable !== !!source.ordering_stable || Number(draft.full_scan_interval_days) !== (source.full_scan_interval_days ?? 7)
        || Number(draft.refresh_interval_minutes) !== source.refresh_interval_minutes || draft.refresh_enabled !== !!source.refresh_enabled
        || (draft.initial_fetch_limit === "" || draft.initial_fetch_limit === null ? null : Number(draft.initial_fetch_limit)) !== source.initial_fetch_limit;
    },

    async createXhsSource() {
      if (this.xhsBusy) return;
      this.xhsBusy = true;
      try {
        const payload = { ...this.xhsNewSource, anchor_count: Number(this.xhsNewSource.anchor_count),
          refresh_interval_minutes: Number(this.xhsNewSource.refresh_interval_minutes),
          initial_fetch_limit: this.xhsLimitValue(this.xhsNewSource.initial_fetch_limit) };
        await this.api("/api/xhs/sources", { method: "POST", body: JSON.stringify(payload) });
        this.xhsNewSource.owner_key = "";
        this.xhsCreateExpanded = false;
        this.xhsRevokeConfirm = false;
        await Promise.all([this.loadXhsSources(), this.loadSubscriptions()]);
        this.notify("success", "小红书来源已创建", "可导入与该账号标识匹配的净化 JSON 清单。");
      } catch (error) {
        this.notify("error", "创建失败", error.message);
      } finally { this.xhsBusy = false; }
    },

    async saveXhsSource(source) {
      if (this.xhsBusy) return;
      this.xhsBusy = true;
      try {
        const draft = this.xhsDrafts[String(source.id)];
        const saved = await this.api(`/api/xhs/sources/${source.id}/anchor`, { method: "PATCH",
          body: JSON.stringify({ ...draft, anchor_count: Number(draft.anchor_count),
            refresh_interval_minutes: Number(draft.refresh_interval_minutes),
            full_scan_interval_days: Number(draft.full_scan_interval_days),
            initial_fetch_limit: this.xhsLimitValue(draft.initial_fetch_limit) }) });
        this.xhsDrafts[String(source.id)] = this.xhsDraft(saved);
        await this.loadXhsSources();
        this.notify("success", "小红书设置已保存");
      } catch (error) {
        this.notify("error", "保存失败", error.message);
      } finally { this.xhsBusy = false; }
    },

    async importXhsManifest(source, event) {
      const input = event.target;
      const file = input.files?.[0];
      if (!file || this.xhsBusy) { input.value = ""; return; }
      this.xhsBusy = true;
      try {
        if (file.size > 4 * 1024 * 1024) throw new Error("清单不能超过 4 MiB");
        const result = await this.api(`/api/xhs/manifest/import?source_id=${source.id}`, {
          method: "POST", body: await file.text(),
        });
        this.xhsNotes = {};
        await Promise.all([this.loadXhsSources(), this.loadSubscriptions(), this.refreshTasks(), this.refreshStatus()]);
        this.notify("success", result.replayed ? "清单已导入过" : "小红书清单已导入",
          `读取 ${result.seen_count} 条，新增 ${result.new_count} 条。${this.xhsStopText(result.stop_reason)}。媒体待解析。`);
      } catch (error) {
        this.notify("error", "导入失败", error.message);
      } finally { input.value = ""; this.xhsBusy = false; }
    },

    async loadXhsNotes(source) {
      const payload = await this.api(`/api/xhs/sources/${source.id}/notes`);
      this.xhsNotes = { ...this.xhsNotes, [source.id]: payload.items || [] };
    },

    openXhsNote(source, note, trigger = null) {
      if (note.folder_name) {
        const isVideo = note.note_type === 'video';
        this.openFolder(note.folder_name, {
          folder_name: note.folder_name,
          title: note.title || note.note_id,
          original_url: note.url || `https://www.xiaohongshu.com/explore/${note.note_id}`,
          video_count: isVideo ? 1 : 0,
          image_count: isVideo ? 0 : 1,
          livephoto_count: 0,
          has_livephoto: false,
          has_images: !isVideo,
        }, trigger);
      } else {
        const url = note.url || `https://www.xiaohongshu.com/explore/${note.note_id}`;
        return this.openSourcePreviewLayer({
          url,
          title: note.title || note.note_id,
          subtitle: url,
          reviewId: null,
        }, trigger);
      }
    },

    cancelXhsReset(sourceId) {
      if (this.xhsBusy) return;
      this.xhsResetSteps = { ...this.xhsResetSteps, [sourceId]: 0 };
    },

    xhsResetLabel(sourceId) {
      const step = this.xhsResetSteps[sourceId] || 0;
      if (step === 3 && this.xhsBusy) return "正在重置…";
      return ["完全重置抓取", "清空历史 1/3", "不可撤销 2/3", "确认重置 3/3"][step];
    },

    async confirmXhsReset(source) {
      if (this.xhsBusy) return;
      const step = Number(this.xhsResetSteps[source.id] || 0);
      if (step < 3) {
        this.xhsResetSteps = { ...this.xhsResetSteps, [source.id]: step + 1 };
        return;
      }
      this.xhsBusy = true;
      try {
        const result = await this.api(`/api/xhs/sources/${source.id}/reset`, { method: 'POST',
          body: JSON.stringify({ confirmations: 3, config_version: source.config_version }) });
        this.closeGalleryLayers();
        this.detailCache = {};
        this.detailCacheOrder = [];
        this.clearLocalGalleryCaches();
        this.xhsNotes = {};
        await Promise.all([this.loadXhsSources(), this.loadSubscriptions(), this.refreshTasks(), this.refreshStatus(), this.refreshGallery(true)]);
        this.notify('success', '小红书抓取已重置', result.message);
      } catch (error) {
        this.notify('error', '重置未完成', error.message);
      } finally {
        this.xhsResetSteps = { ...this.xhsResetSteps, [source.id]: 0 };
        this.xhsBusy = false;
      }
    },

    xhsStopText(reason) {
      return { manual_import: "手工导入，未核对完整点赞列表", first_sync_limit: "已达首次拉取条数，部分完成",
        anchor_hit: "命中上次任一锚点，增量完成", end_of_feed: "完整读取到列表末尾",
        anchor_miss_limit: "未命中锚点，已达增量止损上限，锚点已按本轮前部刷新",
        anchor_title_hit: "未命中锚点ID，读到同作者同标题笔记（疑似删旧重发），提前结束并刷新锚点",
        page_limit: "已达页数上限", time_limit: "已达时长上限", cursor_error: "分页不完整",
        cancelled: "已取消", network_error: "网络中断", structure_changed: "页面结构变化",
        needs_reauth: "需要重新登录", rate_limited: "请求受限" }[reason] || reason || "尚未读取";
    },

    async loadSiteRules() {
      this.siteRules = await this.api("/api/site-rules");
      this.siteRules.mode = this.normalizeSiteRuleMode(this.siteRules.mode);
      const legacy = this.siteRules.keywords || [];
      const allowFallback = this.siteRules.mode === "whitelist" ? legacy : [];
      const blockFallback = this.siteRules.mode === "blacklist" ? legacy : [];
      const allowKeywords = this.uniqueLines([
        ...(this.siteRules.allow_keywords || []),
        ...(this.siteRules.title_allow || []),
        ...(this.siteRules.tag_allow || []),
        ...allowFallback,
      ]);
      const blockKeywords = this.uniqueLines([
        ...(this.siteRules.block_keywords || []),
        ...(this.siteRules.title_block || []),
        ...(this.siteRules.tag_block || []),
        ...blockFallback,
      ]);
      this.siteRuleText.allow_keywords = this.joinLines(allowKeywords);
      this.siteRuleText.block_keywords = this.joinLines(blockKeywords);
      this.siteRuleText.title_allow = "";
      this.siteRuleText.title_block = "";
      this.siteRuleText.tag_allow = "";
      this.siteRuleText.tag_block = "";
    },

    normalizeSiteRuleMode(mode) {
      return ["whitelist", "blacklist", "both"].includes(mode) ? mode : "blacklist";
    },

    siteRuleModeLabel() {
      if (this.siteRules.mode === "whitelist") return "仅白名单";
      if (this.siteRules.mode === "both") return "黑白同时";
      return "仅黑名单";
    },

    siteRuleKeywordCount(kind) {
      const key = kind === "allow" ? "allow_keywords" : "block_keywords";
      return this.splitLines(this.siteRuleText[key]).length;
    },

    async loadSiteLogs() {
      return this.loadPanel("siteLogs", "/api/site-filter/logs", (payload) => {
        this.siteLogs = payload.items || [];
      });
    },

    resetSiteSourceForm() {
      this.siteSourceForm = {
        name: "",
        slug: "",
        source_type: "html",
        entry_url: "",
        page_url_template: "",
        max_pages: 1,
        list_item_selector: "",
        detail_link_selector: "a",
        title_selector: "h1",
        date_selector: "time",
        tag_selector: ".tag",
        body_selector: "article, .entry-content, .post-content, .library-content, .gallery-content, .content, main",
        media_selector: "article img, article video, article source, .entry-content img, .post-content img, .library-content img, .gallery-content img, .content img, .content video, .content source, main img",
        skip_head_images: 0,
        skip_tail_images: 0,
        use_proxy: true,
        enabled: true,
        start_date: "",
        icon_url: "",
      };
      this.sitePreviewItems = [];
      this.siteSuggestion = null;
      this.siteSourceFormExpanded = false;
    },

    siteSourceDraftFromSource(source) {
      return {
        id: source.id,
        name: source.name || "",
        slug: source.slug || "",
        source_type: source.source_type || "html",
        entry_url: source.entry_url || "",
        page_url_template: source.page_url_template || "",
        max_pages: Number(source.max_pages || 1),
        list_item_selector: source.list_item_selector || "",
        detail_link_selector: source.detail_link_selector || "a",
        title_selector: source.title_selector || "h1",
        date_selector: source.date_selector || "time",
        tag_selector: source.tag_selector || ".tag",
        body_selector: source.body_selector || "article, .entry-content, .post-content, .library-content, .gallery-content, .content, main",
        media_selector: source.media_selector || "article img, article video, article source, .entry-content img, .post-content img, .library-content img, .gallery-content img, .content img, .content video, .content source, main img",
        skip_head_images: Number(source.skip_head_images || 0),
        skip_tail_images: Number(source.skip_tail_images || 0),
        use_proxy: source.use_proxy !== false && Number(source.use_proxy ?? 1) !== 0,
        enabled: Boolean(source.enabled),
        start_date: source.start_date || "",
        icon_url: source.icon_url || "",
      };
    },

    isSiteSourceExpanded(sourceId) {
      return !!this.siteSourceExpanded[String(sourceId)];
    },

    cancelSiteSourceConfirmation(sourceId) {
      const id = Number(sourceId);
      if (this.siteValidateConfirmId === id) this.cancelSiteValidate();
      if (this.siteClearDeleteConfirmId === id) this.cancelSiteClearDelete();
      if (this.siteDeleteConfirmId === id) this.siteDeleteConfirmId = null;
    },

    toggleSiteSourceExpanded(sourceId) {
      const key = String(sourceId);
      this.cancelSiteSourceConfirmation(sourceId);
      this.siteSourceExpanded = {
        ...this.siteSourceExpanded,
        [key]: !this.siteSourceExpanded[key],
      };
    },

    resetSiteSourceDraft(source) {
      this.siteSourceDrafts = {
        ...this.siteSourceDrafts,
        [String(source.id)]: this.siteSourceDraftFromSource(source),
      };
      this.sitePreviewItemsById = {
        ...this.sitePreviewItemsById,
        [String(source.id)]: [],
      };
    },

    siteSourceDraft(sourceId) {
      const key = String(sourceId);
      if (!this.siteSourceDrafts[key]) {
        const source = (this.siteSources || []).find((item) => String(item.id) === key);
        this.siteSourceDrafts = {
          ...this.siteSourceDrafts,
          [key]: source ? this.siteSourceDraftFromSource(source) : {},
        };
      }
      return this.siteSourceDrafts[key];
    },

    siteSourceDraftValue(sourceId, field) {
      const draft = this.siteSourceDraft(sourceId);
      if (field === "enabled" || field === "use_proxy") {
        return field === "enabled" ? !!draft.enabled : draft.use_proxy !== false;
      }
      return draft[field] ?? "";
    },

    updateSiteSourceDraft(sourceId, field, value) {
      const key = String(sourceId);
      const numericFields = new Set(["max_pages", "skip_head_images", "skip_tail_images"]);
      const draft = this.siteSourceDraft(sourceId);
      let nextValue = value;
      if (numericFields.has(field)) {
        const fallback = field === "max_pages" ? 1 : 0;
        nextValue = Math.max(fallback, Number(value) || fallback);
      }
      if (field === "enabled" || field === "use_proxy") {
        nextValue = !!value;
      }
      this.siteSourceDrafts = {
        ...this.siteSourceDrafts,
        [key]: {
          ...draft,
          [field]: nextValue,
        },
      };
    },

    siteSourceStatusText(source) {
      return source.enabled ? "启用" : "停用";
    },

    siteSourceCountText(source) {
      return `贴文 ${source.post_count || 0} · 媒体 ${source.asset_count || 0}`;
    },

    siteSourceProxyText(source) {
      return source.use_proxy === false || Number(source.use_proxy ?? 1) === 0 ? "不使用站点代理" : "应用站点代理";
    },

    siteSourceSavingLabel(sourceId) {
      return this.siteSourceSavingById[String(sourceId)] ? "保存中" : "保存设置";
    },

    siteSourceTestingLabel(sourceId) {
      return this.siteTestLoadingById[String(sourceId)] ? "解析中" : "测试解析";
    },

    async saveSiteSource(sourceId = null) {
      const key = sourceId == null ? null : String(sourceId);
      if (key && this.siteSourceSavingById[key]) return;
      if (!key && this.siteSourceSaving) return;
      const draft = key ? this.siteSourceDraft(sourceId) : this.siteSourceForm;
      if (!draft?.entry_url) {
        this.notify("error", "保存失败", "请输入入口 URL。");
        return;
      }
      const body = JSON.stringify(draft);
      const url = draft.id
        ? `/api/site-sources/${encodeURIComponent(draft.id)}`
        : "/api/site-sources";
      const method = draft.id ? "PUT" : "POST";
      if (key) {
        this.siteSourceSavingById = { ...this.siteSourceSavingById, [key]: true };
      } else {
        this.siteSourceSaving = true;
      }
      this.notify("info", "正在保存站点设置", draft.name || "新站点来源");
      try {
        const result = await this.api(url, { method, body });
        this.notify("success", "站点来源已保存", result.message || "来源配置已更新。");
        if (key && result.item) {
          this.siteSourceDrafts = {
            ...this.siteSourceDrafts,
            [key]: this.siteSourceDraftFromSource(result.item),
          };
        }
        if (!key) {
          this.resetSiteSourceForm();
          this.newSiteSourceExpanded = false;
        }
        await Promise.all([this.loadSiteSources(), this.refreshStatus()]);
      } finally {
        if (key) {
          this.siteSourceSavingById = { ...this.siteSourceSavingById, [key]: false };
        } else {
          this.siteSourceSaving = false;
        }
      }
    },

    askSiteDelete(sourceId) {
      this.cancelSiteSourceConfirmation(sourceId);
      this.siteDeleteConfirmId = Number(sourceId);
    },

    async deleteSiteSource(source) {
      if (this.siteDeleteConfirmId !== Number(source.id)) return;
      this.siteDeleteConfirmId = null;
      const result = await this.api(`/api/site-sources/${encodeURIComponent(source.id)}`, { method: "DELETE" });
      this.notify("success", "站点来源已删除", result.message || "来源已删除。");
      await Promise.all([this.loadSiteSources(), this.refreshStatus()]);
    },

    async refreshSiteSourceIcon(source) {
      const sourceId = Number(source?.id);
      const subscriptionUid = `site:${sourceId || ""}`;
      if (!sourceId || this.siteIconRefreshingById[String(sourceId)]) {
        return;
      }
      const key = String(sourceId);
      this.siteIconRefreshingById = { ...this.siteIconRefreshingById, [key]: true };
      this.iconLoadFailures = { ...this.iconLoadFailures, [subscriptionUid]: false };
      this.notify("info", "正在重新获取站点图标", "");
      try {
        const result = await this.api(`/api/site-sources/${encodeURIComponent(sourceId)}/refresh-icon`, { method: "POST" });
        if (!result.item) {
          throw new Error("图标刷新接口没有返回站点数据");
        }
        const refreshVersion = Date.now();
        this.siteSources = (this.siteSources || []).map((item) =>
          Number(item.id) === sourceId ? { ...item, ...result.item } : item,
        );
        this.subscriptions = (this.subscriptions || []).map((item) =>
          String(item.uid) === subscriptionUid
            ? this.normalizeSubscriptionItem({
                ...item,
                icon_url: result.item.icon_url || "",
                icon_tiny_url: result.item.icon_tiny_url || "",
                updated_at: result.item.updated_at || item.updated_at,
              })
            : item,
        );
        this.iconRefreshVersions = { ...this.iconRefreshVersions, [subscriptionUid]: refreshVersion };
        this.iconLoadFailures = { ...this.iconLoadFailures, [subscriptionUid]: false };
        await Promise.all([this.loadSiteSources(), this.loadSubscriptions()]);
        this.iconRefreshVersions = { ...this.iconRefreshVersions, [subscriptionUid]: refreshVersion };
        this.iconLoadFailures = { ...this.iconLoadFailures, [subscriptionUid]: false };
        this.notify(
          result.item.icon_url ? "success" : "info",
          result.item.icon_url ? "站点图标已更新" : "未找到可用站点图标",
          "",
        );
      } catch (error) {
        this.notify("error", "站点图标刷新失败", error.message || "请稍后重试。");
      } finally {
        this.siteIconRefreshingById = { ...this.siteIconRefreshingById, [key]: false };
      }
    },

    askSiteValidate(sourceId) {
      const normalized = Number(sourceId);
      if (this.siteValidateConfirmId !== normalized) {
        this.cancelSiteSourceConfirmation(sourceId);
        const source = (this.siteSources || []).find((item) => Number(item.id) === normalized);
        this.siteValidateConfirmId = normalized;
        this.siteValidateConfirmStep = 1;
        this.siteValidatePageDraftById = {
          ...this.siteValidatePageDraftById,
          [String(normalized)]: Math.max(1, Number(source?.max_pages || 1)),
        };
        return;
      }
      this.siteValidateConfirmStep = 2;
    },

    cancelSiteValidate() {
      this.siteValidateConfirmId = null;
      this.siteValidateConfirmStep = 0;
    },

    siteValidatePageDraft(sourceId) {
      const key = String(sourceId);
      const draft = Number(this.siteValidatePageDraftById[key]);
      if (Number.isFinite(draft) && draft > 0) {
        return draft;
      }
      const source = (this.siteSources || []).find((item) => String(item.id) === key);
      return Math.max(1, Number(source?.max_pages || 1));
    },

    updateSiteValidatePageDraft(sourceId, value) {
      const key = String(sourceId);
      this.siteValidatePageDraftById = {
        ...this.siteValidatePageDraftById,
        [key]: Math.max(1, Number(value) || 1),
      };
    },

    siteValidateLabel(sourceId) {
      if (this.siteValidateConfirmId !== Number(sourceId)) {
        return "全量校验";
      }
      return this.siteValidateConfirmStep >= 2 ? "确认全量校验" : "再次确认校验";
    },

    askSiteClearDelete(sourceId) {
      const normalized = Number(sourceId);
      if (this.siteClearDeleteConfirmId !== normalized) {
        this.cancelSiteSourceConfirmation(sourceId);
        this.siteClearDeleteConfirmId = normalized;
        this.siteClearDeleteConfirmStep = 1;
        return;
      }
      this.siteClearDeleteConfirmStep = Math.min(this.siteClearDeleteConfirmStep + 1, 3);
    },

    cancelSiteClearDelete() {
      this.siteClearDeleteConfirmId = null;
      this.siteClearDeleteConfirmStep = 0;
    },

    siteClearDeleteLabel(sourceId) {
      if (this.siteClearDeleteConfirmId !== Number(sourceId)) {
        return "清空并删除";
      }
      return this.siteClearDeleteConfirmStep >= 3 ? "确认清空并删除" : `确认清空 ${this.siteClearDeleteConfirmStep}/3`;
    },

    async confirmSiteClearDelete(sourceId) {
      if (this.siteClearDeleteConfirmId !== Number(sourceId) || this.siteClearDeleteConfirmStep < 3) {
        return;
      }
      this.cancelSiteClearDelete();
      const result = await this.api(`/api/site-sources/${encodeURIComponent(sourceId)}/clear-delete`, { method: "POST" });
      this.notify("success", "站点已清空并删除", result.message || "站点内容已移除。");
      await Promise.all([
        this.refreshSites(),
        this.refreshMeta(),
        this.loadSubscriptions(),
        this.refreshGallery(true),
        this.refreshStatus(),
      ]);
    },

    async testSiteSource(sourceId = null) {
      const key = sourceId == null ? null : String(sourceId);
      if (key && this.siteTestLoadingById[key]) return;
      if (!key && this.siteTestLoading) return;
      const draft = key ? this.siteSourceDraft(sourceId) : this.siteSourceForm;
      if (key) {
        this.siteTestLoadingById = { ...this.siteTestLoadingById, [key]: true };
        this.sitePreviewItemsById = { ...this.sitePreviewItemsById, [key]: [] };
      } else {
        this.siteTestLoading = true;
        this.sitePreviewItems = [];
      }
      try {
        const payload = await this.api("/api/site-sources/test", {
          method: "POST",
          body: JSON.stringify(draft),
        });
        if (key) {
          this.sitePreviewItemsById = { ...this.sitePreviewItemsById, [key]: payload.items || [] };
        } else {
          this.sitePreviewItems = payload.items || [];
        }
        this.notify("success", "解析完成", `解析到 ${(payload.items || []).length} 条预览。`);
      } finally {
        if (key) {
          this.siteTestLoadingById = { ...this.siteTestLoadingById, [key]: false };
        } else {
          this.siteTestLoading = false;
        }
      }
    },

    async suggestSiteSource() {
      if (this.siteSuggestLoading) return;
      const entryUrl = String(this.siteSourceForm.entry_url || "").trim();
      if (!entryUrl) {
        this.notify("error", "自动填写失败", "请输入入口 URL。");
        return;
      }
      this.siteSuggestLoading = true;
      this.siteSuggestion = null;
      try {
        const payload = await this.api("/api/site-sources/suggest", {
          method: "POST",
          body: JSON.stringify({ entry_url: entryUrl }),
        });
        const suggestion = payload.suggestion || {};
        this.siteSourceForm = this.applySiteSourceSuggestion(this.siteSourceForm, suggestion);
        this.sitePreviewItems = suggestion.preview || [];
        this.siteSuggestion = suggestion;
        this.siteSourceFormExpanded = true;
        this.notify("success", "自动填写完成", suggestion.message || "已生成站点解析参数。");
      } finally {
        this.siteSuggestLoading = false;
      }
    },

    applySiteSourceSuggestion(form, suggestion) {
      const next = { ...form };
      const fields = [
        "source_type",
        "entry_url",
        "page_url_template",
        "max_pages",
        "list_item_selector",
        "detail_link_selector",
        "title_selector",
        "date_selector",
        "tag_selector",
        "body_selector",
        "media_selector",
        "skip_head_images",
        "skip_tail_images",
        "use_proxy",
        "icon_url",
        "enabled",
        "start_date",
      ];
      for (const field of fields) {
        if (suggestion[field] !== undefined && suggestion[field] !== null) {
          next[field] = suggestion[field];
        }
      }
      for (const field of ["name", "slug"]) {
        if (!String(next[field] || "").trim() && suggestion[field]) {
          next[field] = suggestion[field];
        }
      }
      return next;
    },

    async syncSiteSource(source) {
      this.setImmediateSiteTaskFeedback(`正在提交 ${source.name || "站点"} 同步任务...`, { running: true });
      const result = await this.api(`/api/site-sources/${encodeURIComponent(source.id)}/sync`, { method: "POST" });
      this.notify("info", "站点同步已提交", result.message || "已开始同步。");
      await Promise.all([this.refreshStatus(), this.refreshTasks()]);
    },

    async validateSiteSource(source) {
      if (this.siteValidateConfirmId !== Number(source.id) || this.siteValidateConfirmStep < 2) {
        return;
      }
      this.cancelSiteValidate();
      this.setImmediateSiteTaskFeedback(`正在提交 ${source.name || "站点"} 全量校验任务...`, { running: true });
      const result = await this.api(`/api/site-sources/${encodeURIComponent(source.id)}/validate`, {
        method: "POST",
        body: JSON.stringify({ max_pages: this.siteValidatePageDraft(source.id) }),
      });
      this.notify("info", "站点全量校验已提交", result.message || "已开始全量校验。");
      await Promise.all([this.refreshStatus(), this.refreshTasks()]);
    },

    async pullSiteSubscription(item) {
      this.setImmediateSiteTaskFeedback(`正在提交 ${item.uname || "站点"} 拉取任务...`, { running: true });
      const result = await this.api(`/api/subscriptions/${encodeURIComponent(item.uid)}/pull`, { method: "POST" });
      this.notify("info", "站点拉取已提交", result.message || "已开始拉取当前站点。");
      await Promise.all([this.refreshStatus(), this.refreshTasks()]);
    },

    async syncAllSites() {
      this.setImmediateSiteTaskFeedback("正在提交全部站点同步任务...", { running: true });
      const result = await this.api("/api/site-sync", { method: "POST" });
      this.notify("info", "站点同步已提交", result.message || "已开始同步。");
      await Promise.all([this.refreshStatus(), this.refreshTasks()]);
    },

    async exportSiteSources() {
      const payload = await this.api("/api/site-sources/export");
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "site-sources.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      this.notify("success", "来源配置已导出", "站点来源 JSON 已生成。");
    },

    async importSiteSources(event) {
      const file = event.target.files && event.target.files[0];
      event.target.value = "";
      if (!file) return;
      const payload = JSON.parse(await file.text());
      const result = await this.api("/api/site-sources/import", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      await Promise.all([this.loadSiteSources(), this.refreshStatus()]);
      this.notify("success", "导入完成", `新增 ${result.created || 0}，更新 ${result.updated || 0}。`);
    },

    async saveSiteRules() {
      const allowKeywords = this.splitLines(this.siteRuleText.allow_keywords);
      const blockKeywords = this.splitLines(this.siteRuleText.block_keywords);
      const payload = {
        mode: this.normalizeSiteRuleMode(this.siteRules.mode),
        keywords: [],
        allow_keywords: allowKeywords,
        block_keywords: blockKeywords,
        title_allow: [],
        title_block: [],
        tag_allow: [],
        tag_block: [],
        use_regex: Boolean(this.siteRules.use_regex),
      };
      this.siteRules = await this.api("/api/site-rules", { method: "PUT", body: JSON.stringify(payload) });
      this.siteRules.mode = this.normalizeSiteRuleMode(this.siteRules.mode);
      this.notify("success", "站点规则已保存", "后续同步会使用新的过滤规则。");
    },

    async clearSiteLogs() {
      if (!this.siteLogsClearConfirm) {
        this.siteLogsClearConfirm = true;
        return;
      }
      this.siteLogsClearConfirm = false;
      const result = await this.api("/api/site-filter/logs/clear", { method: "POST" });
      this.siteLogs = [];
      await this.refreshStatus();
      this.notify("success", "站点过滤日志已清空", result.message || "历史记录已清理。");
    },

    cancelClearSiteLogs() {
      this.siteLogsClearConfirm = false;
    },

    joinLines(items) {
      return (items || []).join("\n");
    },

    uniqueLines(items) {
      const seen = new Set();
      const output = [];
      for (const item of items || []) {
        const value = String(item || "").trim();
        if (!value || seen.has(value)) continue;
        seen.add(value);
        output.push(value);
      }
      return output;
    },

    splitLines(text) {
      return String(text || "")
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter(Boolean);
    },
  };
}
