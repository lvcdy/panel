import { initSettings } from "./lib/settings";
import { initNetworkInfo } from "./lib/network-info";
import { initSettingsRuntime } from "./lib/panel/settings-runtime";
import { getStoreInitWarning, initPanelStore } from "./lib/panel/store";
import { initNavigationView } from "./lib/panel/view";
import { initToast, showToast } from "./lib/toast";
import * as UI from "./lib";
import { initSearch } from "./init/search-init";
import {
  initRevealAnimations,
  initLinkIconFallback,
} from "./init/page-effects";

/**
 * 编辑相关模块（站点/分类编辑、拖拽、备份、确认弹窗）约 3k 行代码，
 * 只在用户第一次进入编辑模式或使用备份功能时按需加载，减小首屏 JS。
 */
let editorModulesPromise: Promise<void> | null = null;
let editorModulesReady = false;

const loadEditorModules = (): Promise<void> => {
  if (!editorModulesPromise) {
    editorModulesPromise = import("./lib/panel/editor-bootstrap")
      .then((module) => {
        module.initEditorModules();
        editorModulesReady = true;
      })
      .catch((error: unknown) => {
        // 失败时允许下一次点击重试。
        editorModulesPromise = null;
        throw error;
      });
  }
  return editorModulesPromise;
};

const EDITOR_TRIGGER_SELECTOR = [
  "#open-edit-mode-btn",
  "#export-all-btn",
  "#export-nav-btn",
  "#import-all-btn",
  "#import-nav-btn",
  "#restore-nav-btn",
  "#restore-all-btn",
].join(",");

/**
 * 首次点击编辑/备份按钮时，如果编辑模块还在加载，先拦住这次点击并在
 * 加载完成后重放（保证快速点击也不会丢事件）。编辑模块就绪后此拦截自动失效。
 */
const bindEditorIntent = (): void => {
  document.addEventListener(
    "click",
    (event) => {
      if (editorModulesReady) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const trigger = target.closest<HTMLElement>(EDITOR_TRIGGER_SELECTOR);
      if (!trigger) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      void loadEditorModules()
        .then(() => {
          if (document.contains(trigger)) trigger.click();
        })
        .catch((error: unknown) => {
          console.error("编辑模块加载失败:", error);
          showToast("编辑功能加载失败，请刷新页面重试", "error", 4000);
        });
    },
    true,
  );

  // 打开设置面板时预热编辑模块：通常用户点到“编辑模式 / 备份”时已加载完毕。
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target;
      if (target instanceof Element && target.closest("#settings-toggle")) {
        void loadEditorModules().catch(() => {
          // 失败不打扰用户；真正点击编辑/备份按钮时会再试并提示。
        });
      }
    },
    true,
  );
};

export const initApp = () => {
  // ── 基础初始化 ──
  const footerYear = document.getElementById("footerYear");
  if (footerYear) footerYear.textContent = String(new Date().getFullYear());

  initToast();
  initPanelStore();

  const storeWarning = getStoreInitWarning();
  if (storeWarning) showToast(storeWarning, "error", 6000);

  initSettings();
  initSettingsRuntime();
  initNavigationView();
  initNetworkInfo();
  bindEditorIntent();

  const els = UI.createElementCache();

  // ── 时钟 ──
  UI.updateTime(els.clock, els.date);
  UI.startClock(els.clock, els.date);

  // ── 天气 ──
  UI.setupWeatherInfoHandler(els.weather, els.weatherBox);

  // ── 搜索 & 自定义引擎 ──
  initSearch(els);

  // ── 浮动按钮 & 分类折叠 ──
  UI.setupFloatingButtonHandler(els.floatingSearchBtn, els.input);
  UI.setupScrollListener(els.floatingSearchBtn);
  UI.setupCategoryCollapse();

  // ── 页面效果 ──
  initRevealAnimations();
  initLinkIconFallback();

  // ── 延迟加载的网络数据 ──
  UI.scheduleInit(() => {
    Promise.all([
      UI.fetchWeatherInfo(els.weather, els.weatherBox),
    ]).catch((err: unknown) => {
      console.error("初始化网络数据失败:", err);
    });
  });

};
