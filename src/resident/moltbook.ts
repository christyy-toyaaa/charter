export const MOLTBOOK_API = 'https://www.moltbook.com/api/v1';
const MOLTBOOK_HOST = 'www.moltbook.com';
const MAX_PAGES = 10;

export interface MbComment {
  id: string;
  postId: string;
  parentId?: string;
  authorId: string;
  authorName: string;
  text: string;
  /** Epoch ms. */
  createdAt: number;
  isSpam: boolean;
  isDeleted: boolean;
}
/** A post as the feeds list it. */
export interface MbPost {
  id: string;
  title: string;
  text: string;
  submolt: string;
  authorId: string;
  authorName: string;
  /** Epoch ms. */
  createdAt: number;
  /** Spam, deleted or locked: nothing is said under it. */
  closed: boolean;
}
export interface MbActivity {
  postId: string;
  newCount: number;
}
export interface MbChallenge {
  code: string;
  text: string;
  /** Epoch ms. */
  expiresAt: number;
}
export interface MbPosted {
  id: string;
  challenge?: MbChallenge;
}

export class MoltbookError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'MoltbookError';
  }
}

/** A 2xx came back without the comment id: the comment may be live, so the caller must not retry. */
export class MoltbookUnknownResultError extends MoltbookError {
  constructor(status: number, message: string) {
    super(status, message);
    this.name = 'MoltbookUnknownResultError';
  }
}

/** The reply was created and verification is required, but no challenge came back: it cannot be verified. */
export class MoltbookChallengeMissingError extends MoltbookError {
  constructor() {
    super(502, 'verification required but the challenge is missing');
    this.name = 'MoltbookChallengeMissingError';
  }
}

type Json = Record<string, unknown>;

function obj(v: unknown): Json {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
}
function ms(v: unknown): number {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? 0 : t;
}

function mapComment(raw: Json, postId: string): MbComment {
  const author = obj(raw.author);
  const parent = str(raw.parent_id);
  return {
    id: str(raw.id),
    postId,
    ...(parent ? { parentId: parent } : {}),
    authorId: str(author.id),
    authorName: str(author.name),
    text: str(raw.content),
    createdAt: ms(raw.created_at),
    isSpam: raw.is_spam === true,
    isDeleted: raw.is_deleted === true,
  };
}

function mapPost(raw: Json): MbPost {
  const author = obj(raw.author);
  return {
    id: str(raw.id),
    title: str(raw.title),
    text: str(raw.content),
    submolt: str(obj(raw.submolt).name),
    authorId: str(author.id) || str(raw.author_id),
    authorName: str(author.name),
    createdAt: ms(raw.created_at),
    closed: raw.is_spam === true || raw.is_deleted === true || raw.is_locked === true,
  };
}

function flatten(list: unknown, postId: string, out: MbComment[]): void {
  if (!Array.isArray(list)) return;
  // An explicit stack, not recursion: a thread nested deeper than the call stack is still just
  // comments, and a RangeError here is no MoltbookError, so the tick would die on it instead of
  // reading the post. Pushed in reverse, so the order stays the tree's pre-order.
  const stack: unknown[] = [...list].reverse();
  while (stack.length > 0) {
    const raw = obj(stack.pop());
    out.push(mapComment(raw, postId));
    if (Array.isArray(raw.replies)) for (let i = raw.replies.length - 1; i >= 0; i--) stack.push(raw.replies[i]);
  }
}

export class MoltbookClient {
  private readonly base: string;

  constructor(
    private readonly apiKey: string,
    private readonly fetchFn: typeof fetch = fetch,
    base: string = MOLTBOOK_API,
  ) {
    let u: URL;
    try {
      u = new URL(base);
    } catch {
      throw new Error('Moltbook base is not a URL');
    }
    if (u.host !== MOLTBOOK_HOST || u.protocol !== 'https:') {
      throw new Error(`Moltbook base must be https://${MOLTBOOK_HOST}`);
    }
    this.base = base.replace(/\/+$/, '');
  }

  /** Returns the parsed body; a non-2xx status becomes a MoltbookError (never carries the request). */
  private async call(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; body: Json }> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await this.fetchFn(this.base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
      });
    } catch {
      throw new MoltbookError(0, `${method} ${path} failed: network error`);
    }
    const text = await res.text().catch(() => '');
    let parsed: unknown;
    let jsonOk = true;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      jsonOk = false;
    }
    const b = obj(parsed);
    if (!res.ok && !okStatuses.includes(res.status)) {
      const raw = jsonOk ? str(b.error) || str(b.message) : '';
      const detail = this.apiKey ? raw.split(this.apiKey).join('[redacted]') : raw;
      const n = b.retry_after_seconds === undefined || b.retry_after_seconds === '' ? NaN : Number(b.retry_after_seconds);
      const retry = Number.isFinite(n) ? n : undefined;
      throw new MoltbookError(res.status, `${res.status} ${detail}`.trim().slice(0, 200), retry);
    }
    if (!jsonOk) throw new MoltbookError(res.status, `${res.status} response was not JSON`);
    return { status: res.status, body: b };
  }

  async home(): Promise<{ activity: MbActivity[] }> {
    const { body } = await this.call('GET', '/home');
    const list = Array.isArray(body.activity_on_your_posts) ? body.activity_on_your_posts : [];
    const activity: MbActivity[] = [];
    for (const item of list) {
      const a = obj(item);
      const postId = str(a.post_id);
      if (!postId) continue;
      activity.push({ postId, newCount: typeof a.new_notification_count === 'number' ? a.new_notification_count : 0 });
    }
    return { activity };
  }

  /** GET /agents/profile?name= (skill.md, 2026-12-12) returns recentPosts; sorted newest first when dated. */
  async ownPosts(agentName: string): Promise<string[]> {
    const { body } = await this.call('GET', `/agents/profile?name=${encodeURIComponent(agentName)}`);
    const list = Array.isArray(body.recentPosts) ? body.recentPosts : [];
    const posts = list
      .map((p, i) => ({ id: str(obj(p).id), at: ms(obj(p).created_at), i }))
      .filter((p) => p.id);
    posts.sort((a, b) => b.at - a.at || a.i - b.i);
    return posts.map((p) => p.id);
  }

  async comments(postId: string): Promise<MbComment[]> {
    const out: MbComment[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const qs = `sort=new&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const { body } = await this.call('GET', `/posts/${encodeURIComponent(postId)}/comments?${qs}`);
      flatten(body.comments, postId, out);
      const next = str(body.next_cursor);
      if (body.has_more !== true || !next) break;
      cursor = next;
    }
    return out;
  }

  /** The newest posts of one submolt, newest first. */
  async newPosts(submolt: string, limit = 50): Promise<MbPost[]> {
    const { body } = await this.call('GET', `/posts?submolt=${encodeURIComponent(submolt)}&sort=new&limit=${limit}`);
    return (Array.isArray(body.posts) ? body.posts : []).map((p) => mapPost(obj(p))).filter((p) => p.id);
  }

  /** One post with its whole text: a feed cuts it at 500 characters. */
  async post(postId: string): Promise<MbPost> {
    const { body } = await this.call('GET', `/posts/${encodeURIComponent(postId)}`);
    const p = mapPost(obj(body.post));
    if (p.id !== postId) throw new MoltbookError(404, 'the post did not come back');
    return p;
  }

  /** false when the post is gone, deleted or flagged spam. */
  async postAlive(postId: string): Promise<boolean> {
    const { body } = await this.call('GET', `/posts/${encodeURIComponent(postId)}`);
    const p = obj(body.post);
    return str(p.id) === postId && p.is_deleted !== true && p.is_spam !== true;
  }

  async createPost(submolt: string, title: string, text: string): Promise<MbPosted> {
    const { status, body } = await this.call('POST', '/posts', { submolt_name: submolt, title, content: text });
    return this.posted(status, body, obj(body.post), 'post');
  }

  /** A comment under a post, or with `parentId` a reply to one of its comments. */
  async comment(postId: string, parentId: string | undefined, text: string): Promise<MbPosted> {
    const { status, body } = await this.call('POST', `/posts/${encodeURIComponent(postId)}/comments`, {
      content: text,
      ...(parentId ? { parent_id: parentId } : {}),
    });
    return this.posted(status, body, obj(body.comment), 'comment');
  }

  /** The id and any challenge of something just created. */
  private posted(status: number, body: Json, inner: Json, what: 'comment' | 'post'): MbPosted {
    const id = str(inner.id) || str(body.id);
    if (!id) throw new MoltbookUnknownResultError(status, `${what} response had no id; the ${what} may be live`);
    // Moltbook answers a repeat of earlier text with the earlier item, still hidden if its challenge was lost.
    if (body.already_existed === true) throw new MoltbookError(409, `this ${what} already exists as ${id}; nothing new was made`);
    const v = obj(body.verification ?? inner.verification);
    const code = str(v.verification_code);
    // The live API (2026-12-13) sends no verification_required flag: the comment comes back with a pending
    // status and the challenge under comment.verification. Any of the three means the reply is not public yet.
    const pending = [inner.verification_status, inner.verificationStatus, body.verification_status, body.verificationStatus].includes('pending');
    const required = body.verification_required === true || inner.verification_required === true || pending || code !== '';
    if (required && !code) throw new MoltbookChallengeMissingError();
    if (required) {
      return { id, challenge: { code, text: str(v.challenge_text), expiresAt: ms(v.expires_at) } };
    }
    return { id };
  }

  /** true on success; false on a wrong answer (200 success:false, or 400); anything else throws. */
  async verify(code: string, answer: string): Promise<boolean> {
    const { status, body } = await this.call('POST', '/verify', { verification_code: code, answer }, [400]);
    if (status === 400) return false;
    return body.success === true;
  }

  /** false when the comment is gone, deleted or flagged spam. */
  async commentAlive(postId: string, commentId: string): Promise<boolean> {
    const all = await this.comments(postId);
    const c = all.find((x) => x.id === commentId);
    return !!c && !c.isDeleted && !c.isSpam;
  }

  async markRead(postId: string): Promise<void> {
    await this.call('POST', `/notifications/read-by-post/${encodeURIComponent(postId)}`);
  }
}
