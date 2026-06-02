import { Plugin, addIcon, Notice, TFile, TFolder, MarkdownView } from 'obsidian';
import Defuddle from 'defuddle/full';
import changelogText from '../CHANGELOG.md';
import { VIEW_TYPE, XBookmarksSyncData, Tweet } from './types';
import { XBookmarksView } from './view';
import { XBookmarksSyncSettingTab } from './settings-tab';
import { WhatsNewModal, parseChangelog, notesSince } from './whats-new-modal';

interface ElectronWebview extends HTMLElement {
  executeJavaScript(code: string): Promise<unknown>;
}

type FetchArticleResult =
  | { ok: true; markdown: string; title: string }
  | { ok: false; reason: 'not-article' | 'fetch-failed' };

const X_URL_PATTERN = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/]+\/(?:status|article)\/\d+/;
const FULL_ARTICLE_HEADING = /^##\s+Full article\s*$/m;

function toArticleUrl(url: string): string {
  return url.replace(/(\/[^/]+)\/status\/(\d+)/, '$1/article/$2');
}

// Host allowlist for anything loaded into a webview. Path-agnostic (covers
// /i/bookmarks, /status/, /article/, etc.) but never lets a non-X host through.
function isXHostUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.replace(/^www\./, '');
    return h === 'x.com' || h === 'twitter.com' || h.endsWith('.x.com') || h.endsWith('.twitter.com');
  } catch {
    return false;
  }
}

export default class XBookmarksSync extends Plugin {
  importedIds: Set<string> = new Set();
  settings: XBookmarksSyncData = {
    importedIds: [],
    defaultFolder: 'x-bookmarks',
    defaultTags: ['twitter', 'bookmark'],
    lastSyncAt: null,
    lastShownVersion: null,
    forceFullScanOnNextSync: false,
    importArticleBodiesOnSync: false,
  };
  pendingOpenUrl: string | null = null;
  // Guards against overlapping article-body imports — the sync auto-import, the
  // backfill command, and the per-note command can otherwise race on the same file.
  private articleInFlight: Set<string> = new Set();
  private backfilling = false;

  async onload() {
    const data = (await this.loadData()) as Partial<XBookmarksSyncData> | null;
    this.settings = {
      importedIds: data?.importedIds ?? [],
      defaultFolder: data?.defaultFolder ?? 'x-bookmarks',
      defaultTags: data?.defaultTags ?? ['twitter', 'bookmark'],
      lastSyncAt: data?.lastSyncAt ?? null,
      lastShownVersion: data?.lastShownVersion ?? null,
      forceFullScanOnNextSync: data?.forceFullScanOnNextSync ?? false,
      importArticleBodiesOnSync: data?.importArticleBodiesOnSync ?? false,
    };
    this.importedIds = new Set(this.settings.importedIds);
    await this.maybeShowWhatsNew();

    addIcon('x-bookmarks-sync', `<path d="M 50 16.67 A 33.33 33.33 0 0 1 73.75 73.75 M 73.75 52.92 V 73.75 H 94.58" stroke="currentColor" stroke-width="8.33" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M 50 83.33 A 33.33 33.33 0 0 1 26.25 26.25 M 26.25 47.08 V 26.25 H 5.42" stroke="currentColor" stroke-width="8.33" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M 60.42 33.75 H 65.83 L 53.75 47.5 L 67.92 66.25 H 57.08 L 48.75 55 L 38.33 66.25 H 32.92 L 45.42 51.67 L 32.08 33.75 H 42.92 L 50.42 44.17 Z" fill="currentColor" stroke="none"/>`);

    this.registerView(VIEW_TYPE, (leaf) => new XBookmarksView(leaf, this));

    this.addRibbonIcon('x-bookmarks-sync', 'Open X bookmarks', () => {
      void this.openBookmarksView();
    });

    this.addCommand({
      id: 'open-x-bookmarks',
      name: 'Open X bookmarks view',
      callback: () => {
        void this.openBookmarksView();
      }
    });

    this.addCommand({
      id: 'fetch-article-body',
      name: 'Import X article body to current note',
      callback: () => {
        void this.fetchArticleForActiveFile();
      }
    });

    this.addCommand({
      id: 'reimport-bookmark',
      name: 'Re-import this bookmark on next sync',
      callback: () => {
        void this.reimportBookmarkForActiveFile();
      }
    });

    this.addCommand({
      id: 'backfill-article-bodies',
      name: 'Import article bodies for all bookmarks (backfill)',
      callback: () => {
        void this.backfillArticleBodies();
      }
    });

    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, _editor, view) => {
        if (!(view instanceof MarkdownView) || !view.file) return;
        const fm = this.app.metadataCache.getFileCache(view.file)?.frontmatter;
        const sourceUrl =
          (fm && typeof fm.article_url === 'string' && fm.article_url) ||
          (fm && typeof fm.url === 'string' && fm.url) || '';
        if (!X_URL_PATTERN.test(sourceUrl)) return;

        menu.addItem((item) => {
          item.setTitle('Import X article body')
            .setIcon('download')
            .onClick(() => { void this.fetchArticleForActiveFile(); });
        });

        menu.addItem((item) => {
          item.setTitle('Re-import this bookmark on next sync')
            .setIcon('refresh-cw')
            .onClick(() => { void this.reimportBookmarkForActiveFile(); });
        });
      })
    );

    this.registerObsidianProtocolHandler('x-bookmarks', (params) => {
      if (params.url) {
        void this.openUrlInWebview(params.url);
      }
    });

    this.addSettingTab(new XBookmarksSyncSettingTab(this.app, this));
  }

  onunload() {
  }

  async saveSettings() {
    try {
      await this.saveData({
        ...this.settings,
        importedIds: Array.from(this.importedIds),
      });
    } catch {
      new Notice('X bookmarks sync: failed to save settings.');
    }
  }

  async openUrlInWebview(url: string) {
    if (!isXHostUrl(url)) {
      new Notice('X Bookmarks Sync: refusing to open a non-X URL in the webview.');
      return;
    }
    const existingLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    if (existingLeaves.length > 0) {
      // View already open — navigate directly, no race possible
      await this.activateView();
      (existingLeaves[0].view as XBookmarksView).loadUrl(url);
    } else {
      // View not open — set pendingOpenUrl so onOpen() initializes to the right URL
      this.pendingOpenUrl = url;
      await this.activateView();
    }
  }

  async openBookmarksView() {
    // Reveal the view; if it's open on a tweet/article page (e.g. via protocol handler),
    // navigate to the bookmarks list so the user gets the extract toolbar.
    const existingView = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]?.view as XBookmarksView | undefined;
    if (existingView && !existingView.currentUrl.includes('/bookmarks')) {
      await this.openUrlInWebview('https://x.com/i/bookmarks');
      return;
    }
    await this.activateView();
  }

  async fetchArticleForActiveFile() {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice('No active note.');
      return;
    }

    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    let sourceUrl: string | undefined;
    if (fm) {
      if (typeof fm.article_url === 'string') sourceUrl = fm.article_url;
      else if (typeof fm.url === 'string') sourceUrl = fm.url;
    }
    if (!sourceUrl || !X_URL_PATTERN.test(sourceUrl)) {
      new Notice('No X URL found in this note.');
      return;
    }
    await this.appendArticleToNote(file, sourceUrl);
  }

  async reimportBookmarkForActiveFile() {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice('No active note.');
      return;
    }

    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const id = fm && fm.id != null ? String(fm.id) : '';
    if (!id) {
      new Notice('No bookmark id found in this note.');
      return;
    }

    this.importedIds.delete(id);
    this.settings.forceFullScanOnNextSync = true;
    await this.saveSettings();
    await this.app.vault.trash(file, true);
    new Notice('Bookmark removed. Next sync will do a full scan to find it.');
  }

  async fetchArticleFromWebview(currentUrl: string) {
    const idMatch = currentUrl.match(/(?:status|article)\/(\d+)/);
    if (!idMatch) {
      new Notice('No tweet id in current URL.');
      return;
    }
    const file = this.findBookmarkNoteById(idMatch[1]);
    if (!file) {
      new Notice('No bookmark note found for this tweet.');
      return;
    }
    await this.appendArticleToNote(file, currentUrl);
  }

  private findBookmarkNoteById(id: string): TFile | null {
    // Scoped search first: most bookmarks live under the configured folder,
    // so we narrow enumeration to that subtree instead of the whole vault.
    const folder = this.app.vault.getAbstractFileByPath(this.settings.defaultFolder);
    if (folder instanceof TFolder) {
      const inFolder = this.searchFolderForId(folder, id);
      if (inFolder) return inFolder;
    }
    // Fallback: scan the full vault only if the user has moved a bookmark
    // out of the configured folder.
    for (const file of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (fm && String(fm.id ?? '') === id) return file;
    }
    return null;
  }

  private searchFolderForId(folder: TFolder, id: string): TFile | null {
    for (const child of folder.children) {
      if (child instanceof TFile && child.extension === 'md') {
        const fm = this.app.metadataCache.getFileCache(child)?.frontmatter;
        if (fm && String(fm.id ?? '') === id) return child;
      } else if (child instanceof TFolder) {
        const nested = this.searchFolderForId(child, id);
        if (nested) return nested;
      }
    }
    return null;
  }

  private async appendArticleToNote(file: TFile, sourceUrl: string, opts: { silent?: boolean; idHint?: string; authorHint?: string } = {}): Promise<'added' | 'skipped' | 'not-article' | 'failed'> {
    const notify = (msg: string) => { if (!opts.silent) new Notice(msg); };
    // Lock on the path captured BEFORE any await: the note may be renamed below
    // (file.path mutates), so deleting file.path in `finally` would free the wrong
    // key and leak the original — falsely suppressing future imports for that path.
    const lockKey = file.path;
    if (this.articleInFlight.has(lockKey)) {
      notify('Article import already running for this note.');
      return 'skipped';
    }
    this.articleInFlight.add(lockKey);
    try {
    const existing = await this.app.vault.read(file);
    if (FULL_ARTICLE_HEADING.test(existing)) {
      notify('Article body already added to this note.');
      return 'skipped';
    }

    const articleUrl = toArticleUrl(sourceUrl);
    // Host-validation invariant: only ever load x.com/twitter.com article URLs in the
    // hidden webview. The per-note callers already gate on X_URL_PATTERN; enforce it
    // here too so every path — including the sync-time batch importer — is safe by
    // construction and can never be steered to an arbitrary host by a crafted bookmark.
    if (!X_URL_PATTERN.test(articleUrl)) {
      notify('No X article found for this note.');
      return 'not-article';
    }
    notify('Fetching article body…');
    const result = await this.fetchArticleByHiddenWebview(articleUrl);
    if (!result.ok) {
      if (result.reason === 'not-article') {
        notify('This tweet has no article body.');
        return 'not-article';
      }
      notify('Failed to fetch article body.');
      return 'failed';
    }

    // Re-read right before writing: the fetch took seconds, during which another
    // path could have added the body. Use the fresh content as the write base.
    const current = await this.app.vault.read(file);
    if (FULL_ARTICLE_HEADING.test(current)) {
      notify('Article body already added to this note.');
      return 'skipped';
    }
    const titleLine = result.title.trim() ? `### ${result.title.trim()}\n\n` : '';
    await this.app.vault.modify(file, `${current}\n\n## Full article\n\n${titleLine}${result.markdown}\n`);

    let renamedTo: string | null = null;
    if (result.title.trim()) {
      try {
        const dir = file.parent?.path ?? '';
        const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
        const idStr = String(fm?.id ?? opts.idHint ?? '');
        const authorStr = String(fm?.author ?? opts.authorHint ?? '');
        const desired = this.buildFileNameInDir(dir, idStr, authorStr, result.title);
        if (desired !== file.path) {
          let target = desired;
          let counter = 1;
          while (this.app.vault.getAbstractFileByPath(target)) {
            target = desired.replace(/\.md$/, `-${counter}.md`);
            counter++;
          }
          await this.app.vault.rename(file, target);
          renamedTo = target;
        }
      } catch (err) {
        console.error('rename failed:', err);
      }
    }

    notify(renamedTo ? 'Article body added and note renamed.' : 'Article body added.');
    return 'added';
    } finally {
      this.articleInFlight.delete(lockKey);
    }
  }

  async fetchArticleByHiddenWebview(url: string): Promise<FetchArticleResult> {
    const container = document.body.createDiv({ cls: 'x-bookmarks-hidden-webview' });
    const webview = container.createEl('webview' as keyof HTMLElementTagNameMap, {
      cls: 'x-bookmarks-hidden-webview-frame',
      attr: { src: url },
    }) as unknown as ElectronWebview;

    try {
      await new Promise<void>((resolve) => {
        const timeout = activeWindow.setTimeout(() => {
          webview.removeEventListener('did-finish-load', handler);
          resolve();
        }, 30000);
        const handler = () => {
          activeWindow.clearTimeout(timeout);
          webview.removeEventListener('did-finish-load', handler);
          resolve();
        };
        webview.addEventListener('did-finish-load', handler);
      });

      // Extra settle delay so React finishes rendering article body
      await new Promise(resolve => activeWindow.setTimeout(resolve, 2000));

      // Post-load host-validation invariant: an initial X `src` can still REDIRECT
      // off-domain (e.g. to https://evil.example/article/123, which would pass a
      // path-only check). Never parse HTML from a non-X host — that would exfiltrate
      // an arbitrary page into the vault. Treat an off-X final URL as a fetch failure
      // (NOT 'not-article', so the batch importers don't miscount it as "no article").
      const finalUrl = await webview.executeJavaScript('window.location.href') as string;
      if (typeof finalUrl !== 'string' || !isXHostUrl(finalUrl)) {
        console.error('fetchArticleByHiddenWebview: redirected off X, refusing to parse:', finalUrl);
        return { ok: false, reason: 'fetch-failed' };
      }
      // Classify on the PATHNAME only (finalUrl is already host-validated above, so
      // this parse cannot throw). Matching the full href would let a query/hash like
      // "?x=/article/123" or "#/login" flip the classification — and in the article
      // case steer off-target HTML into the parse below.
      const finalPath = new URL(finalUrl).pathname;
      if (!/\/article\/\d+/.test(finalPath)) {
        // On X but off the article path. A logged-in user hitting a non-article tweet
        // lands on /status/<id> (a genuine "no article"); a logged-out user is bounced
        // to a login/flow page. Distinguish the auth case so the importers can warn
        // ("check you're logged in") instead of reporting "not an article".
        if (/^\/(?:login|logout|account|i\/flow)\b/.test(finalPath)) {
          return { ok: false, reason: 'fetch-failed' };
        }
        return { ok: false, reason: 'not-article' };
      }

      const html = await webview.executeJavaScript(
        'document.documentElement.outerHTML'
      ) as string;
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, 'text/html');
      const defuddle = new Defuddle(doc, { url, markdown: true });
      const result = await defuddle.parseAsync();
      if (result && result.content) {
        const title = (result as { title?: unknown }).title;
        return { ok: true, markdown: result.content, title: typeof title === 'string' ? title : '' };
      }
      return { ok: false, reason: 'fetch-failed' };
    } catch (err) {
      console.error('fetchArticleByHiddenWebview error:', err);
      return { ok: false, reason: 'fetch-failed' };
    } finally {
      container.detach();
    }
  }

  private async maybeShowWhatsNew() {
    const current = this.manifest.version;
    const last = this.settings.lastShownVersion;
    const isExistingUser = this.importedIds.size > 0;

    this.settings.lastShownVersion = current;
    await this.saveSettings();

    // No-op reload: same version we already showed for.
    if (last === current) return;

    // Fresh install (no prior version, no imported bookmarks) — stay quiet.
    if (!last && !isExistingUser) return;

    // Existing user with no recorded version (upgrading from a release that
    // predates this feature): show the full window from the earliest entry.
    const from = last ?? '0.0.0';

    const changelog = parseChangelog(changelogText);
    const body = notesSince(changelog, from, current);
    if (!body) return;

    new WhatsNewModal(this.app, this, body).open();
  }

  async activateView() {
    const { workspace } = this.app;

    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];

    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({ type: VIEW_TYPE, active: true });
        leaf = rightLeaf;
      }
    }

    if (leaf) {
      await workspace.revealLeaf(leaf);
    }
  }

  getFileName(tweet: Tweet): string {
    return this.buildFileNameInDir(this.settings.defaultFolder, tweet.id, tweet.name, tweet.text);
  }

  private buildFileNameInDir(dir: string, id: string, author: string, titleRaw: string): string {
    const tweetDate = id && /^\d+$/.test(id)
      ? new Date(Number((BigInt(id) >> BigInt(22)) + BigInt(1288834974657)))
      : new Date();
    const month = String(tweetDate.getMonth() + 1).padStart(2, '0');
    const day = String(tweetDate.getDate()).padStart(2, '0');
    const year = tweetDate.getFullYear();
    const date = `${year}-${month}-${day}`;

    const sanitizedAuthor = (author || 'Unknown').replace(/[\\/:"*?<>|]/g, '').trim();
    let title = (titleRaw || 'Bookmark').split('\n')[0].substring(0, 40);
    title = title.replace(/[\\/:"*?<>|]/g, '').trim();
    if (!title) title = 'Bookmark';

    const base = `${date}-${sanitizedAuthor}-${title}.md`;
    return dir ? `${dir}/${base}` : base;
  }

  isTweetImported(tweet: Tweet): boolean {
    if (this.importedIds.has(tweet.id)) return true;
    // Fallback: check file paths for bookmarks imported before the ID set existed
    const oldFileName = `x-bookmarks/Tweet-${tweet.id}.md`;
    const newFileName = this.getFileName(tweet);
    return (
      !!this.app.vault.getAbstractFileByPath(oldFileName) ||
      !!this.app.vault.getAbstractFileByPath(newFileName)
    );
  }

  async saveBookmarksToVault(bookmarks: Tweet[]) {
    const targetFolder = this.settings.defaultFolder;
    const folder = this.app.vault.getAbstractFileByPath(targetFolder);
    if (!(folder instanceof TFolder)) {
      await this.app.vault.createFolder(targetFolder);
    }

    let count = 0;
    const newArticleNotes: { file: TFile; tweet: Tweet }[] = [];
    for (const tweet of bookmarks) {
      const fileName = this.getFileName(tweet);
      const fileExists = this.app.vault.getAbstractFileByPath(fileName);

      if (!fileExists) {
        const content = this.formatTweet(tweet);
        const created = await this.app.vault.create(fileName, content);
        count++;
        // Queue native X long-form articles for optional body import below.
        if (tweet.article && created instanceof TFile) {
          newArticleNotes.push({ file: created, tweet });
        }
      }
      this.importedIds.add(tweet.id);
    }
    this.settings.lastSyncAt = new Date().toISOString();
    await this.saveSettings();
    new Notice(`Successfully saved ${count} new bookmarks!`);

    if (this.settings.importArticleBodiesOnSync && newArticleNotes.length > 0) {
      await this.importArticleBodiesForNotes(newArticleNotes);
    }
  }

  // Opt-in (Settings → "Import article bodies during sync"): after a sync,
  // fetch full bodies for newly imported tweets that are native X long-form
  // articles. Serial by design (each fetch opens a hidden webview) with
  // per-item error isolation so one failure never aborts the batch.
  private async importArticleBodiesForNotes(notes: { file: TFile; tweet: Tweet }[]) {
    const total = notes.length;
    let added = 0, skipped = 0, notArticle = 0, failed = 0;
    for (let i = 0; i < total; i++) {
      const { file, tweet } = notes[i];
      new Notice(`Importing article bodies… (${i + 1}/${total})`);
      try {
        // Use the host-validated article URL from the card (not the unvalidated tweet.url).
        const status = await this.appendArticleToNote(file, tweet.article?.url ?? tweet.url, { silent: true, idHint: tweet.id, authorHint: tweet.name });
        if (status === 'added') added++;
        else if (status === 'skipped') skipped++;
        else if (status === 'not-article') notArticle++;
        else failed++;
      } catch (err) {
        failed++;
        console.error('article body import failed during sync:', err);
      }
    }
    // Report the full breakdown so queued work that resolved to a non-article or
    // failed (e.g. a logged-out X session) is never silently dropped behind a
    // falsely reassuring "Imported 0 article bodies."
    const extra: string[] = [];
    if (notArticle > 0) extra.push(`${notArticle} not articles`);
    if (failed > 0) extra.push(`${failed} failed (check you're logged in to X)`);
    new Notice(`Imported ${added} article ${added === 1 ? 'body' : 'bodies'}${extra.length ? ` — ${extra.join(', ')}` : ''}.`);
  }

  // User-triggered backfill: scan every bookmark note in the configured folder and
  // import the full body for any that points at a native X Article and doesn't have
  // one yet. Uses `article_url` (the canonical /i/article/ URL) when present, else the
  // tweet `url`. Serial, with progress, and self-skipping of non-articles. Runs in the
  // user's logged-in webview (the only context that can fetch X article bodies).
  async backfillArticleBodies() {
    if (this.backfilling) {
      new Notice('Backfill already running.');
      return;
    }
    // Target only this plugin's bookmark notes (frontmatter `id`) that carry a known
    // X *article* URL (`article_url`), located by signature rather than by the
    // configured Default folder (users move notes). Requiring article_url avoids
    // opening a hidden webview for every plain-tweet bookmark. Direct articles that
    // lack article_url are handled by the per-note "Import X article body" command.
    const candidates: { file: TFile; sourceUrl: string }[] = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm || fm.id == null) continue;
      const sourceUrl = typeof fm.article_url === 'string' ? fm.article_url : '';
      if (X_URL_PATTERN.test(sourceUrl)) candidates.push({ file, sourceUrl });
    }
    if (candidates.length === 0) {
      new Notice('No bookmark notes with an X article URL found to backfill.');
      return;
    }
    this.backfilling = true;
    new Notice(`Backfilling article bodies across ${candidates.length} note(s)… this can take a few minutes.`);
    let added = 0, skipped = 0, notArticle = 0, failed = 0;
    try {
      for (let i = 0; i < candidates.length; i++) {
        const { file, sourceUrl } = candidates[i];
        new Notice(`Article bodies… (${i + 1}/${candidates.length})`);
        try {
          const status = await this.appendArticleToNote(file, sourceUrl, { silent: true });
          if (status === 'added') added++;
          else if (status === 'skipped') skipped++;
          else if (status === 'not-article') notArticle++;
          else failed++;
        } catch (err) {
          failed++;
          console.error('backfill article body failed:', err);
        }
      }
    } finally {
      this.backfilling = false;
    }
    new Notice(`Backfill done: ${added} imported, ${skipped} already had one, ${notArticle} not articles${failed ? `, ${failed} failed` : ''}.`);
  }

  formatTweet(tweet: Tweet) {
    const date = new Date().toISOString().split('T')[0];
    const safeId = `"${tweet.id}"`;
    const safeAuthor = `"${(tweet.name || '').replace(/"/g, '\\"')}"`;
    const safeUsername = `"${(tweet.username || '').replace(/"/g, '\\"')}"`;
    const safeUrl = `"${tweet.url}"`;
    const articleUrlLine = tweet.article
      ? `\narticle_url: "${tweet.article.url.replace(/"/g, '\\"')}"`
      : '';

    let articleSection = '';
    if (tweet.article) {
      const parts: string[] = ['\n\n## Linked article\n'];
      if (tweet.article.title) parts.push(`\n**${tweet.article.title}**\n`);
      if (tweet.article.excerpt) parts.push(`\n${tweet.article.excerpt}\n`);
      parts.push(`\n[Read full article](${tweet.article.url})`);
      articleSection = parts.join('');
    }

    const imagesSection = tweet.images && tweet.images.length > 0
      ? '\n\n' + tweet.images.map(u => `![](${u})`).join('\n')
      : '';

    return `---
id: ${safeId}
author: ${safeAuthor}
username: ${safeUsername}
scraped_date: ${date}
url: ${safeUrl}${articleUrlLine}
tags: [${this.settings.defaultTags.join(', ')}]
---

# Tweet by ${tweet.name} (${tweet.username})

${tweet.text}${imagesSection}${articleSection}

[View on X](${tweet.url}) | [Open in Obsidian Webview](obsidian://x-bookmarks?url=${encodeURIComponent(tweet.url)})
`;
  }
}
