---
name: ledgr:holdings-discussion
description: Check what is currently being said about the stocks, ETFs and crypto in the user's Ledgr holdings, using AssetFeed mention counts and sentiment (optional, needs an AssetFeed API key)
version: 1.0.0
tools:
  - get_holdings
---

# Holdings Discussion

## When to use

Use when the user asks what people are saying about their holdings, whether any of their positions is getting unusual attention, or how the mood around their portfolio looks. Trigger phrases: "what's being said about my holdings", "anyone talking about my stocks", "unusual discussion", "sentiment on my portfolio".

## Requirements

- An [AssetFeed](https://assetfeed.com/market-data/api?utm_source=github&utm_medium=pr&utm_campaign=integrations&utm_content=ledgr) API key in the `ASSETFEED_API_KEY` environment variable. If it is not set, tell the user how to set it and stop. Never ask them to paste the key into the chat.
- Node.js 18 or later.
- Optional: `ASSETFEED_DAYS` sets the history window in days. The default is 7. A key that includes a longer history can use 14, 30, 90, 180 or 365.

Ticker symbols and their types are sent to AssetFeed. Quantities, values, cost basis and account names are not. Say this to the user before the first lookup in a conversation.

## Steps

1. **Get the holdings.** Call `get_holdings` with `view: "consolidated"`. It returns the largest positions first.

2. **Run the lookup.** From this skill's folder, pass one `TICKER:TYPE` argument per holding, in the same order, using each holding's `ticker` and `type`:

   ```bash
   node discussion.mjs AAPL:stock VTI:etf BTC:crypto
   ```

   Pass nothing else from the holdings. Leave out holdings with no ticker. The script looks up at most five and lists the others under `skipped`. If the user asks about particular holdings, pass only those.

3. **Present the result.** Start with holdings whose `mentions.status` is `above_usual`, then the rest:
   - Name and ticker. If `name` does not match the holding's `securityName`, say the data is for a different asset and leave that holding out.
   - Mentions on `mentions.date` against the usual level (`usual`), and the `ratio`.
   - For `too_few_to_compare`, give the count and say there is too little discussion to compare.
   - Sentiment: `sentiment.value` on `sentiment.date`, with `earlierAverage` if present. The scale runs from 0 (very bearish) to 100 (very bullish). If `sentiment` is null, say there were too few posts to tell. Do not call it zero or neutral.
   - What was skipped, and why. If `error` is present, report it as written.

## Important

- Always give the date of the figures. The data arrives with a delay, so never describe it as today's or yesterday's unless the date says so.
- Stocks and ETFs are compared on weekdays only, because they are discussed much less at weekends. A market holiday can also be quiet.
- Mention counts and sentiment describe what is being posted. They are not prices, a trading signal or advice, so do not suggest buying or selling.
- Do not store or cache any financial data beyond this conversation.
