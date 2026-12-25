import { describe, expect, it, vi } from "vitest";
import { run } from "../../ledgr-plugin/skills/holdings-discussion/discussion.mjs";

const env = { ASSETFEED_API_KEY: "test-key" };

/** Seven consecutive UTC days ending on `end`, oldest first. */
function week(end: string) {
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(`${end}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - (6 - i));
    return d.toISOString().slice(0, 10);
  });
}

function dayBeforeYesterday() {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 2);
  return d.toISOString().slice(0, 10);
}

const series = (dates: string[], values: (number | null)[]) =>
  dates.map((date, i) => ({ date, value: values[i] }));

const ok = (data: unknown) => Response.json({ success: true, data });

const fail = (status: number, message: string) =>
  Response.json({ success: false, error: { message } }, { status });

type Handler = (endpoint: string, params: URLSearchParams) => Response;

function api(handler: Handler) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
    return handler(url.pathname.split("/").pop()!, url.searchParams);
  });
}

function chart(dates: string[], mentions: (number | null)[], index: (number | null)[]): Handler {
  return (_endpoint, params) =>
    ok({
      asset: { identifier: params.get("identifier"), name: "Example Asset" },
      series: series(dates, params.get("kind") === "mentions" ? mentions : index),
    });
}

describe("holdings discussion", () => {
  it("compares the latest day that arrived with the earlier days of a 7-day window", async () => {
    const dates = week(dayBeforeYesterday());
    const fetch = api((endpoint, params) => {
      if (endpoint === "search_cryptos") return ok([{ symbol: "BTC", name: "Example Asset" }]);
      return chart(dates, [100, 100, 100, 100, 100, 100, 250], [40, 40, 40, 40, 40, 40, 70])(
        endpoint,
        params,
      );
    });

    const report = await run(["BTC:crypto"], { env, fetch });

    expect(report.holdings).toEqual([
      {
        ticker: "BTC",
        class: "crypto",
        name: "Example Asset",
        basis: "all days",
        mentions: {
          date: dates[6],
          value: 250,
          usual: 100,
          ratio: 2.5,
          comparedDays: 6,
          status: "above_usual",
        },
        sentiment: { date: dates[6], value: 70, earlierAverage: 40, comparedDays: 6 },
      },
    ]);
    const chartCalls = fetch.mock.calls.map(([u]) => new URL(String(u))).filter((u) => u.pathname.endsWith("get_chart_data"));
    expect(chartCalls.map((u) => [u.searchParams.get("identifier"), u.searchParams.get("days")])).toEqual([
      ["BTC", "7"],
      ["BTC", "7"],
    ]);
  });

  it("asks for no chart when the search has no coin with that ticker", async () => {
    const fetch = api(() => ok([{ symbol: "WBTC", name: "Wrapped Bitcoin" }]));

    const report = await run(["BTC:crypto"], { env, fetch });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(report.holdings).toEqual([]);
    expect(report.skipped).toEqual([{ ticker: "BTC", reason: "no data for this ticker" }]);
  });

  // 2026-03-02 is a Monday, so these windows end on every day of the week.
  const ends = ["02", "03", "04", "05", "06", "07", "08"].map((d) => `2026-03-${d}`);
  const isWeekend = (date: string) => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());

  it.each(ends)("does not turn the weekend drop into a signal for a window ending %s", async (end) => {
    const dates = week(end);
    const quiet = dates.map((date) => (isWeekend(date) ? 200 : 1000));
    const fetch = api(chart(dates, quiet, dates.map(() => 50)));

    const [holding] = (await run(["AAPL:stock"], { env, fetch })).holdings;

    expect(holding.basis).toBe("weekdays");
    expect(isWeekend(holding.mentions.date)).toBe(false);
    expect(holding.mentions).toMatchObject({ value: 1000, usual: 1000, status: "not_above_usual", comparedDays: 4 });
  });

  it("leaves null days out instead of reading them as zero", async () => {
    const dates = week("2026-03-06");
    const fetch = api(chart(dates, [50, 50, null, 50, 50, 50, 50], [60, 60, 60, null, 60, 60, null]));

    const [holding] = (await run(["AAPL:stock"], { env, fetch })).holdings;

    // This window starts on a Saturday, so the weekdays are indexes 2 to 6.
    expect(holding.sentiment).toEqual({ date: dates[5], value: 60, earlierAverage: 60, comparedDays: 2 });
    expect(holding.mentions).toMatchObject({ date: dates[6], value: 50, usual: 50, comparedDays: 3 });
  });

  it("says there is nothing to report on sentiment when every day is null", async () => {
    const dates = week("2026-03-06");
    const fetch = api(chart(dates, dates.map(() => 40), dates.map(() => null)));

    const [holding] = (await run(["AAPL:stock"], { env, fetch })).holdings;

    expect(holding.sentiment).toBeNull();
  });

  it("does not compare when there are too few mentions", async () => {
    const dates = week("2026-03-06");
    const fetch = api(chart(dates, [1, 1, 1, 1, 1, 1, 6], dates.map(() => null)));

    const [holding] = (await run(["TINY:stock"], { env, fetch })).holdings;

    expect(holding.mentions.status).toBe("too_few_to_compare");
    expect(holding.mentions.ratio).toBeNull();
  });

  it("tries an untyped ticker as a stock and then as an ETF, and skips what is not covered", async () => {
    const dates = week("2026-03-06");
    const fetch = api((endpoint, params) =>
      params.get("class") === "stock"
        ? fail(422, "No data for this asset")
        : chart(dates, dates.map(() => 20), dates.map(() => 50))(endpoint, params),
    );

    const report = await run(["IBIT:other", "CUR:USD:cash", "VFIAX:mutual_fund", "-:stock"], { env, fetch });

    expect(report.holdings.map((h) => [h.ticker, h.class])).toEqual([["IBIT", "etf"]]);
    expect(report.skipped.map((s) => s.ticker)).toEqual(["CUR:USD", "VFIAX", "-"]);
  });

  it("looks up at most five holdings and names the rest", async () => {
    const dates = week("2026-03-06");
    const fetch = api(chart(dates, dates.map(() => 20), dates.map(() => 50)));

    const report = await run(["A:stock", "B:stock", "C:stock", "D:stock", "E:stock", "F:stock", "A:stock"], {
      env,
      fetch,
    });

    expect(report.holdings.map((h) => h.ticker)).toEqual(["A", "B", "C", "D", "E"]);
    expect(report.skipped).toEqual([{ ticker: "F", reason: "over the limit of 5 holdings per run" }]);
  });

  // Statuses and codes as the API returns them.
  it.each([
    [401, "invalid_api_key", "AssetFeed did not accept the key (HTTP 401). Check ASSETFEED_API_KEY."],
    [
      403,
      "tier_restricted",
      "AssetFeed: this key does not include that many days, use 7 or fewer (HTTP 403). Change ASSETFEED_DAYS.",
    ],
    [429, "credits_exhausted", "AssetFeed: this key has no requests left for now (HTTP 429). Try again later."],
    [429, "insufficient_credits", "AssetFeed: this key has no requests left for now (HTTP 429). Try again later."],
    [429, "rate_limited", "AssetFeed: this key has no requests left for now (HTTP 429). Try again later."],
  ])("stops at the first %i %s answer and says what happened", async (status, code, expected) => {
    const fetch = api(() => Response.json({ success: false, error: { code, message: "server text" } }, { status }));

    const report = await run(["AAPL:stock", "MSFT:stock"], { env, fetch });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(report.holdings).toEqual([]);
    expect(report.error).toBe(expected);
    expect(report.skipped).toEqual([
      { ticker: "AAPL", reason: "not looked up" },
      { ticker: "MSFT", reason: "not looked up" },
    ]);
  });

  it("asks for the window set in ASSETFEED_DAYS", async () => {
    const dates = week("2026-03-06");
    const fetch = api(chart(dates, dates.map(() => 20), dates.map(() => 50)));

    await run(["AAPL:stock"], { env: { ...env, ASSETFEED_DAYS: "30" }, fetch });

    expect(fetch.mock.calls.map(([u]) => new URL(String(u)).searchParams.get("days"))).toEqual(["30", "30"]);
  });

  it("refuses a window the API does not have, before any request", async () => {
    const fetch = api(() => ok([]));

    await expect(run(["AAPL:stock"], { env: { ...env, ASSETFEED_DAYS: "10" }, fetch })).rejects.toThrow(
      "ASSETFEED_DAYS must be one of",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("makes no request without a key", async () => {
    const fetch = api(() => ok([]));

    await expect(run(["AAPL:stock"], { env: {}, fetch })).rejects.toThrow("ASSETFEED_API_KEY");
    expect(fetch).not.toHaveBeenCalled();
  });
});
