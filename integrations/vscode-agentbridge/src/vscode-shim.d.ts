declare module 'vscode' {
  export interface Disposable {
    dispose(): unknown;
  }

  export interface Event<T> {
    (listener: (e: T) => unknown): Disposable;
  }

  export class EventEmitter<T> {
    readonly event: Event<T>;
    fire(data: T): void;
    dispose(): void;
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

  export class Uri {
    readonly scheme: string;
    readonly path: string;
    readonly query: string;
    static parse(value: string): Uri;
    static file(path: string): Uri;
  }

  export class TreeItem {
    label?: string;
    description?: string;
    contextValue?: string;
    command?: { command: string; title: string; arguments?: unknown[] };
    constructor(label: string, collapsibleState?: TreeItemCollapsibleState);
  }

  export interface TreeDataProvider<T> {
    readonly onDidChangeTreeData?: Event<T | undefined | null | void>;
    getTreeItem(element: T): TreeItem | Thenable<TreeItem>;
    getChildren(element?: T): T[] | Promise<T[]>;
  }

  export interface TextDocumentContentProvider {
    provideTextDocumentContent(uri: Uri): string | Promise<string>;
  }

  export interface StatusBarItem extends Disposable {
    text: string;
    command?: string;
    show(): void;
  }

  export interface ExtensionContext {
    subscriptions: Disposable[];
  }

  export interface WorkspaceConfiguration {
    get<T>(section: string, defaultValue: T): T;
  }

  export namespace workspace {
    export function getConfiguration(section?: string): WorkspaceConfiguration;
    export function registerTextDocumentContentProvider(
      scheme: string,
      provider: TextDocumentContentProvider
    ): Disposable;
  }

  export namespace window {
    export function createStatusBarItem(alignment?: StatusBarAlignment, priority?: number): StatusBarItem;
    export function registerTreeDataProvider<T>(viewId: string, provider: TreeDataProvider<T>): Disposable;
    export function showInformationMessage(message: string): Promise<string | undefined>;
    export function showErrorMessage(message: string): Promise<string | undefined>;
  }

  export namespace commands {
    export function registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable;
    export function executeCommand<T = unknown>(command: string, ...rest: unknown[]): Promise<T>;
  }
}
