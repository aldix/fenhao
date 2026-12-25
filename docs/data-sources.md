# Data sources

[← Back to the README](../README.en.md)

Quotes and FX are fetched only when you refresh, only for securities that have a quote
symbol, and never in offline mode.

- **Official open data, on by default:** TWSE and TPEx OpenAPI (Taiwan listings, closes,
  ex-dividend dates), the US Treasury (Treasury yields) and the Federal Reserve (H.10 daily
  **exchange rates**: USD, EUR, JPY, CNY, HKD, GBP, AUD, CAD, SGD, CHF, KRW and a dozen more,
  crossed through USD into the base currency). Used under their published terms, with attribution.
- **Unofficial sources, off by default:** Yahoo Finance (`yahoo`: US/HK quotes, same-day
  exchange rates, price history, past dividends), FT fund pages (`ft`: offshore funds), public.com
  bond pages (`public`), bluegamma (`bluegamma`: swap rates for range-accrual notes). These
  are not APIs offered for this purpose; they may break, block requests or restrict
  automated use in their terms. Enable the ones you accept, at your own risk:

  ```bash
  FENHAO_UNOFFICIAL_QUOTES=yahoo,ft npm start      # or =all
  ```

While a source is off, nothing is requested from it. Whatever it would have priced keeps its
last stored price and date, and the dashboard, the account page and the refresh summary say
"價格來源未啟用" (price source disabled) with the reason, so a frozen or missing price is
never mistaken for a real one, or for zero. You can always price a holding by hand instead
(manual prices, statement valuations).

**Underlyings of an FCN.** Whether one has locked depends on every close since the observation
began, and a refresh stores the newest price only. With `yahoo` enabled, a refresh also asks
for the days that have no close: one request per underlying with such days, and a day the
exchange was closed is not asked for again. Until a close is there the page says it cannot
tell, never "not locked". A price taken while the market was open is not that day's close.

**Exchange rates.** By default they come from the Federal Reserve's H.10 release
(official, no API key). H.10 is published weekly for the week before, so the newest rate
is usually 4 to 10 days old; every rate keeps its date and source
(`h10:RXI_N.B.TA/RXI_N.B.JA` for a cross; older rates may read `fred:...`, the same
figures through FRED), the dashboard shows the date when it is more than a few days old,
and a holiday uses the last published rate, never zero. `npm run backfill` fills the
history back to your first entry. With `yahoo` enabled, Yahoo stays the FX source as
before (its same-day close wins for a given date) and H.10 fills in for any currency
Yahoo fails on. A currency H.10 does not publish still needs `yahoo` (or reports as
incomplete).

Details, endpoints and attribution: [THIRD_PARTY.md](../THIRD_PARTY.md).
