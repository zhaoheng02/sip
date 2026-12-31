/**
 * [INPUT]: 抽屉构造参数和按需加载 CompanionDrawer 的函数。
 * [OUTPUT]: 与 CompanionDrawer 同名的接口。首次打开时才加载抽屉代码，未加载时查询和关闭为空操作。
 * [POS]: 内容脚本使用的轻量门面，让伴读界面、Markdown 与代码着色不进入每个网页的首包。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { CompanionTab } from "./companionBrainUI.ts";
import type { CompanionDrawer } from "./companionDrawer.ts";
import type { CapturedHighlightPayload } from "./types.ts";

export type CompanionDrawerCtor = typeof CompanionDrawer;
export const LAZY_DRAWER_GLOBAL = "__sipCompanionDrawerCtor";

export class LazyCompanionDrawer {
  private real: CompanionDrawer | null = null;
  private loading: Promise<CompanionDrawer> | null = null;
  private readonly args: ConstructorParameters<CompanionDrawerCtor>;
  private readonly load: () => Promise<CompanionDrawerCtor>;

  constructor(args: ConstructorParameters<CompanionDrawerCtor>, load: () => Promise<CompanionDrawerCtor>) {
    this.args = args;
    this.load = load;
  }

  isOpen(): boolean {
    return this.real?.isOpen() ?? false;
  }

  close(): void {
    this.real?.close();
  }

  // 抽屉关闭时原实现也会丢弃这两类推送，未加载时同样忽略。
  captureHighlight(hl: CapturedHighlightPayload): void {
    this.real?.captureHighlight(hl);
  }

  removeHighlight(id: string): void {
    this.real?.removeHighlight(id);
  }

  ensure(): Promise<CompanionDrawer> {
    if (this.real) return Promise.resolve(this.real);
    this.loading ??= this.load().then(
      (Ctor) => (this.real = new Ctor(...this.args)),
      (err) => {
        this.loading = null;
        throw err;
      },
    );
    return this.loading;
  }

  async toggle(): Promise<boolean> {
    return (await this.ensure()).toggle();
  }

  async openTab(tab: CompanionTab): Promise<void> {
    (await this.ensure()).openTab(tab);
  }

  async openWithQuote(...args: Parameters<CompanionDrawer["openWithQuote"]>): Promise<void> {
    (await this.ensure()).openWithQuote(...args);
  }
}
