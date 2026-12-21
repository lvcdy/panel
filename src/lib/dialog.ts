/**
 * 统一弹窗基础设施：单一弹窗栈，集中处理可访问性与环境状态。
 *
 * - Esc 只关闭栈顶弹窗（调用其 onRequestClose），不再依赖各模块各自的监听顺序
 * - Tab 焦点陷阱：焦点限制在栈顶弹窗内循环，不会跑到背景页面
 * - 打开时把背景（body 下除弹窗分支与 toast 外的节点）设为 inert，关闭时恢复
 * - 锁定页面滚动；记录打开前焦点并在关闭时还原
 *
 * 用法：模块负责显示/隐藏 DOM（classList hidden、aria-hidden），
 * 在显示后调用 openDialog()，在关闭流程中调用 handle.close()。
 */

export interface DialogHandle {
    readonly modal: HTMLElement;
    /** 从弹窗栈移除并恢复环境；restoreFocus 默认沿用打开时的设置 */
    close(options?: { restoreFocus?: boolean }): void;
}

export interface DialogOptions {
    /** 弹窗根元素（覆盖层容器） */
    modal: HTMLElement;
    /** Esc 请求关闭时调用；应执行模块自己的关闭流程（隐藏 DOM 并 close 本 handle） */
    onRequestClose: () => void;
    /** 打开时优先聚焦的元素；缺省聚焦弹窗内第一个可聚焦元素 */
    initialFocus?: HTMLElement | null;
    /** 关闭后把焦点还原到打开前的元素，默认 true */
    restoreFocus?: boolean;
    /** 显式指定关闭后的焦点目标；缺省使用打开时的 document.activeElement */
    previousFocus?: HTMLElement | null;
    /** 是否响应 Esc，默认 true */
    closeOnEscape?: boolean;
}

interface DialogEntry {
    modal: HTMLElement;
    onRequestClose: () => void;
    previousFocus: HTMLElement | null;
    restoreFocus: boolean;
    closeOnEscape: boolean;
}

const FOCUSABLE_SELECTOR = [
    "a[href]",
    "button:not([disabled])",
    'input:not([disabled]):not([type="hidden"])',
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
].join(",");

const stack: DialogEntry[] = [];
const inerted = new Set<HTMLElement>();
let listenersBound = false;

const isVisible = (element: HTMLElement): boolean => {
    if (element.hidden) return false;
    if (element.closest("[hidden]")) return false;
    return (
        element.getClientRects().length > 0 &&
        window.getComputedStyle(element).visibility !== "hidden"
    );
};

const getFocusable = (modal: HTMLElement): HTMLElement[] =>
    Array.from(modal.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (element) =>
            element.tabIndex !== -1 &&
            !element.hasAttribute("disabled") &&
            !element.closest("[inert]") &&
            isVisible(element),
    );

/** 让 body 下除“栈顶弹窗所在分支”和 toast 之外的节点 inert，并切换滚动锁。 */
const syncEnvironment = (): void => {
    const top = stack[stack.length - 1];
    const body = document.body;

    Array.from(body.children).forEach((child) => {
        if (!(child instanceof HTMLElement)) return;

        if (child.id === "toast-container") {
            if (inerted.has(child)) {
                child.inert = false;
                inerted.delete(child);
            }
            return;
        }

        const belongsToTop =
            !!top && (child === top.modal || child.contains(top.modal));

        if (top && belongsToTop) {
            if (inerted.has(child)) {
                child.inert = false;
                inerted.delete(child);
            }
            return;
        }

        if (!top) {
            if (inerted.has(child)) {
                child.inert = false;
                inerted.delete(child);
            }
            return;
        }

        if (!inerted.has(child)) {
            child.inert = true;
            inerted.add(child);
        }
    });

    document.documentElement.classList.toggle("dialog-open", stack.length > 0);
};

const focusInside = (entry: DialogEntry, preferred?: HTMLElement | null): void => {
    if (preferred && isVisible(preferred) && entry.modal.contains(preferred)) {
        preferred.focus();
        return;
    }

    const focusables = getFocusable(entry.modal);
    const first = focusables[0];
    if (first) {
        first.focus();
        return;
    }

    // 没有任何可聚焦元素时，把焦点放到弹窗容器本身（临时可编程聚焦）。
    if (!entry.modal.hasAttribute("tabindex")) {
        entry.modal.setAttribute("tabindex", "-1");
    }
    entry.modal.focus();
};

const onKeydown = (event: KeyboardEvent): void => {
    if (stack.length === 0) return;

    const top = stack[stack.length - 1];

    if (event.key === "Escape") {
        if (event.isComposing || event.defaultPrevented) return;
        if (!top.closeOnEscape) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        top.onRequestClose();
        return;
    }

    if (event.key !== "Tab") return;

    const focusables = getFocusable(top.modal);
    if (focusables.length === 0) {
        event.preventDefault();
        return;
    }

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!first || !last) return;

    const active = document.activeElement;
    const contains = active instanceof Node && top.modal.contains(active);

    if (!contains) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
    }

    if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
    }
};

const bindGlobalListeners = (): void => {
    if (listenersBound) return;
    listenersBound = true;
    document.addEventListener("keydown", onKeydown, true);
};

/** 当前是否有弹窗打开（供其它全局快捷键逻辑判断） */
export const isAnyDialogOpen = (): boolean => stack.length > 0;

/**
 * 把弹窗压入栈并接管焦点/环境；若同一弹窗重复打开，会先移除旧条目。
 */
export const openDialog = (options: DialogOptions): DialogHandle => {
    bindGlobalListeners();

    // 同一弹窗重复打开：先移除旧栈条目（保持栈顶唯一）。
    const existing = stack.findIndex((entry) => entry.modal === options.modal);
    if (existing >= 0) {
        stack.splice(existing, 1);
    }

    const active = document.activeElement;
    const entry: DialogEntry = {
        modal: options.modal,
        onRequestClose: options.onRequestClose,
        previousFocus:
            options.previousFocus ??
            (active instanceof HTMLElement && active !== document.body
                ? active
                : null),
        restoreFocus: options.restoreFocus ?? true,
        closeOnEscape: options.closeOnEscape ?? true,
    };

    stack.push(entry);
    syncEnvironment();

    // 先立即聚焦（多数弹窗打开时已经移除 hidden），下一帧再兜底聚焦一次，
    // 以兼容带过渡动画/延迟显示内容的弹窗。
    focusInside(entry, options.initialFocus);
    window.setTimeout(() => {
        if (stack[stack.length - 1] === entry && !entry.modal.contains(document.activeElement)) {
            focusInside(entry, options.initialFocus);
        }
    }, 0);

    let closed = false;
    return {
        modal: options.modal,
        close: (closeOptions) => {
            if (closed) return;
            closed = true;

            const index = stack.indexOf(entry);
            if (index === -1) return;
            const wasTop = index === stack.length - 1;
            stack.splice(index, 1);
            syncEnvironment();

            const restore = closeOptions?.restoreFocus ?? entry.restoreFocus;
            const previous = entry.previousFocus;
            if (
                wasTop &&
                restore &&
                previous &&
                previous.isConnected &&
                !previous.closest("[inert]")
            ) {
                previous.focus();
            }
        },
    };
};
