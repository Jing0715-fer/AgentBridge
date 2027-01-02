declare module 'vscode' {
  export interface Disposable {
    dispose(): void;
  }
  export interface ExtensionContext {
    subscriptions: Disposable[];
  }
  export class EventEmitter<T> {
    readonly event: (listener: (e: T) => void) => Disposable;
    fire(data: T): void;
  }
  export class TreeItem {
    label?: string;
    description?: string;
    tooltip?: string;
    contextValue?: string;
    command?: { command: string; title: string; arguments?: unknown[] };
    constructor(label: string, collapsibleState?: number);
  }
  export enum TreeItemCollapsibleState {
    None = 0,
    Collapsed = 1,
    Expanded = 2,
  }
  export enum StatusBarAlignment {
    Left = 1,
    Right = 2,
  }
  export interface StatusBarItem extends Disposable {
    text: string;
    tooltip?: string;
    command?: string;
    show(): void;
  }
  export interface TreeDataProvider<T> {
    onDidChangeTreeData?: (listener: (e: T | undefined) => void) => Disposable;
    getTreeItem(element: T): TreeItem;
    getChildren(element?: T): Promise<T[]>;
  }
  export namespace workspace {
    export function getConfiguration(section: string): { get<T>(key: string, fallback: T): T };
  }
  export namespace window {
    export function registerTreeDataProvider<T>(viewId: string, provider: TreeDataProvider<T>): Disposable;
    export function createStatusBarItem(alignment?: StatusBarAlignment, priority?: number): StatusBarItem;
    export function showInformationMessage(msg: string): Promise<string | undefined>;
    export function showErrorMessage(msg: string): Promise<string | undefined>;
  }
  export namespace commands {
    export function registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable;
  }
}
