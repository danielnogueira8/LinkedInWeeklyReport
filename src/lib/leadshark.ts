import { extractPostIds, handleFromPostUrl, postedAtFromIds, profileHandle } from "@/lib/linkedin";

// REST API reference: https://apex.leadshark.io/docs/api
// GET /api/v1/posts sends { items, pagination: { cursor, has_more } }; each item has
// metrics: { impressions, reactions, comments, reposts } and an author whose linkedin_id is
// the public handle. Metrics are matched by name pattern, so the MCP's `engagement` object
// and Unipile-style *_counter fields read the same way.
const DEFAULT_BASE_URL = "https://apex.leadshark.io";

const POSTS_PAGE_SIZE = 100;
// The page size LeadShark's MCP allows; used if it refuses POSTS_PAGE_SIZE.
const SAFE_PAGE_SIZE = 20;
const MAX_POST_PAGES = 10;
const AUTOMATIONS_PAGE_SIZE = 50;
const MAX_AUTOMATION_PAGES = 20;

export type LeadSharkPost = {
  id: string;
  url: string;
  text: string;
  postedAt: Date | null;
  impressions: number;
  reactions: number;
  comments: number;
  reposts: number;
  automationId: string | null;
  /** Who wrote it, from the post's author or its link (the original author, on a repost). */
  author: PostAuthor | null;
  /** A repost of someone else's post, when LeadShark flags it. */
  isRepost: boolean;
  /** False when none of the four metrics were present on the post at all. */
  hasEngagement: boolean;
  /** The post's field names, kept only when no metrics were recognised (for the report warning). */
  fieldNames?: string[];
};

export type PostAuthor = { handle: string; name: string; photo?: string };

export type LeadSharkAutomation = {
  id: string;
  postUrl: string;
  postIds: string[];
  running: boolean;
  firstDms: number;
  followUps: number;
};

export class LeadSharkError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** The creator whose key was in use, on joint reports. */
    readonly creator?: string,
    /** On a 429, how long LeadShark asked us to wait, when it said. */
    readonly retryAfterSeconds?: number,
    /** LeadShark's own error code, like "plan_required". */
    readonly code?: string,
  ) {
    super(creator ? `${message} (${creator})` : message);
    this.name = "LeadSharkError";
  }

  get isAuthError() {
    return this.status === 401 || this.status === 403;
  }

  /** The key works, but the account's plan doesn't include this (lead pages need Pro+ or Apex). */
  get isPlanGated() {
    return this.status === 403 && this.code === "plan_required";
  }

  /** Over LeadShark's limits: 250 requests an hour per key, 100 a minute, 6,000 a day. */
  get isRateLimited() {
    return this.status === 429;
  }
}

/** How long a 429 says to wait: the Retry-After header (seconds or a date), or a retry_after field. */
export function retryAfterSeconds(header: string | null, body: unknown, now = Date.now()): number | undefined {
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds;
    const at = Date.parse(header);
    if (!Number.isNaN(at)) return Math.max(0, Math.ceil((at - now) / 1000));
  }
  const fields = isObject(body) ? [body, body.details].filter(isObject) : [];
  for (const field of fields) {
    const seconds = numeric(field.retry_after ?? field.retryAfter ?? field.retry_after_seconds);
    if (seconds !== null) return seconds;
  }
  return undefined;
}

type Json = Record<string, unknown>;

function baseUrl() {
  return process.env.LEADSHARK_API_URL || DEFAULT_BASE_URL;
}

async function request(
  apiKey: string,
  path: string,
  params: Record<string, string | number | undefined> = {},
  body?: Json,
  timeoutMs = 30_000,
) {
  const url = new URL(path, baseUrl());
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: {
        "x-api-key": apiKey,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new LeadSharkError(`Could not reach LeadShark (${(err as Error).message})`, null);
  }

  const raw = await res.text();
  let data: unknown = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    // Non-JSON error pages fall through to the status check below.
  }

  if (!res.ok) {
    const detail = isObject(data) ? (data.error ?? data.message) : null;
    const wait = res.status === 429 ? retryAfterSeconds(res.headers.get("retry-after"), data) : undefined;
    const message =
      res.status === 401 || res.status === 403
        ? "LeadShark rejected the API key"
        : res.status === 429
          ? `LeadShark's rate limit is used up for this key (it allows 250 requests an hour). Try again ${
              wait === undefined ? "in a few minutes" : `in ${Math.max(1, Math.ceil(wait / 60))} min`
            }`
          : `LeadShark returned ${res.status}${typeof detail === "string" ? `: ${detail}` : ""}`;
    const code = isObject(data) && typeof data.code === "string" ? data.code : undefined;
    throw new LeadSharkError(message, res.status, undefined, wait, code);
  }
  return data;
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

/** A count that may arrive as a number, numeric string, or { total } / { count }. */
function numeric(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim())) return Number(value);
  if (isObject(value)) return numeric(value.total) ?? numeric(value.count);
  return null;
}

function count(...candidates: unknown[]): number {
  for (const value of candidates) {
    const n = numeric(value);
    if (n !== null) return n;
  }
  return 0;
}

// Where post metrics may be nested, checked before the post's top level.
const METRIC_CONTAINERS = ["engagement", "stats", "metrics", "counts", "social_counts", "analytics"];

// impressions_counter (Unipile), impressions (MCP), num_impressions, view_count, ...
const METRIC_PATTERNS = {
  impressions: /^(num_|total_)?(impression|view)s?(_count|_counter|_total)?$/i,
  reactions: /^(num_|total_)?(reaction|like)s?(_count|_counter|_total)?$/i,
  comments: /^(num_|total_)?comments?(_count|_counter|_total)?$/i,
  reposts: /^(num_|total_)?(repost|reshare|share)s?(_count|_counter|_total)?$/i,
};

function findMetric(raw: Json, pattern: RegExp): number | null {
  const sources = [...METRIC_CONTAINERS.map((key) => raw[key]).filter(isObject), raw];
  for (const source of sources) {
    for (const [key, value] of Object.entries(source)) {
      if (!pattern.test(key)) continue;
      const n = numeric(value);
      if (n !== null) return n;
    }
  }
  return null;
}

function fieldNames(raw: Json): string[] {
  return Object.entries(raw).flatMap(([key, value]) =>
    isObject(value) ? [key, ...Object.keys(value).map((child) => `${key}.${child}`)] : [key],
  );
}

/** LinkedIn share links carry tracking (utm_*, rcm with a member id); the bare URL works the same. */
export function cleanPostUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)linkedin\.com$/i.test(parsed.hostname)) return url;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

function firstArray(data: unknown, keys: string[]): unknown[] {
  if (Array.isArray(data)) return data;
  if (!isObject(data)) return [];
  for (const key of keys) {
    const value = data[key];
    if (Array.isArray(value)) return value;
    if (isObject(value)) {
      const nested = firstArray(value, keys);
      if (nested.length) return nested;
    }
  }
  return [];
}

function parseDate(value: unknown): Date | null {
  if (typeof value === "number") {
    const date = new Date(value < 1e12 ? value * 1000 : value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

// LinkedIn member ids (ACoAA...) can stand in for a profile slug; they aren't comparable to URLs.
const MEMBER_ID = /^acoa[\w-]{20,}$/i;

function postAuthor(raw: Json, url: string): PostAuthor | null {
  const author = isObject(raw.author) ? raw.author : {};
  const name = str(author.name).trim();
  // The REST API sends the handle as linkedin_id; other shapes call it public_identifier.
  const given = str(author.public_identifier ?? author.publicIdentifier ?? author.linkedin_id)
    .trim()
    .toLowerCase();
  const field = given && !MEMBER_ID.test(given) ? given : null;
  // The link names whoever wrote the content, even when the API leaves the author out. On a
  // repost the author field can be the reposter, so the link wins, and their name and photo
  // only count when the two agree.
  const fromUrl = handleFromPostUrl(url);
  const handle = fromUrl ?? field;
  if (!handle) return null;
  if (fromUrl && field !== fromUrl) return { handle, name: "" };
  const photo = str(author.profile_picture_url);
  return { handle, name, ...(/^https:\/\//.test(photo) ? { photo } : {}) };
}

export function normalizePost(raw: unknown): LeadSharkPost | null {
  if (!isObject(raw)) return null;
  const id = str(raw.post_id ?? raw.social_id ?? raw.urn ?? raw.id);
  const url = cleanPostUrl(str(raw.share_url ?? raw.post_url ?? raw.url));
  if (!id && !url) return null;

  // The id-embedded timestamp is LinkedIn's own; API date fields are a fallback.
  const postedAt =
    postedAtFromIds(id, url) ??
    parseDate(raw.posted_at ?? raw.parsed_datetime ?? raw.published_at ?? raw.postedAt ?? raw.created_at);

  const metrics = {
    impressions: findMetric(raw, METRIC_PATTERNS.impressions),
    reactions: findMetric(raw, METRIC_PATTERNS.reactions),
    comments: findMetric(raw, METRIC_PATTERNS.comments),
    reposts: findMetric(raw, METRIC_PATTERNS.reposts),
  };
  const hasEngagement = Object.values(metrics).some((value) => value !== null);

  return {
    id: id || url,
    url: url || (id.startsWith("urn:li:") ? `https://www.linkedin.com/feed/update/${id}/` : ""),
    text: str(raw.full_text ?? raw.text ?? raw.text_preview ?? raw.commentary),
    postedAt,
    impressions: metrics.impressions ?? 0,
    reactions: metrics.reactions ?? 0,
    comments: metrics.comments ?? 0,
    reposts: metrics.reposts ?? 0,
    automationId: str(raw.automation_id) || null,
    author: postAuthor(raw, url),
    isRepost: raw.is_repost === true || isObject(raw.reposted_by),
    hasEngagement,
    ...(hasEngagement ? {} : { fieldNames: fieldNames(raw) }),
  };
}

export function normalizeAutomation(raw: unknown): LeadSharkAutomation | null {
  if (!isObject(raw)) return null;
  const id = str(raw.id);
  if (!id) return null;
  const stats = isObject(raw.stats) ? raw.stats : {};
  const postUrl = str(raw.post_url);
  const status = str(raw.status).toLowerCase();
  return {
    id,
    postUrl,
    postIds: extractPostIds(postUrl, str(raw.post_id), str(raw.post_urn)),
    running: raw.active === true || status === "running",
    firstDms: count(stats.total_dms_sent, stats.dms_sent),
    followUps: count(stats.total_follow_ups_sent, stats.follow_ups_sent),
  };
}

function postsIn(data: unknown): LeadSharkPost[] {
  return firstArray(data, ["items", "posts", "data"])
    .map(normalizePost)
    .filter((post): post is LeadSharkPost => post !== null);
}

type Creator = { name: string; linkedinUrl: string };

function writtenBy(author: PostAuthor, creator: Creator) {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  return (
    author.handle === profileHandle(creator.linkedinUrl) || (author.name !== "" && same(author.name, creator.name))
  );
}

/**
 * The creator's own posts. A creator's feed also carries their reposts of other people's
 * posts (often their co-creator's, on a joint report), which aren't theirs to count.
 */
export function isOwnPost(post: LeadSharkPost, creator: Creator) {
  return !post.isRepost && (!post.author || writtenBy(post.author, creator));
}

/** Whose posts these are: the most common author among them, when LeadShark names one. */
export function feedOwner(posts: LeadSharkPost[]): PostAuthor | null {
  const counts = new Map<string, { author: PostAuthor; posts: number }>();
  for (const { author, isRepost } of posts) {
    if (author && !isRepost) {
      counts.set(author.handle, { author, posts: (counts.get(author.handle)?.posts ?? 0) + 1 });
    }
  }
  return [...counts.values()].sort((a, b) => b.posts - a.posts)[0]?.author ?? null;
}

/**
 * Whose key this really is, when none of its posts are the creator's: a key copied from
 * someone else's account. Null when any post is theirs, or LeadShark doesn't say.
 */
export function otherKeyOwner(posts: LeadSharkPost[], creator: Creator): PostAuthor | null {
  if (!profileHandle(creator.linkedinUrl)) return null;
  const authors = posts.flatMap((post) => (post.author && !post.isRepost ? [post.author] : []));
  if (authors.length === 0 || authors.some((author) => writtenBy(author, creator))) return null;
  return feedOwner(posts);
}

/** Checks an API key before it's saved, returning a page of the posts it reads. */
export async function verifyApiKey(apiKey: string): Promise<LeadSharkPost[]> {
  return postsIn(await request(apiKey, "/api/v1/posts", { limit: SAFE_PAGE_SIZE }));
}

export type PostsResult = {
  posts: LeadSharkPost[];
  /** False when LeadShark stopped returning posts before reaching `since`. */
  complete: boolean;
  /** The oldest publish date among the posts we did get. */
  oldest: Date | null;
  /** The last response's top-level fields, to identify LeadShark's real pagination when it stops early. */
  responseFields: string[];
  /** The fields on the first post LeadShark sent, to see what it says about authors and reposts. */
  postFields: string[];
  pages: number;
  pageSize: number;
};

/** The parameters for the next page, from whichever pagination style the response uses. */
function nextPage(
  data: unknown,
  current: Record<string, string | number>,
  page: number,
): Record<string, string | number> | null {
  if (!isObject(data)) return null;
  const containers = [data, data.pagination, data.paging, data.meta].filter(isObject);
  for (const container of containers) {
    // LeadShark's REST envelope: pagination.cursor, sent back as ?cursor= (page and offset are ignored).
    const cursor = str(
      container.next_cursor ??
        container.nextCursor ??
        container.next_page_token ??
        container.nextPageToken ??
        container.cursor,
    );
    if (cursor && cursor !== current.cursor) return { cursor };
  }
  const hasMore = containers.some(
    (container) =>
      container.has_more === true ||
      container.hasMore === true ||
      (typeof container.total_pages === "number" && page < container.total_pages),
  );
  return hasMore ? { page: page + 1 } : null;
}

/**
 * The key owner's feed, paging back until their own posts (per `isOwn`) pass `since`.
 * Reposts don't count for that: a repost's date is the original post's, which can be old.
 */
export async function listPostsSince(
  apiKey: string,
  since: Date,
  isOwn: (post: LeadSharkPost) => boolean = (post) => !post.isRepost,
): Promise<PostsResult> {
  const posts = new Map<string, LeadSharkPost>();
  let limit = POSTS_PAGE_SIZE;
  let params: Record<string, string | number> = {};
  let responseFields: string[] = [];
  let postFields: string[] = [];
  let pages = 0;

  const result = (complete: boolean): PostsResult => {
    const dates = [...posts.values()].flatMap((post) =>
      post.postedAt && isOwn(post) ? [post.postedAt.getTime()] : [],
    );
    return {
      posts: [...posts.values()],
      complete,
      oldest: dates.length ? new Date(Math.min(...dates)) : null,
      responseFields,
      postFields,
      pages,
      pageSize: limit,
    };
  };

  for (let page = 1; page <= MAX_POST_PAGES; page++) {
    let data: unknown;
    try {
      data = await request(apiKey, "/api/v1/posts", { limit, ...params });
    } catch (err) {
      // LeadShark refused the bigger page: retry at the size its MCP uses.
      if (err instanceof LeadSharkError && err.status === 400 && limit !== SAFE_PAGE_SIZE) {
        limit = SAFE_PAGE_SIZE;
        page--;
        continue;
      }
      throw err;
    }
    pages++;
    responseFields = isObject(data) ? Object.keys(data) : [];
    const first = firstArray(data, ["items", "posts", "data"])[0];
    if (!postFields.length && isObject(first)) postFields = fieldNames(first);
    const batch = postsIn(data);

    const before = posts.size;
    // A repost comes back with its original's post_id (and 0 impressions), so it must never
    // replace the creator's own copy of the post.
    for (const post of batch) {
      if (!post.isRepost || (posts.get(post.id)?.isRepost ?? true)) posts.set(post.id, post);
    }

    if (batch.some((post) => post.postedAt && post.postedAt < since && isOwn(post))) return result(true);
    // The same posts again: LeadShark ignored the paging parameter.
    if (posts.size === before) return result(false);
    // No way to ask for more. Even a short page may not be the end: LeadShark pages through
    // the whole activity feed and drops what isn't a post, so 20 asked can come back as 8.
    const next = nextPage(data, params, page);
    if (!next) return result(false);
    params = next;
  }
  return result(false);
}

export async function listAutomations(apiKey: string): Promise<LeadSharkAutomation[]> {
  const automations: LeadSharkAutomation[] = [];

  for (let page = 1; page <= MAX_AUTOMATION_PAGES; page++) {
    const data = await request(apiKey, "/api/automations", { page, limit: AUTOMATIONS_PAGE_SIZE });
    const batch = firstArray(data, ["automations", "items", "data"])
      .map(normalizeAutomation)
      .filter((automation): automation is LeadSharkAutomation => automation !== null);
    automations.push(...batch);

    const pagination = isObject(data) && isObject(data.pagination) ? data.pagination : null;
    const hasMore =
      pagination?.has_more === true || (typeof pagination?.total_pages === "number" && page < pagination.total_pages);
    if (!hasMore || batch.length === 0) break;
  }
  return automations;
}

// Comments come 100 to a page (the endpoint's default is 50), oldest LinkedIn order, top-level only.
const COMMENTS_PAGE_SIZE = 100;
// Scoring a batch reads every headline with a language model on LeadShark's side.
const ICP_TIMEOUT_MS = 90_000;
/** The most people LeadShark's ICP check takes in one call. */
export const ICP_BATCH_SIZE = 100;

export type PostComment = {
  id: string;
  /** The commenter's LinkedIn handle, lowercased. */
  personId: string;
  name: string;
  headline: string;
  profileUrl: string;
  networkDistance: string | null;
  isCompany: boolean;
  text: string;
  postedAt: Date;
};

export function normalizeComment(raw: unknown): PostComment | null {
  if (!isObject(raw)) return null;
  const commenter = isObject(raw.commenter) ? raw.commenter : isObject(raw.author) ? raw.author : {};
  const id = str(raw.comment_id ?? raw.id);
  const personId = str(commenter.linkedin_id ?? commenter.public_identifier)
    .trim()
    .toLowerCase();
  const postedAt = parseDate(raw.posted_at ?? raw.created_at) ?? postedAtFromIds(id);
  if (!id || !personId || !postedAt) return null;
  return {
    id,
    personId,
    name: str(commenter.name).trim(),
    headline: str(commenter.headline).trim(),
    profileUrl: str(commenter.profile_url) || `https://www.linkedin.com/in/${personId}`,
    networkDistance: str(commenter.network_distance) || null,
    isCompany: commenter.is_company === true,
    text: str(raw.text).trim(),
    postedAt,
  };
}

/** One page of a post's top-level comments, and the cursor for the next page (null at the end). */
export async function listComments(apiKey: string, postId: string, cursor: string | null) {
  const data = await request(apiKey, `/api/v1/posts/${encodeURIComponent(postId)}/comments`, {
    limit: COMMENTS_PAGE_SIZE,
    cursor: cursor ?? undefined,
  });
  const comments = firstArray(data, ["items", "comments", "data"])
    .map(normalizeComment)
    .filter((comment): comment is PostComment => comment !== null);
  const pagination = isObject(data) && isObject(data.pagination) ? data.pagination : {};
  const next = pagination.has_more === true ? str(pagination.cursor) || null : null;
  return { comments, next };
}

export type IcpPerson = { id: string; name: string; headline: string };
export type IcpScore = { id: string; fit: string; pct: number | null; confidence: number | null };

/**
 * LeadShark's ICP check: each person's name and headline read against `icp`, labelled fit,
 * adjacent, not or unreadable, with a 0-100 match and how readable the headline was.
 */
export async function scoreIcp(apiKey: string, people: IcpPerson[], icp: string): Promise<IcpScore[]> {
  const data = await request(apiKey, "/api/mcp/icp-fit", {}, { people, icp }, ICP_TIMEOUT_MS);
  return firstArray(data, ["people", "results", "items"]).flatMap((raw) => {
    if (!isObject(raw)) return [];
    const id = str(raw.id);
    const fit = str(raw.fit ?? raw.label).toLowerCase();
    return id && fit ? [{ id, fit, pct: numeric(raw.pct), confidence: numeric(raw.confidence) }] : [];
  });
}

// Captured emails. A lead page (GET /api/v1/pages) gates a resource behind an email form and
// /pages/:id/emails gives back everyone who filled it in, deduplicated. A leads.sh link can
// also ask for an email without a page; its captures are its email_capture events.
const LEAD_PAGES_PAGE_SIZE = 50;
const LINKS_PAGE_SIZE = 100;
const LINK_EVENTS_PAGE_SIZE = 100;
const MAX_CAPTURE_PAGES = 20;
// Pages and links are read a few at a time: there can be one link per lead-magnet post.
const CAPTURE_CONCURRENCY = 4;

export type CapturedEmail = {
  email: string;
  name: string;
  capturedAt: Date;
  /** The lead page's title, or the leads.sh link it came through. */
  source: string;
};

/** Every item of a paginated list endpoint (`{ <key>: [...], pagination: { total_pages } }`). */
async function listAllPages(apiKey: string, path: string, keys: string[], params: Record<string, string | number>) {
  const items: unknown[] = [];
  for (let page = 1; page <= MAX_CAPTURE_PAGES; page++) {
    const data = await request(apiKey, path, { ...params, page });
    const batch = firstArray(data, keys);
    items.push(...batch);
    const pagination = isObject(data) && isObject(data.pagination) ? data.pagination : null;
    const hasMore =
      pagination?.has_more === true || (typeof pagination?.total_pages === "number" && page < pagination.total_pages);
    if (!hasMore || batch.length === 0) break;
  }
  return items;
}

/** Runs `task` over `items`, a few at a time, keeping their order. */
async function inBatches<T, R>(items: T[], task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let at = 0; at < items.length; at += CAPTURE_CONCURRENCY) {
    results.push(...(await Promise.all(items.slice(at, at + CAPTURE_CONCURRENCY).map(task))));
  }
  return results;
}

export function normalizeCapturedEmail(raw: unknown, source: string): CapturedEmail | null {
  if (!isObject(raw)) return null;
  const lead = isObject(raw.lead) ? raw.lead : {};
  const email = str(raw.email ?? lead.email)
    .trim()
    .toLowerCase();
  const capturedAt = parseDate(raw.created_at ?? raw.captured_at ?? raw.createdAt ?? raw.timestamp);
  if (!email.includes("@") || !capturedAt) return null;
  return { email, name: str(raw.name ?? lead.name).trim(), capturedAt, source };
}

/**
 * What `read` returns, or `fallback` when there's nothing to read, like a page or link deleted
 * since it was listed. Anything else still throws, a plan without lead pages included, so the
 * report can say why its emails are missing.
 */
async function orIfMissing<T>(read: Promise<T>, fallback: T): Promise<T> {
  try {
    return await read;
  } catch (err) {
    if (
      err instanceof LeadSharkError &&
      !err.isPlanGated &&
      (err.status === 401 || err.status === 403 || err.status === 404)
    ) {
      return fallback;
    }
    throw err;
  }
}

/**
 * Emails the key owner captured since `since`, through their lead pages and email-gated
 * leads.sh links. Null when they have neither, so there's nothing to report.
 */
export async function listCapturedEmails(apiKey: string, since: Date): Promise<CapturedEmail[] | null> {
  const [pages, links] = await Promise.all([
    orIfMissing(listAllPages(apiKey, "/api/v1/pages", ["pages", "items", "data"], { limit: LEAD_PAGES_PAGE_SIZE }), []),
    orIfMissing(listAllPages(apiKey, "/api/v1/links", ["links", "items", "data"], { limit: LINKS_PAGE_SIZE }), []),
  ]);
  const leadPages = pages.filter(isObject).filter((page) => str(page.id));
  // A link with a page captures through that page, so its emails are already in the page's list.
  const gatedLinks = links
    .filter(isObject)
    .filter((link) => link.requires_email === true && !str(link.page_id) && str(link.slug));
  if (leadPages.length === 0 && gatedLinks.length === 0) return null;

  const fromPages = await inBatches(
    // Pages whose stats say nobody has signed up yet have nothing to fetch.
    leadPages.filter((page) => !isObject(page.stats) || numeric(page.stats.total) !== 0),
    async (page) => {
      const source = str(page.title ?? page.page_title).trim() || "Lead page";
      const data = await orIfMissing(request(apiKey, `/api/v1/pages/${encodeURIComponent(str(page.id))}/emails`), null);
      return firstArray(data, ["emails", "items", "data"]).map((raw) => normalizeCapturedEmail(raw, source));
    },
  );
  const fromLinks = await inBatches(gatedLinks, async (link) => {
    const source = str(link.url).replace(/^https?:\/\//, "") || `leads.sh/${str(link.slug)}`;
    const events = await orIfMissing(
      listAllPages(apiKey, `/api/v1/links/${encodeURIComponent(str(link.slug))}/events`, ["events", "items", "data"], {
        limit: LINK_EVENTS_PAGE_SIZE,
        event_type: "email_capture",
      }),
      [],
    );
    return events
      .filter((event) => !isObject(event) || !event.event_type || event.event_type === "email_capture")
      .map((raw) => normalizeCapturedEmail(raw, source));
  });
  return [...fromPages, ...fromLinks]
    .flat()
    .filter((captured): captured is CapturedEmail => captured !== null && captured.capturedAt >= since);
}

// Profile photos. The REST API has no "my profile" endpoint (/api/v1/me and the like are 404s)
// and enrich's documented answer has no photo, but every post carries its author's
// profile_picture_url. So the creator's own latest post gives theirs: a feed read, not a
// profile view. Creators with no recent post of their own can have a photo link pasted in.
/** The creator's LinkedIn photo URL, from their own recent posts, or null when none has one. */
export async function findProfilePicture(apiKey: string, profileUrl: string): Promise<string | null> {
  const handle = profileHandle(profileUrl);
  if (!handle) return null;
  const posts = postsIn(await request(apiKey, "/api/v1/posts", { limit: SAFE_PAGE_SIZE }));
  const own = posts.find((post) => !post.isRepost && post.author?.handle === handle && post.author.photo);
  return own?.author?.photo ?? null;
}
