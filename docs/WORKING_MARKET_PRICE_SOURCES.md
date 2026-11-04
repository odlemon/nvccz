    # Working market-price sources

    Checked against the backend implementation and live endpoints on 23 October 2026. This document covers only sources that responded successfully during the check.

    ## 1. VFEX price sheet

    **Purpose:** Zimbabwe Victoria Falls Stock Exchange listed-equity prices.

    **Provider endpoints:**

    - `https://ds88jcmqc11je.cloudfront.net/api/fetch/price-sheet?exchange=VFEX`
    - `https://ds88jcmqc11je.cloudfront.net/api/fetch/market-capitalisation?exchange=VFEX`

    **Authentication:** None. The client sends `Accept: application/json`, plus `Origin` and `Referer` headers for `https://www.vfex.exchange`.

    **Implementation:** `VfexMarketDataClient.fetchBoard()` requests both endpoints in parallel. It reads the price-sheet rows, uses the market-capitalisation response to resolve symbols, and converts `closePrice` and optional `openPrice` into normalised `CLOSE` and `OPEN` ticks. The date comes from `statsDate` or `modifiedDate`. Currency is set to `USD`.

    **Status:** Working. Both endpoints returned HTTP 200 and usable JSON during the live check.

    **Required API keys:** None.

    ## 2. Yahoo Finance chart API

    **Purpose:** International listed-equity prices for NYSE and NASDAQ securities.

    **Provider endpoint pattern:**

    `https://query1.finance.yahoo.com/v8/finance/chart/{SYMBOL}`

    The implementation requests chart data for each configured security, including daily range/interval parameters. It also requests `^NYA` for the NYSE Composite index. NASDAQ symbols are fetched from Yahoo; the NASDAQ Composite (`IXIC`) is supplied by FastBull as described below.

    **Implementation:** `YahooFinanceChartClient.fetchChart()` and `fetchMany()` parse Yahoo chart metadata and quote arrays into normalised `OPEN` and `CLOSE` ticks. The international service records provider code `YAHOO`, exchange code `NYSE` or `NASDAQ`, currency `USD`, and the captured timestamp.

    **Status:** Working. A live chart request returned HTTP 200 with quote data.

    **Required API keys:** None. There is no `YAHOO_API_KEY` setting.

    **Operational note:** Yahoo is an unofficial/public chart endpoint. It may throttle requests, so the client skips failed symbols and the ingest layer retains the last approved prices as a fallback.

    ## 3. FastBull

    **Purpose:** NASDAQ Composite (`IXIC`) and a fallback set of market quotes.

    **Provider endpoint:**

    `https://www.fastbull.com/?platform=4`

    **Authentication:** None. The client sends a browser-style User-Agent.

    **Implementation:** `FastBullMarketDataClient.fetchHomeQuotes()` downloads the page, extracts the `var myStocks = [...]` JavaScript payload, and maps `close`, `openPrice`, bid/ask, volume, and timestamp. `fetchNasdaqComposite()` selects the `IXIC` row. Prices are labelled `DELAYED_15M`.

    **Status:** Working. The live page returned HTTP 200 and the expected payload.

    **Required API keys:** None. There is no `FASTBULL_API_KEY` setting.

    ## 4. Zimrate website

    **Purpose:** Official and street USD/ZWG exchange rates used by the exchange-rate display and valuation helpers.

    **Provider endpoint:**

    `https://zimrate.com/`

    **Authentication:** None for the website scrape.

    **Implementation:** `ZimrateRateService.fetchZimrateRatesFromWebsite()` downloads the HTML, first reads JSON-LD `ExchangeRateSpecification` data for the official rate, then parses labelled `Official Rate`, `Street Rate`, `Parallel`, or `Black Market` values. It creates separate source codes:

    - `ZIMRATE_OFFICIAL`
    - `ZIMRATE_STREET`

    The auto-refresh service stores daily quotes. The resolver defaults to street as the primary rate and official as the comparison rate.

    **Status:** Working. The live parser returned, on 23 October 2026:

    - Official USD/ZWG: `26.6291`
    - Street USD/ZWG: `33`

    **Required API keys:** None for the primary website path.

    ## Zimrate API fallback credential

    If the website scrape fails, the service falls back to:

    `https://zimrate.statotec.com/api/v1/rates`

    The backend currently uses a bearer credential in `ZimrateRateService.ts`. For a new implementation, move this into a secret environment variable instead of copying the value into source:

    ```dotenv
    ZIMRATE_RATES_URL=https://zimrate.statotec.com/api/v1/rates
    ZIMRATE_API_KEY=<obtain from the current production secret store>
    ```

    The existing source currently has the legacy key embedded, so the next agent should preserve behavior while migrating it to `ZIMRATE_API_KEY`. A direct request without the bearer key returned HTTP 401, as expected.

    ## Shared ingest behavior

    `MarketDataScraperService.scrapeSource()` routes sources as follows:

    - `VFEX` → VFEX price sheet client
    - `NASDAQ` → FastBull composite plus Yahoo securities
    - `NYSE` → Yahoo NYSE Composite plus Yahoo securities

    If a provider fails, the service loads the latest approved `CLOSE`/`LAST` price from the database and marks the batch `sourceStatus: FALLBACK`. New prices go through validation before becoming approved valuation inputs.

    The market-data cron route is `POST /api/investments/market-data/cron/scrape-domestic` and is protected by `MARKET_DATA_CRON_SECRET` or `CRON_SECRET` through the market-data cron auth middleware. The exchange-rate refresh has its own protected cron route under `/api/cron/exchange-rate-display`.

    ## Credentials summary

    | Provider | Credential name | Needed for the working path? |
    |---|---|---|
    | VFEX | None | No |
    | Yahoo Finance | None | No |
    | FastBull | None | No |
    | Zimrate website | None | No |
    | Zimrate API fallback | `ZIMRATE_API_KEY` | Only when website scraping fails |
    | Cron trigger | `MARKET_DATA_CRON_SECRET` or `CRON_SECRET` | Needed only to call the protected ingest route |

    Live secret values should be supplied through the server's protected environment or secret manager, never committed to this document or source control.
