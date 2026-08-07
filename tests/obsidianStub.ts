/**
 * The `obsidian` package ships type declarations with no runtime entry point, so any
 * module that imports a CLASS from it (rather than `import type`) cannot be loaded
 * under vitest. This stub stands in for those values.
 *
 * It exists to satisfy imports, not to emulate Obsidian. Nothing here is exercised by
 * the tests; anything that needs real behaviour is injected instead (see FakeAdapter).
 */

export class Notice {
  constructor(public message: string) {}
  hide(): void {}
}

export class Component {
  onload(): void {}
  onunload(): void {}
  registerEvent(): void {}
  registerInterval(id: number): number {
    return id;
  }
}

export class Plugin extends Component {
  settings?: unknown;
  constructor(public app?: unknown, public manifest?: unknown) {
    super();
  }
  addCommand(): void {}
  addSettingTab(): void {}
  async loadData(): Promise<unknown> {
    return null;
  }
  async saveData(): Promise<void> {}
}

export class Modal {
  contentEl = stubElement();
  constructor(public app?: unknown) {}
  open(): void {}
  close(): void {}
  onOpen(): void {}
  onClose(): void {}
}

export class PluginSettingTab {
  containerEl = stubElement();
  constructor(public app?: unknown, public plugin?: unknown) {}
  display(): void {}
}

/** What a settings row wired up, so a test can fire it. */
export interface RecordedSetting {
  name: string;
  change: ((value: unknown) => unknown) | null;
  click: (() => unknown) | null;
}

/**
 * Every `Setting` built since the last reset, in construction order.
 *
 * `Setting` is the ONE place this stub emulates behaviour rather than merely satisfying
 * an import, and it earns the exception: the settings tab's entire job is wiring
 * callbacks, so an inert stub cannot see whether that wiring is right. It was not —
 * `resetBranchCache()` had a doc comment naming the remote-URL change it exists for and
 * zero callers, so pointing Obsync at a different repo kept syncing to the previous
 * repo's default branch for the rest of the session. Nothing could have caught that
 * without firing an onChange.
 */
export const recordedSettings: RecordedSetting[] = [];

export function resetRecordedSettings(): void {
  recordedSettings.length = 0;
}

export class Setting {
  private record: RecordedSetting = { name: "", change: null, click: null };

  constructor(public containerEl?: unknown) {
    recordedSettings.push(this.record);
  }
  setName(name?: string): this {
    if (typeof name === "string") this.record.name = name;
    return this;
  }
  setDesc(): this {
    return this;
  }
  setHeading(): this {
    return this;
  }

  private field() {
    const component: any = {
      setPlaceholder: () => component,
      setValue: () => component,
      setDisabled: () => component,
      onChange: (fn: (value: unknown) => unknown) => {
        this.record.change = fn;
        return component;
      },
      inputEl: { type: "", focus() {}, addEventListener() {} },
    };
    return component;
  }

  addText(cb?: (component: any) => void): this {
    cb?.(this.field());
    return this;
  }
  addToggle(cb?: (component: any) => void): this {
    cb?.(this.field());
    return this;
  }
  addTextArea(cb?: (component: any) => void): this {
    cb?.(this.field());
    return this;
  }
  addButton(cb?: (component: any) => void): this {
    const button: any = {
      setButtonText: () => button,
      setCta: () => button,
      setWarning: () => button,
      setDisabled: () => button,
      onClick: (fn: () => unknown) => {
        this.record.click = fn;
        return button;
      },
    };
    cb?.(button);
    return this;
  }
}

export class TFile {
  constructor(public path = "") {}
}

export class TFolder {
  constructor(public path = "") {}
}

/** Never called: tests inject their own request function. */
export async function requestUrl(): Promise<never> {
  throw new Error("requestUrl stub: inject a request function instead");
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/");
}

/** Minimal chainable stand-in for Obsidian's HTMLElement extensions. */
function stubElement(): any {
  const el: any = {
    empty: () => el,
    createEl: () => stubElement(),
    createDiv: () => stubElement(),
    setText: () => el,
    addClass: () => el,
    removeClass: () => el,
    appendChild: () => el,
    addEventListener: () => {},
    style: {},
  };
  return el;
}
