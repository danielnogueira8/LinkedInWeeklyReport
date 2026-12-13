import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findProfilePicture,
  isOwnPost,
  LeadSharkError,
  listAutomations,
  listCapturedEmails,
  listComments,
  listPostsSince,
  normalizeComment,
  normalizePost,
  otherKeyOwner,
  retryAfterSeconds,
  scoreIcp,
  verifyApiKey,
} from "@/lib/leadshark";
import { extractPostIds, normalizeProfileUrl, timestampFromPostId } from "@/lib/linkedin";

function idAt(iso: string) {
  return (BigInt(Date.parse(iso)) << 22n).toString();
}

function post(iso: string) {
  return { post_id: `urn:li:activity:${idAt(iso)}`, share_url: "", engagement: { impressions: 1 } };
}

function mockFetch(pages: unknown[], status = 200) {
  const calls: URL[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL, init: RequestInit) => {
      calls.push(new URL(url));
      expect((init.headers as Record<string, string>)["x-api-key"]).toBe("key");
      const body = pages[Math.min(calls.length - 1, pages.length - 1)];
      return new Response(JSON.stringify(body), { status });
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("linkedin ids", () => {
  it("decodes the timestamp embedded in post ids", () => {
    expect(timestampFromPostId("7515336755005485056")?.toISOString()).toBe("2026-10-12T09:05:10.598Z");
    expect(timestampFromPostId("12345")).toBeNull();
  });

  it("finds ids in URNs and the different LinkedIn URL shapes", () => {
    expect(
      extractPostIds(
        "urn:li:activity:7516785192234024960",
        "https://www.linkedin.com/posts/a_b-share-7515336755005485056-Jtl3",
        "https://www.linkedin.com/feed/update/urn:li:ugcPost:7514237249639743489/",
      ),
    ).toEqual(["7516785192234024960", "7515336755005485056", "7514237249639743489"]);
  });

  it("normalizes profile URLs", () => {
    expect(normalizeProfileUrl("linkedin.com/in/alex-olim/")).toBe("https://www.linkedin.com/in/alex-olim");
    expect(normalizeProfileUrl("https://uk.linkedin.com/in/alex-olim?trk=x")).toBe(
      "https://www.linkedin.com/in/alex-olim",
    );
    expect(normalizeProfileUrl("https://www.linkedin.com/company/plutus")).toBeNull();
    expect(normalizeProfileUrl("https://example.com/in/alex")).toBeNull();
  });
});

describe("normalizePost", () => {
  it("reads the REST shape: metrics, and the author's handle, name and photo", () => {
    const photo = "https://media.licdn.com/dms/image/v2/C4D03/profile-displayphoto?e=1793836800&v=beta&t=x";
    const normalized = normalizePost({
      post_id: "urn:li:activity:7517158903458086912",
      share_url:
        "https://www.linkedin.com/posts/clare-thompson-51140ba5_in-november-2023-mars-agreed-to-buy-hotel-activity-7517158903458086912-t0bw?utm_source=social_share_send&utm_medium=member_desktop_web&rcm=ACoAABZOzR0BSfMcAKthreRFv80BDABBt42NAgI",
      text: "In November 2023 Mars agreed to buy Hotel Chocolat for £534m",
      posted_at: "2026-10-17T09:45:44.643Z",
      posted_at_label: "9h",
      is_repost: false,
      repost_of: null,
      author: {
        linkedin_id: "clare-thompson-51140ba5",
        member_urn: "urn:li:fsd_profile:ACoAABZOzR0BSfMcAKthreRFv80BDABBt42NAgI",
        name: "Clare Thompson",
        headline: "Accountant",
        profile_picture_url: photo,
        is_company: false,
      },
      metrics: { impressions: 1187, reactions: 0, comments: 0, reposts: 0 },
      attachments: [],
      mentions: [],
    });
    expect(normalized).toMatchObject({
      impressions: 1187,
      reactions: 0,
      comments: 0,
      reposts: 0,
      hasEngagement: true,
      isRepost: false,
      postedAt: new Date("2026-10-17T09:45:44.643Z"),
      url: "https://www.linkedin.com/posts/clare-thompson-51140ba5_in-november-2023-mars-agreed-to-buy-hotel-activity-7517158903458086912-t0bw",
      author: { handle: "clare-thompson-51140ba5", name: "Clare Thompson", photo },
    });
  });

  it("reads Unipile-style counters and strips tracking from the link", () => {
    const normalized = normalizePost({
      object: "Post",
      post_id: "urn:li:activity:7516785192234024960",
      social_id: "urn:li:activity:7516785192234024960",
      share_url:
        "https://www.linkedin.com/posts/daniel-h-n_we-checked-2204-top-posts-for-the-tells-activity-7516785192234024960-zc4X?utm_source=social_share_send&utm_medium=member_desktop_web&rcm=ACoAACFJ0F0BjEsJ1hNtrAZTqY26-iqNYZ0PxUU",
      date: "1d",
      parsed_datetime: "2026-10-16T09:00:44.944Z",
      text: "We checked 2,204 top posts for the tells that make writing sound like AI.",
      impressions_counter: 554,
      reaction_counter: 17,
      comment_counter: 36,
      repost_counter: 2,
      is_repost: false,
      author: { name: "Daniel Nogueira", public_identifier: "daniel-h-n" },
    });
    expect(normalized).toMatchObject({
      impressions: 554,
      reactions: 17,
      comments: 36,
      reposts: 2,
      hasEngagement: true,
      url: "https://www.linkedin.com/posts/daniel-h-n_we-checked-2204-top-posts-for-the-tells-activity-7516785192234024960-zc4X",
    });
  });

  it("says so when no metric fields are recognisable", () => {
    const normalized = normalizePost({
      post_id: "urn:li:activity:7516785192234024960",
      share_url: "https://www.linkedin.com/posts/x-activity-7516785192234024960-ab",
      insights: { seen_by: 12 },
    });
    expect(normalized).toMatchObject({ impressions: 0, hasEngagement: false });
    expect(normalized?.fieldNames).toEqual(["post_id", "share_url", "insights", "insights.seen_by"]);
  });

  it("reads the MCP shape", () => {
    const normalized = normalizePost({
      post_id: "urn:li:activity:7516785192234024960",
      post_url: "https://www.linkedin.com/posts/daniel-h-n_we-checked-activity-7516785192234024960-zc4X",
      full_text: "We checked 2,204 top posts",
      engagement: { impressions: 554, comments: 36, reactions: 17, reposts: 2 },
      automation_id: "33719a29",
    });
    expect(normalized).toMatchObject({
      impressions: 554,
      comments: 36,
      reactions: 17,
      reposts: 2,
      automationId: "33719a29",
      postedAt: new Date("2026-10-16T09:00:44.944Z"),
    });
  });

  it("falls back to aliases and API dates", () => {
    const normalized = normalizePost({
      id: "abc",
      url: "https://example.com/post",
      num_impressions: "120",
      num_likes: 4,
      num_comments: 2,
      num_shares: 1,
      posted_at: "2026-10-14T10:00:00Z",
    });
    expect(normalized).toMatchObject({ impressions: 120, reactions: 4, comments: 2, reposts: 1 });
    expect(normalized?.postedAt?.toISOString()).toBe("2026-10-14T10:00:00.000Z");
  });

  it("builds a URL from the URN when none is given", () => {
    expect(normalizePost({ post_id: "urn:li:activity:7516785192234024960" })?.url).toBe(
      "https://www.linkedin.com/feed/update/urn:li:activity:7516785192234024960/",
    );
  });
});

describe("listPostsSince", () => {
  it("pages until it passes the start of the period", async () => {
    const newer = Array.from({ length: 20 }, (_, i) =>
      post(`2026-10-${String(16 - (i % 5)).padStart(2, "0")}T0${i % 10}:00:00Z`),
    );
    const calls = mockFetch([
      { items: newer, next_cursor: "c1" },
      { items: [post("2026-10-08T10:00:00Z"), post("2026-10-01T10:00:00Z")], next_cursor: "c2" },
    ]);

    const result = await listPostsSince("key", new Date("2026-10-05T00:00:00Z"));
    expect(calls).toHaveLength(2);
    expect(calls[1].searchParams.get("cursor")).toBe("c1");
    expect(result.complete).toBe(true);
  });

  it("flags a feed that ran out before the period started", async () => {
    const full = Array.from({ length: 20 }, (_, i) => post(`2026-10-16T${String(i).padStart(2, "0")}:00:00Z`));
    mockFetch([{ items: full }]);
    const result = await listPostsSince("key", new Date("2026-10-05T00:00:00Z"));
    expect(result.complete).toBe(false);
  });

  it("turns 401s into an auth error", async () => {
    mockFetch([{ error: "Invalid API key" }], 401);
    const error = await listPostsSince("key", new Date()).catch((err) => err);
    expect(error).toBeInstanceOf(LeadSharkError);
    expect(error.isAuthError).toBe(true);
  });
});

describe("listPostsSince paging styles", () => {
  const recent = (count: number, day = 16) =>
    Array.from({ length: count }, (_, i) => post(`2026-10-${day}T${String(i % 24).padStart(2, "0")}:00:00Z`));

  it("follows pagination.cursor, the REST API's paging", async () => {
    const calls = mockFetch([
      { scope: "self", items: recent(20), pagination: { cursor: "eyJzdGFydCI6MjB9", has_more: true } },
      {
        scope: "self",
        items: [post("2026-10-01T10:00:00Z")],
        pagination: { cursor: "eyJzdGFydCI6NDB9", has_more: true },
      },
    ]);
    const result = await listPostsSince("key", new Date("2026-10-05T00:00:00Z"));
    expect(calls).toHaveLength(2);
    expect(calls[1].searchParams.get("cursor")).toBe("eyJzdGFydCI6MjB9");
    expect(calls[1].searchParams.has("page")).toBe(false);
    expect(result.complete).toBe(true);
  });

  it("stops when the cursor runs out", async () => {
    const calls = mockFetch([{ items: recent(10), pagination: { cursor: null, has_more: false } }]);
    expect((await listPostsSince("key", new Date("2026-10-05T00:00:00Z"))).complete).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("keeps the creator's own post when a repost of it comes with the same id", async () => {
    const own = { ...post("2026-10-16T09:30:00Z"), is_repost: false, engagement: { impressions: 4787 } };
    const repost = { ...own, is_repost: true, engagement: { impressions: 0 } };
    for (const items of [
      [repost, own],
      [own, repost],
    ]) {
      mockFetch([{ items: [...items, post("2026-10-01T10:00:00Z")] }]);
      const { posts } = await listPostsSince("key", new Date("2026-10-05T00:00:00Z"));
      expect(posts.find((p) => p.id === own.post_id)).toMatchObject({ isRepost: false, impressions: 4787 });
    }
  });

  it("follows page numbers when there's no cursor", async () => {
    const calls = mockFetch([
      { items: recent(20), pagination: { page: 1, has_more: true } },
      { items: [post("2026-10-01T10:00:00Z")], pagination: { page: 2, has_more: false } },
    ]);
    const result = await listPostsSince("key", new Date("2026-10-05T00:00:00Z"));
    expect(calls[1].searchParams.get("page")).toBe("2");
    expect(result.complete).toBe(true);
  });

  it("retries at 20 when the bigger page is refused", async () => {
    const calls: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        calls.push(new URL(url));
        const limit = new URL(url).searchParams.get("limit");
        return limit === "100"
          ? new Response(JSON.stringify({ error: "limit must be <= 20" }), { status: 400 })
          : new Response(JSON.stringify({ items: [post("2026-10-01T10:00:00Z")] }));
      }),
    );
    const result = await listPostsSince("key", new Date("2026-10-05T00:00:00Z"));
    expect(calls.map((url) => url.searchParams.get("limit"))).toEqual(["100", "20"]);
    expect(result.complete).toBe(true);
  });

  it("doesn't take a short page for the end of the feed", async () => {
    // LeadShark pages the whole activity feed and drops non-posts, so pages come back short.
    mockFetch([{ items: recent(8) }]);
    expect((await listPostsSince("key", new Date("2026-10-05T00:00:00Z"))).complete).toBe(false);
  });

  it("keeps paging past a repost of an older post", async () => {
    const repost = { ...post("2026-09-20T10:00:00Z"), is_repost: true };
    const calls = mockFetch([
      { items: [...recent(3), repost], next_cursor: "c1" },
      { items: [post("2026-10-01T10:00:00Z")] },
    ]);
    const result = await listPostsSince("key", new Date("2026-10-05T00:00:00Z"));
    expect(calls).toHaveLength(2);
    expect(result.complete).toBe(true);
  });

  it("reports how far back it got when it can't page further", async () => {
    mockFetch([{ items: recent(20, 12), total: 80 }]);
    const result = await listPostsSince("key", new Date("2026-10-05T00:00:00Z"));
    expect(result.complete).toBe(false);
    expect(result.oldest?.toISOString()).toBe("2026-10-12T00:00:00.000Z");
    expect(result.responseFields).toEqual(["items", "total"]);
  });

  it("stops when the paging parameter is ignored", async () => {
    mockFetch([{ items: recent(100), next_cursor: "same-page-again" }]);
    const result = await listPostsSince("key", new Date("2026-10-05T00:00:00Z"));
    expect(result.complete).toBe(false);
  });
});

describe("profile photos", () => {
  it("takes the creator's photo from their own latest post, not from a repost", async () => {
    const photo = (handle: string) => `https://media.licdn.com/dms/image/v2/${handle}/profile-displayphoto`;
    const item = (handle: string, extra = {}) => ({
      post_id: "urn:li:activity:7516785192234024960",
      share_url: `https://www.linkedin.com/posts/${handle}_a-post-activity-7516785192234024960-zc4X`,
      author: { linkedin_id: handle, name: handle, profile_picture_url: photo(handle) },
      ...extra,
    });
    // Damon's key: his own post, plus a repost of Clare's.
    const calls = mockFetch([{ items: [item("clare-thompson-51140ba5", { is_repost: true }), item("damonmillar")] }]);
    expect(await findProfilePicture("key", "https://www.linkedin.com/in/damonmillar")).toBe(photo("damonmillar"));
    expect(calls.map((url) => url.pathname)).toEqual(["/api/v1/posts"]);
    // Clare only shows up as a repost here, so this key has no photo of hers.
    expect(await findProfilePicture("key", "https://www.linkedin.com/in/clare-thompson-51140ba5")).toBeNull();
  });
});

describe("key owners", () => {
  const authored = (handle: string, name: string, extra = {}) => ({
    post_id: "urn:li:activity:7516785192234024960",
    author: { public_identifier: handle, name },
    ...extra,
  });

  const clare = { name: "Clare Thompson", linkedinUrl: "https://www.linkedin.com/in/clare-thompson-51140ba5" };
  const damon = { name: "Damon Millar", linkedinUrl: "https://www.linkedin.com/in/damonmillar" };
  const linked = (handle: string, extra = {}) => ({
    post_id: "urn:li:activity:7516785192234024960",
    share_url: `https://www.linkedin.com/posts/${handle}_some-post-activity-7516785192234024960-zc4X`,
    ...extra,
  });

  it("reads who wrote a post from its author, or else its link", () => {
    expect(normalizePost(authored("Clare-Thompson-51140ba5", "Clare Thompson"))?.author).toEqual({
      handle: "clare-thompson-51140ba5",
      name: "Clare Thompson",
    });
    // The MCP shape has no author, but the link names them.
    expect(normalizePost(linked("damonmillar"))?.author).toEqual({ handle: "damonmillar", name: "" });
    // A member id isn't a handle, and with no link there's nothing to compare.
    expect(normalizePost(authored("ACoAAAWtE78B6Hegj7EIoiN07oWE6W7gI95vjyk", "Damon"))?.author).toBeNull();
    expect(normalizePost(authored("damonmillar", "Damon Millar", { is_repost: true }))?.isRepost).toBe(true);
    // An unflagged repost whose author field is the reposter: the link names who wrote it.
    const repost = normalizePost(
      linked("damonmillar", { author: { public_identifier: "clare-thompson-51140ba5", name: "Clare Thompson" } }),
    );
    expect(repost?.author).toEqual({ handle: "damonmillar", name: "" });
    expect(isOwnPost(repost!, clare)).toBe(false);
  });

  it("counts only the creator's own posts, not reposts of their co-creator's", () => {
    const feed = [linked("clare-thompson-51140ba5"), linked("damonmillar"), linked("x", { is_repost: true })]
      .map(normalizePost)
      .filter((p) => p !== null);
    expect(feed.map((p) => isOwnPost(p, clare))).toEqual([true, false, false]);
    // Some of the posts are hers, so the key is hers.
    expect(otherKeyOwner(feed, clare)).toBeNull();
  });

  it("flags a key that reads someone else's posts", async () => {
    mockFetch([
      {
        items: [
          authored("damonmillar", "Damon Millar"),
          authored("someone-else", "Someone Else", { is_repost: true }),
          authored("damonmillar", "Damon Millar"),
        ],
      },
    ]);
    const posts = await verifyApiKey("key");
    expect(otherKeyOwner(posts, clare)).toEqual({ handle: "damonmillar", name: "Damon Millar" });
    expect(otherKeyOwner(posts, damon)).toBeNull();
    // A changed URL with the right person still passes on the name.
    expect(otherKeyOwner(posts, { ...damon, linkedinUrl: "https://www.linkedin.com/in/old" })).toBeNull();
    // Nothing to compare: no complaint.
    expect(otherKeyOwner([], clare)).toBeNull();
  });
});

describe("listAutomations", () => {
  it("follows pagination.has_more", async () => {
    const automation = (id: string) => ({ id, status: "Running", post_url: "", stats: { total_dms_sent: 1 } });
    const calls = mockFetch([
      { automations: [automation("a")], pagination: { page: 1, has_more: true } },
      { automations: [automation("b")], pagination: { page: 2, has_more: false } },
    ]);
    const result = await listAutomations("key");
    expect(result.map((a) => a.id)).toEqual(["a", "b"]);
    expect(calls.map((url) => url.searchParams.get("page"))).toEqual(["1", "2"]);
  });
});

describe("post comments", () => {
  // As GET /api/v1/posts/{post_id}/comments sends it.
  const raw = {
    comment_id: "7516882276496855040",
    text: "Review",
    posted_at: "2026-10-16T15:26:31.637Z",
    reactions_count: 0,
    replies_count: 2,
    commenter: {
      linkedin_id: "BSJWright",
      member_urn: "urn:li:fsd_profile:ACoAAAEGTjkBK7zeTOgY7-Vd09sdWu_IFdUoslg",
      name: "Brian Wright ACMA, CGMA",
      headline: "Helping businesses of all sizes achieve their goals",
      profile_url: "https://www.linkedin.com/in/bsjwright",
      profile_picture_url: null,
      network_distance: "DISTANCE_1",
      is_company: false,
    },
  };

  it("reads a comment and who wrote it", () => {
    expect(normalizeComment(raw)).toEqual({
      id: "7516882276496855040",
      personId: "bsjwright",
      name: "Brian Wright ACMA, CGMA",
      headline: "Helping businesses of all sizes achieve their goals",
      profileUrl: "https://www.linkedin.com/in/bsjwright",
      networkDistance: "DISTANCE_1",
      isCompany: false,
      text: "Review",
      postedAt: new Date("2026-10-16T15:26:31.637Z"),
    });
    // Nobody to list without a commenter.
    expect(normalizeComment({ ...raw, commenter: {} })).toBeNull();
  });

  it("asks for 100 a page and follows the cursor until has_more is false", async () => {
    const calls = mockFetch([
      { items: [raw], pagination: { cursor: "IjEwMCI=", has_more: true } },
      { items: [raw], pagination: { cursor: null, has_more: false } },
    ]);
    const first = await listComments("key", "urn:li:activity:7516792741000007680", null);
    expect(first.next).toBe("IjEwMCI=");
    expect(calls[0].pathname).toBe("/api/v1/posts/urn%3Ali%3Aactivity%3A7516792741000007680/comments");
    expect(calls[0].searchParams.get("limit")).toBe("100");
    expect(calls[0].searchParams.has("cursor")).toBe(false);

    const second = await listComments("key", "urn:li:activity:7516792741000007680", first.next);
    expect(calls[1].searchParams.get("cursor")).toBe("IjEwMCI=");
    expect(second).toMatchObject({ next: null, comments: [{ personId: "bsjwright" }] });
  });
});

describe("ICP scoring", () => {
  it("sends the people and the client's ICP, and reads back each label", async () => {
    let sent: { url: string; body: unknown } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL, init: RequestInit) => {
        sent = { url: new URL(url).pathname, body: JSON.parse(String(init.body)) };
        return new Response(
          JSON.stringify({
            icp: "UK accounting practice owners",
            icp_source: "override",
            people: [
              { id: "bsjwright", name: "Brian Wright", headline: "x", fit: "adjacent", pct: 37, confidence: 43 },
              { id: "odelia", name: "Odelia Z.", headline: "y", fit: "not", pct: 0, confidence: 100 },
            ],
            summary: { fit: 0, adjacent: 1, not: 1, unreadable: 0 },
          }),
        );
      }),
    );
    const people = [
      { id: "bsjwright", name: "Brian Wright", headline: "x" },
      { id: "odelia", name: "Odelia Z.", headline: "y" },
    ];
    expect(await scoreIcp("key", people, "UK accounting practice owners")).toEqual([
      { id: "bsjwright", fit: "adjacent", pct: 37, confidence: 43 },
      { id: "odelia", fit: "not", pct: 0, confidence: 100 },
    ]);
    expect(sent).toEqual({ url: "/api/mcp/icp-fit", body: { people, icp: "UK accounting practice owners" } });
  });
});

describe("rate limits", () => {
  it("reads how long a 429 says to wait", () => {
    const now = Date.parse("2026-10-20T21:00:00Z");
    expect(retryAfterSeconds("120", null, now)).toBe(120);
    expect(retryAfterSeconds("Tue, 20 Oct 2026 21:05:00 GMT", null, now)).toBe(300);
    expect(retryAfterSeconds(null, { error: "Rate limit exceeded", retry_after: 42 }, now)).toBe(42);
    expect(retryAfterSeconds(null, { details: { retryAfter: "60" } }, now)).toBe(60);
    expect(retryAfterSeconds(null, { error: "Rate limit exceeded" }, now)).toBeUndefined();
    expect(retryAfterSeconds("soon", null, now)).toBeUndefined();
  });

  it("marks a 429 as rate limited, with the wait and a message that says what happened", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "Rate limit exceeded" }), {
            status: 429,
            headers: { "retry-after": "600" },
          }),
      ),
    );
    const err = await listComments("key", "urn:li:activity:7516792741000007680", null).catch((error) => error);
    expect(err).toBeInstanceOf(LeadSharkError);
    expect(err).toMatchObject({ status: 429, isRateLimited: true, isAuthError: false, retryAfterSeconds: 600 });
    expect(err.message).toBe(
      "LeadShark's rate limit is used up for this key (it allows 250 requests an hour). Try again in 10 min",
    );

    mockFetch([{ error: "Rate limit exceeded" }], 429);
    const unsaid = await listComments("key", "urn:li:activity:7516792741000007680", null).catch((error) => error);
    expect(unsaid).toMatchObject({ isRateLimited: true, retryAfterSeconds: undefined });
    expect(unsaid.message).toContain("Try again in a few minutes");
  });
});

describe("captured emails", () => {
  /** Answers each path with its body, and anything else with a 404. */
  function route(bodies: Record<string, unknown>) {
    const calls: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        const at = new URL(url);
        calls.push(at);
        const body = bodies[at.pathname];
        return body === undefined
          ? new Response(JSON.stringify({ error: "Not found" }), { status: 404 })
          : new Response(JSON.stringify(body));
      }),
    );
    return calls;
  }
  const since = new Date("2026-12-06T21:00:00Z");
  const onePage = (total: number) => ({ page: 1, limit: 50, total, total_pages: 1 });

  it("reads the lead pages' emails and the email-gated links' captures since the start", async () => {
    const calls = route({
      // As GET /api/v1/pages documents it.
      "/api/v1/pages": {
        pages: [
          { id: "page-1", title: "Playbook (cover image)", status: "published", stats: { total: 33 } },
          { id: "page-empty", title: "Quiz", status: "draft", stats: { total: 0, fit: 0, maybe: 0, not: 0 } },
        ],
        pagination: onePage(2),
      },
      "/api/v1/pages/page-1/emails": {
        page: { id: "page-1" },
        total: 3,
        emails: [
          {
            email: "Ahmed.Fahmy@example.com",
            name: "ahmed fahmy",
            phone: null,
            country: "EG",
            source: "gate",
            created_at: "2026-12-13T10:00:00Z",
          },
          { email: "old@example.com", name: "Before the week", created_at: "2026-11-01T10:00:00Z" },
          { email: "", name: "No email", created_at: "2026-12-13T10:00:00Z" },
        ],
      },
      "/api/v1/links": {
        links: [
          // Captures through page-1, so they're in its list already.
          { slug: "icolc8mkg0pd", url: "https://leads.sh/l/icolc8mkg0pd", requires_email: true, page_id: "page-1" },
          { slug: "gated", url: "https://leads.sh/gated", requires_email: true, page_id: null },
          { slug: "open", url: "https://leads.sh/open", requires_email: false },
        ],
        pagination: onePage(3),
      },
      "/api/v1/links/gated/events": {
        slug: "gated",
        events: [
          {
            id: "e1",
            event_type: "email_capture",
            email: "marek@inaq.sk",
            name: "Marek Fisera",
            country: "SK",
            created_at: "2026-12-12T09:00:00Z",
          },
        ],
        pagination: onePage(1),
      },
    });
    expect(await listCapturedEmails("key", since)).toEqual([
      {
        email: "ahmed.fahmy@example.com",
        name: "ahmed fahmy",
        capturedAt: new Date("2026-12-13T10:00:00Z"),
        source: "Playbook (cover image)",
      },
      {
        email: "marek@inaq.sk",
        name: "Marek Fisera",
        capturedAt: new Date("2026-12-12T09:00:00Z"),
        source: "leads.sh/gated",
      },
    ]);
    // The empty page, the open link and the page's own link aren't read.
    expect(calls.map((url) => url.pathname).sort()).toEqual([
      "/api/v1/links",
      "/api/v1/links/gated/events",
      "/api/v1/pages",
      "/api/v1/pages/page-1/emails",
    ]);
    const events = calls.find((url) => url.pathname.endsWith("/events"))!;
    expect(Object.fromEntries(events.searchParams)).toEqual({ limit: "100", event_type: "email_capture", page: "1" });
  });

  it("is null for an account with nothing that captures emails, or a plain 403", async () => {
    route({
      "/api/v1/pages": { pages: [], pagination: onePage(0) },
      "/api/v1/links": { links: [{ slug: "open", requires_email: false }], pagination: onePage(1) },
    });
    expect(await listCapturedEmails("key", since)).toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 })),
    );
    expect(await listCapturedEmails("key", since)).toBeNull();
  });

  it("says when the account's plan doesn't include lead pages", async () => {
    // LeadShark's answer to a key whose account isn't on Pro+ or Apex.
    const planRequired = {
      error: "This API requires a LeadShark Pro+ or Apex subscription",
      details: { upgrade_url: "https://apex.leadshark.io/dashboard/settings" },
      code: "plan_required",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(planRequired), { status: 403 })),
    );
    await expect(listCapturedEmails("key", since)).rejects.toMatchObject({
      status: 403,
      code: "plan_required",
      isPlanGated: true,
    });
  });

  it("fails on anything else, so the report can say the emails are missing", async () => {
    mockFetch([{ error: "Rate limit exceeded" }], 429);
    await expect(listCapturedEmails("key", since)).rejects.toMatchObject({ isRateLimited: true });
  });
});
