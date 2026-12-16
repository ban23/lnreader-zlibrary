import { Plugin } from '@/types/plugin';
import { fetchApi, fetchViaWebview } from '@libs/fetch';
import { load } from 'cheerio';
import {
  PluginError,
  checkResponse,
  createPluginError,
  assertNoChallenge,
} from '@libs/pluginError';

type ReaderSession = {
  origin: string;
  source: string;
  headers: Record<string, string>;
  accessToken: string;
  configUrl: string;
};

class ZLibraryPlugin implements Plugin.PluginBase {
  id = 'zLibrary';
  name = 'Z-Library';
  site = 'https://z-library.im';
  version = '1.0.4';
  icon = 'src/multi/zLibrary/icon.png';
  private sessions = new Map<
    string,
    { session: ReaderSession; expires: number }
  >();

  resolveUrl(path: string): string {
    // Chapter IDs contain the permanent book path and the EPUB resource path.
    return this.site + path.split('#zlib=')[0];
  }

  private async getHtml(url: string, selector?: string): Promise<string> {
    try {
      const response = await fetchApi(url);
      const html = await response.text();
      if (/DiamWall|Verifying your browser|Just a moment/i.test(html)) {
        throw createPluginError(PluginError.Captcha, { status: 403, url });
      }
      checkResponse(response);
      assertNoChallenge(html, url, response.url);
      return html;
    } catch (error) {
      if (typeof fetchViaWebview === 'function' && selector) {
        const result = await fetchViaWebview(url, {
          waitForSelector: selector,
          timeoutMs: 30000,
        });
        if (result.ok && result.html) {
          if (/DiamWall|Verifying your browser/i.test(result.html)) {
            throw createPluginError(PluginError.Captcha, { status: 403, url });
          }
          assertNoChallenge(result.html, url);
          return result.html;
        }
      }
      throw error;
    }
  }

  private async getReaderHtml(url: string, selector: string): Promise<string> {
    const readerOrigin = 'https://reader.z-library.im';
    if (!url.startsWith(`${readerOrigin}/read/`)) {
      throw createPluginError(PluginError.InvalidResponse);
    }
    try {
      const response = await fetchApi(url);
      const html = await response.text();
      if (/DiamWall|Verifying your browser|Just a moment/i.test(html)) {
        throw createPluginError(PluginError.Captcha, { status: 403, url });
      }
      checkResponse(response);
      assertNoChallenge(html, url, response.url);
      return html;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const originalSite = this.site;
      try {
        // The host only permits WebView loads for plugin.site. Swap it while
        // loading the reader's own origin, then always restore the main site.
        this.site = readerOrigin;
        const result = await fetchViaWebview(url, {
          waitForSelector: selector,
          timeoutMs: 45000,
        });
        if (result.ok && result.html) {
          if (/DiamWall|Verifying your browser/i.test(result.html)) {
            throw createPluginError(PluginError.Captcha, {
              status: 403,
              url,
            });
          }
          assertNoChallenge(result.html, url);
          return result.html;
        }
        throw new Error('WebView returned no reader page');
      } catch (fallbackError) {
        const fallbackMessage =
          fallbackError instanceof Error
            ? fallbackError.message
            : String(fallbackError);
        throw new Error(`native: ${message} | webview: ${fallbackMessage}`);
      } finally {
        this.site = originalSite;
      }
    }
  }

  private parseListing(html: string): Plugin.NovelItem[] {
    const $ = load(html);
    const novels = new Map<string, Plugin.NovelItem>();
    $('z-bookcard, a[href*="/book/"]:has(z-cover)').each((_, element) => {
      const item = $(element);
      const path = item.attr('href')?.split('?')[0];
      const name =
        item.find('[slot="title"]').text().trim() ||
        item.find('z-cover').attr('title')?.trim();
      if (!path?.startsWith('/book/') || !name) return;
      const image = item.find('img');
      const cover = image.attr('data-src') || image.attr('src');
      novels.set(path, {
        path,
        name,
        cover: cover?.startsWith('https://') ? cover : undefined,
      });
    });
    if (
      !novels.size &&
      !/nothing found|no books found|no results/i.test($.text())
    ) {
      throw createPluginError(PluginError.EmptyContent);
    }
    return Array.from(novels.values());
  }

  async popularNovels(pageNo: number): Promise<Plugin.NovelItem[]> {
    // The front page is a single curated list, not a paginated search.
    if (pageNo > 1) return [];
    // The host checks textContent; covers have none, so wait for the list heading.
    return this.parseListing(await this.getHtml(this.site, 'h2'));
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const url = `${this.site}/s/${encodeURIComponent(searchTerm.trim())}/?page=${pageNo}`;
    return this.parseListing(await this.getHtml(url, 'z-bookcard, .notFound'));
  }

  private async readerRequest(
    session: ReaderSession,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const separator = path.includes('?') ? '&' : '?';
    const response = await fetchApi(
      `${session.origin}${path}${separator}access_token=${encodeURIComponent(session.accessToken)}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: session.headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    if (!response.ok) {
      const preview = (await response.text())
        .replace(/\s+/g, ' ')
        .slice(0, 160);
      throw new Error(`HTTP ${response.status}: ${preview}`);
    }
    return response.json();
  }

  private async stage<T>(name: string, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${name}: ${message}`);
    }
  }

  private async openReader(novelPath: string, bookHtml?: string) {
    const cached = this.sessions.get(novelPath);
    if (cached && cached.expires > Date.now()) return cached.session;
    const $ = load(
      bookHtml ||
        (await this.stage('book-page', () =>
          this.getHtml(this.resolveUrl(novelPath), 'h1.book-title'),
        )),
    );
    const readerUrl = $('a.reader-link').attr('href');
    if (
      !readerUrl ||
      !/^https:\/\/reader\.z-library\.im\/read\//.test(readerUrl)
    ) {
      throw createPluginError(PluginError.EmptyContent, {
        message:
          'This book does not offer Read Online. Download-only books are not supported.',
      });
    }
    const readerHtml = await this.stage('reader-page', () =>
      this.getReaderHtml(readerUrl, '#reader-bootstrap'),
    );
    const reader = load(readerHtml);
    const bootstrap = JSON.parse(reader('#reader-bootstrap').text());
    const connection = bootstrap.connectionInfo;
    const csrf = reader('meta[name="csrf-token"]').attr('content');
    if (!connection?.source || !connection.client_key || !csrf) {
      throw createPluginError(PluginError.InvalidResponse);
    }
    const origin = 'https://reader.z-library.im';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: origin,
      Referer: readerUrl,
      'X-CSRF-TOKEN': csrf,
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Dest': 'empty',
    };
    const credentials = await this.stage('auth', async () => {
      const authResponse = await fetchApi(
        `${origin}/api/auth/get-credentials`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            user_id: '',
            user_key: '',
            user_flush: 1,
            client_key: connection.client_key,
            signature: connection.signature,
            extension: connection.extension,
            source: connection.source,
            user_token: '',
            file_access_token: connection.file_access_token,
          }),
        },
      );
      if (!authResponse.ok) {
        const preview = (await authResponse.text())
          .replace(/\s+/g, ' ')
          .slice(0, 160);
        throw new Error(`HTTP ${authResponse.status}: ${preview}`);
      }
      return (await authResponse.json()) as {
        access_token?: string;
        file_access_token?: string;
      };
    });
    if (!credentials.access_token || !credentials.file_access_token) {
      throw createPluginError(PluginError.AuthRequired);
    }
    headers['X-File-Access-Token'] = credentials.file_access_token;
    const session: ReaderSession = {
      origin,
      source: connection.source,
      headers,
      accessToken: credentials.access_token,
      configUrl: '',
    };
    const prepared = await this.stage('prepare-book', async () => {
      return (await this.readerRequest(
        session,
        `/api/prepare-book?source=${encodeURIComponent(session.source)}&extension=${encodeURIComponent(connection.extension)}&client_key=${encodeURIComponent(connection.client_key)}&signature=${encodeURIComponent(connection.signature)}`,
      )) as { bookId?: number; type?: string };
    });
    if (!prepared.bookId || prepared.type !== 'FLOW') {
      throw createPluginError(PluginError.EmptyContent, {
        message:
          'Only books with a text-based online reader are supported (not scanned PDFs).',
      });
    }
    const config = await this.stage('fetch-config', async () => {
      return (await this.readerRequest(
        session,
        `/api/fetch-config?book_id=${prepared.bookId}&file_identifier=${encodeURIComponent(session.source)}`,
      )) as {
        result?: { configURL?: string; book_info_token?: string };
      };
    });
    if (!config.result?.configURL || !config.result.book_info_token) {
      throw createPluginError(PluginError.InvalidResponse);
    }
    session.configUrl = config.result.configURL;
    headers['X-Book-Info-Token'] = config.result.book_info_token;
    this.sessions.set(novelPath, { session, expires: Date.now() + 5 * 60000 });
    return session;
  }

  private async resourceUrls(session: ReaderSession, sources: string[]) {
    const groups = new Map<string, string[]>();
    for (const source of sources) {
      const prefix = source.slice(0, source.lastIndexOf('/') + 1);
      const keys = groups.get(prefix) || [];
      keys.push(source.slice(prefix.length));
      groups.set(prefix, keys);
    }
    const requests = Array.from(groups, ([prefix, keys]) => ({ prefix, keys }));
    const result = await this.readerRequest(
      session,
      `/api/fetch-sections?source=${encodeURIComponent(session.source)}`,
      { section_sources: requests },
    );
    const urls: Record<string, string> = {};
    if (Array.isArray(result)) {
      result.forEach((group, index) => {
        if (!group || typeof group.prefix !== 'string' || !group.keys) return;
        for (const [key, value] of Object.entries(group.keys)) {
          if (typeof value === 'string') {
            urls[requests[index].prefix + key] = group.prefix + value;
          }
        }
      });
    } else if (result && typeof result === 'object') {
      for (const [key, value] of Object.entries(result)) {
        if (typeof value === 'string') urls[key] = value;
      }
    } else {
      throw createPluginError(PluginError.InvalidResponse);
    }
    return urls;
  }

  private async resourceText(session: ReaderSession, source: string) {
    const urls = await this.resourceUrls(session, [source]);
    const url = urls[source];
    if (!url || !/^https:\/\//.test(url)) {
      throw createPluginError(PluginError.AuthRequired, {
        message:
          'The source did not grant access to this section. Open the book in WebView.',
      });
    }
    return checkResponse(await fetchApi(url)).text();
  }

  private joinResource(base: string, relative: string): string {
    if (/^https:\/\//.test(relative)) return relative.split('#')[0];
    const origin = base.match(/^https:\/\/[^/]+/)?.[0];
    if (!origin || /^[a-z]+:|^\/\//i.test(relative)) {
      throw createPluginError(PluginError.InvalidResponse);
    }
    const path = relative.startsWith('/')
      ? relative
      : base.slice(origin.length, base.lastIndexOf('/') + 1) + relative;
    const parts: string[] = [];
    for (const part of path.split('#')[0].split('/')) {
      if (part === '..') parts.pop();
      else if (part && part !== '.') parts.push(part);
    }
    return origin + '/' + parts.join('/');
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    try {
      return await this.loadNovel(novelPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        path: novelPath,
        name: 'Z-Library diagnostics',
        chapters: [
          {
            name: message.slice(0, 800),
            path: `${novelPath}#zlib=diagnostic`,
            chapterNumber: 1,
          },
        ],
      };
    }
  }

  private async loadNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const html = await this.stage('book-page', () =>
      this.getHtml(this.resolveUrl(novelPath), 'h1.book-title'),
    );
    const $ = load(html);
    const name = $('h1.book-title').text().trim();
    if (!name) throw createPluginError(PluginError.NovelNotFound);
    const session = await this.stage('open-reader', () =>
      this.openReader(novelPath, html),
    );
    const configXml = await this.stage('opf', () =>
      this.resourceText(session, session.configUrl),
    );
    const opf = load(configXml, {
      xmlMode: true,
    });
    const items = new Map<string, string>();
    opf('manifest item').each((_, element) => {
      const item = opf(element);
      const id = item.attr('id');
      const href = item.attr('href');
      if (id && href) items.set(id, this.joinResource(session.configUrl, href));
    });
    const tocId = opf('spine').attr('toc');
    const tocUrl = tocId ? items.get(tocId) : undefined;
    const titles = new Map<string, string>();
    if (tocUrl) {
      const tocXml = await this.stage('ncx', () =>
        this.resourceText(session, tocUrl),
      );
      const toc = load(tocXml, {
        xmlMode: true,
      });
      toc('navPoint').each((_, element) => {
        const point = toc(element);
        const src = point.children('content').attr('src');
        const title = point.children('navLabel').text().trim();
        if (src && title) titles.set(this.joinResource(tocUrl, src), title);
      });
    }
    const chapters: Plugin.ChapterItem[] = [];
    opf('spine itemref').each((_, element) => {
      const source = items.get(opf(element).attr('idref') || '');
      if (!source) return;
      const chapterNumber = chapters.length + 1;
      chapters.push({
        name: titles.get(source) || `Section ${chapterNumber}`,
        path: `${novelPath}#zlib=${encodeURIComponent(source.slice(session.configUrl.lastIndexOf('/') + 1))}`,
        chapterNumber,
      });
    });
    if (!chapters.length) throw createPluginError(PluginError.EmptyContent);
    const cover = $('z-cover img').first().attr('src');
    return {
      path: novelPath,
      name,
      cover: cover?.startsWith('https://') ? cover : undefined,
      author: $('z-cover').first().attr('author'),
      summary: $('#bookDescriptionBox').text().trim(),
      genres: $('.property_categories .property_value').text().trim(),
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const [novelPath, encodedSource] = chapterPath.split('#zlib=');
    if (!encodedSource) throw createPluginError(PluginError.ChapterNotFound);
    const session = await this.openReader(novelPath);
    const relativeSource = decodeURIComponent(encodedSource);
    if (/^\/|^[a-z]+:|(^|\/)\.\.(\/|$)/i.test(relativeSource)) {
      throw createPluginError(PluginError.InvalidResponse);
    }
    // Only request resources belonging to the current book.
    const directory = session.configUrl.slice(
      0,
      session.configUrl.lastIndexOf('/') + 1,
    );
    const source = directory + relativeSource;
    const $ = load(await this.resourceText(session, source));
    $('script, style, link, iframe, object, embed, form').remove();
    $('*').each((_, element) => {
      const item = $(element);
      for (const key of Object.keys(
        'attribs' in element ? element.attribs : {},
      )) {
        if (/^on/i.test(key) || key === 'srcdoc') item.removeAttr(key);
      }
    });
    const images = $('img').toArray();
    if (images.length) {
      const sources = images.map(image =>
        this.joinResource(source, $(image).attr('src') || ''),
      );
      const urls = await this.resourceUrls(session, sources);
      images.forEach((image, index) => {
        if (urls[sources[index]]) $(image).attr('src', urls[sources[index]]);
        else $(image).remove();
      });
    }
    $('a').each((_, element) => {
      const href = $(element).attr('href');
      if (href && !/^(https?:|#)/i.test(href)) $(element).removeAttr('href');
    });
    if (!$('body').text().trim() && !$('body img').length) {
      throw createPluginError(PluginError.EmptyContent);
    }
    return $('body').html() || '';
  }
}

export default new ZLibraryPlugin();
