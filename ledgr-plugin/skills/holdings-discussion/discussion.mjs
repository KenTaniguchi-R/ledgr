// Reports what is being said about a list of tickers, using the AssetFeed Market
// Data API.
// https://assetfeed.com/market-data/api?utm_source=github&utm_medium=pr&utm_campaign=integrations&utm_content=ledgr
// No dependencies, Node 18+.
//
//   ASSETFEED_API_KEY=... node discussion.mjs AAPL:stock BTC:crypto
//
// ASSETFEED_DAYS sets the history window (default 7). Longer windows work only
// if the key includes them.
//
// Each argument is TICKER:TYPE, with the type Ledgr's get_holdings returns.
// Only ticker symbols are sent to AssetFeed.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const BASE = "https://api.assetfeed.com/api/v2/";
const DEFAULT_DAYS = 7;
// The windows the API accepts.
const DAY_CHOICES = [3, 7, 14, 30, 90, 180, 365];
const MAX_HOLDINGS = 5;
const ABOVE_USUAL = 1.5;
const MIN_USUAL_MENTIONS = 10;
const MIN_COMPARED_DAYS = 3;

// SimpleFIN leaves most tickers as "other", so those are tried as both.
const CLASSES = { stock: ["stock"], etf: ["etf"], crypto: ["crypto"], other: ["stock", "etf"] };

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** What to tell the user when the key, not the ticker, is the problem. */
function keyProblem({ status, code }) {
  if (status === 401) return "AssetFeed did not accept the key (HTTP 401). Check ASSETFEED_API_KEY.";
  if (status === 403 && code === "tier_restricted") {
    return "AssetFeed: this key does not include that many days, use 7 or fewer (HTTP 403). Change ASSETFEED_DAYS.";
  }
  if (status === 403) return "AssetFeed: this key has no access to this data (HTTP 403).";
  if (status === 429) return "AssetFeed: this key has no requests left for now (HTTP 429). Try again later.";
  return null;
}

function historyDays(value) {
  if (!value) return DEFAULT_DAYS;
  const days = Number(value);
  if (!DAY_CHOICES.includes(days)) {
    throw new Error(`ASSETFEED_DAYS must be one of ${DAY_CHOICES.join(", ")}.`);
  }
  return days;
}

async function get(endpoint, params, { key, fetch }) {
  const url = new URL(endpoint, BASE);
  url.search = new URLSearchParams(params);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) {
    throw new ApiError(response.status, body?.error?.code, body?.error?.message ?? "Unexpected response");
  }
  return body.data;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const isWeekend = (date) => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());

/** Days that have a value, oldest first. A null day is unknown, not zero. */
function known(series, weekdaysOnly) {
  return (series ?? [])
    .filter((point) => point.value !== null && !(weekdaysOnly && isWeekend(point.date)))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function summarizeMentions(series, weekdaysOnly) {
  const days = known(series, weekdaysOnly);
  const latest = days.pop();
  if (!latest) return null;
  const usual = days.length ? median(days.map((d) => d.value)) : null;
  const comparable = days.length >= MIN_COMPARED_DAYS && usual >= MIN_USUAL_MENTIONS;
  const ratio = comparable ? Math.round((latest.value / usual) * 100) / 100 : null;
  return {
    date: latest.date,
    value: latest.value,
    usual,
    ratio,
    comparedDays: days.length,
    status: !comparable
      ? "too_few_to_compare"
      : ratio >= ABOVE_USUAL
        ? "above_usual"
        : "not_above_usual",
  };
}

function summarizeSentiment(series, weekdaysOnly) {
  const days = known(series, weekdaysOnly);
  const latest = days.pop();
  if (!latest) return null;
  const average = days.length
    ? Math.round(days.reduce((sum, d) => sum + d.value, 0) / days.length)
    : null;
  return { date: latest.date, value: latest.value, earlierAverage: average, comparedDays: days.length };
}

async function identifierFor(ticker, assetClass, options) {
  if (assetClass !== "crypto") return ticker;
  const coins = await get("search_cryptos", { query: ticker }, options);
  return coins.some((coin) => coin.symbol?.toUpperCase() === ticker) ? ticker : null;
}

async function lookUp(ticker, assetClass, options) {
  const identifier = await identifierFor(ticker, assetClass, options);
  if (!identifier) return null;
  const chart = (kind) =>
    get("get_chart_data", { class: assetClass, identifier, kind, days: options.days }, options);

  const weekdaysOnly = assetClass !== "crypto";
  const data = await chart("mentions");
  const mentions = summarizeMentions(data.series, weekdaysOnly);
  if (!mentions) return null;

  let sentiment = null;
  try {
    sentiment = summarizeSentiment((await chart("index")).series, weekdaysOnly);
  } catch (error) {
    // 422 means the asset has mentions but no index.
    if (error.status !== 422) throw error;
  }

  return {
    ticker,
    class: assetClass,
    name: data.asset?.name ?? ticker,
    basis: weekdaysOnly ? "weekdays" : "all days",
    mentions,
    sentiment,
  };
}

/**
 * @param {string[]} args
 * @param {{ env?: Record<string, string | undefined>, fetch?: typeof globalThis.fetch }} [options]
 */
export async function run(args, { env = process.env, fetch = globalThis.fetch } = {}) {
  const key = env.ASSETFEED_API_KEY;
  if (!key) throw new Error("Set the ASSETFEED_API_KEY environment variable first.");
  const options = { key, fetch, days: historyDays(env.ASSETFEED_DAYS) };

  const holdings = [];
  const skipped = [];
  const wanted = new Map();
  for (const arg of args) {
    const split = arg.lastIndexOf(":");
    const ticker = arg.slice(0, split).toUpperCase();
    const type = arg.slice(split + 1).toLowerCase();
    const symbol = type === "crypto" ? ticker.replace(/^CUR:|-USD$/g, "") : ticker;
    if (split < 1 || !CLASSES[type] || !/^[A-Z0-9][A-Z0-9.-]*$/.test(symbol)) {
      skipped.push({ ticker: split < 1 ? arg : ticker, reason: "not a stock, ETF or crypto ticker" });
    } else if (!wanted.has(symbol)) {
      wanted.set(symbol, CLASSES[type]);
    }
  }

  const queue = [...wanted];
  for (const [ticker] of queue.slice(MAX_HOLDINGS)) {
    skipped.push({ ticker, reason: `over the limit of ${MAX_HOLDINGS} holdings per run` });
  }

  let error;
  for (const [ticker, classes] of queue.slice(0, MAX_HOLDINGS)) {
    if (error) {
      skipped.push({ ticker, reason: "not looked up" });
      continue;
    }
    let found = null;
    let reason = "no data for this ticker";
    for (const assetClass of classes) {
      try {
        found = await lookUp(ticker, assetClass, options);
      } catch (failure) {
        reason = failure.message;
        // A rejected key or a spent limit will not improve on the next ticker.
        const problem = keyProblem(failure);
        if (problem) {
          error = problem;
          reason = "not looked up";
        }
      }
      if (found || error) break;
    }
    if (found) holdings.push(found);
    else skipped.push({ ticker, reason });
  }

  return error ? { holdings, skipped, error } : { holdings, skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  run(process.argv.slice(2)).then(
    (report) => console.log(JSON.stringify(report, null, 2)),
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    },
  );
}
