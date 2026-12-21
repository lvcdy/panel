import { HITOKOTO_APIS } from "./config";
import { getPanelSettings, updatePanelSettings } from "./panel/store";
import type { PanelConfig, StoreResult } from "./panel/types";
import { isValidHttpUrl } from "./utils";

const HITOKOTO_TIMEOUT_MS = 3_000;
const DEFAULT_PLACEHOLDER = "永远相信美好的事情即将发生";

const getHitokotoApiList = (): string[] => {
    const customApi = getPanelSettings().hitokotoApi;
    return customApi ? [customApi, ...HITOKOTO_APIS] : [...HITOKOTO_APIS];
};

export const setCustomHitokotoApi = (
    url: string,
): StoreResult<PanelConfig> => {
    const normalized = url.trim();

    if (normalized && !isValidHttpUrl(normalized)) {
        return {
            ok: false,
            code: "invalid",
            message: "请输入有效的 http/https 一言 API URL",
        };
    }

    return updatePanelSettings({ hitokotoApi: normalized });
};

const fetchWithTimeout = async (url: string): Promise<Response> => {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(
        () => controller.abort(),
        HITOKOTO_TIMEOUT_MS,
    );

    try {
        return await fetch(url, { signal: controller.signal });
    } finally {
        window.clearTimeout(timeoutId);
    }
};

export const fetchHitokoto = async (
    inputEl: HTMLInputElement | null,
): Promise<void> => {
    if (!inputEl) return;

    let text = DEFAULT_PLACEHOLDER;

    try {
        const apis = getHitokotoApiList();
        const result = await Promise.any(
            apis.map(async (api) => {
                const res = await fetchWithTimeout(api);
                const data = await res.json();
                if (!data?.hitokoto) {
                    throw new Error("No hitokoto");
                }
                return data as { hitokoto: string; from?: string; creator?: string };
            }),
        );
        const author = result.from || result.creator || "未知";
        text = `${result.hitokoto} —— 「${author}」`;
    } catch {
        // 全部失败时使用兜底文案。
    }

    // 通过事件发布待机提示语：搜索框聚焦期间不覆盖引擎占位提示，
    // 失焦后由搜索输入逻辑恢复为最新的一条。
    window.dispatchEvent(new CustomEvent("hitokoto:updated", { detail: text }));
    if (document.activeElement !== inputEl) {
        inputEl.placeholder = text;
    }
};
