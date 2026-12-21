import { initCategoryDelete } from "./category-delete";
import { initCategoryEditor } from "./category-editor";
import { initCategoryManager } from "./category-manager";
import { initConfirmDialog } from "./confirm";
import { initDataPanel } from "./data-panel";
import { initDragSort } from "./drag-sort";
import { initNavigationEditor } from "./editor";
import { initSiteEditor } from "./site-editor";

let initialized = false;

/**
 * 一次性初始化所有“编辑 / 备份 / 确认”相关模块。
 * 这些模块（站点编辑、分类管理、拖拽排序、导入导出……）只在用户进入编辑或
 * 备份操作时才需要，由 main.ts 通过动态 import 按需加载。
 */
export const initEditorModules = (): void => {
    if (initialized) return;
    initialized = true;

    initConfirmDialog();
    initDataPanel();
    initSiteEditor();
    initNavigationEditor();
    initDragSort();
    initCategoryEditor();
    initCategoryDelete();
    initCategoryManager();
};
