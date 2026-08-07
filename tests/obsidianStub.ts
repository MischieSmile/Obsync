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

export class Setting {
  constructor(public containerEl?: unknown) {}
  setName(): this {
    return this;
  }
  setDesc(): this {
    return this;
  }
  setHeading(): this {
    return this;
  }
  addText(): this {
    return this;
  }
  addToggle(): this {
    return this;
  }
  addButton(): this {
    return this;
  }
  addTextArea(): this {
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
