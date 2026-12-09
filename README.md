# ag-site-data

Public market data and the podcast episode list for the Advantage Gold website, refreshed every hour.

- `data/tools/`: three gauge files (Buffett Indicator, CAPE, debt to GDP) and eleven weekly price series,
  built by `scripts/tools-data.mjs` from FRED, the U.S. Treasury, Yahoo Finance, gold-api.com and multpl.com.
  No API keys. **Never delete `data/tools/series/`**: the gold, silver and pre-1992 Dow history has no other source.
- `data/podcast/`: episodes, transcripts and waveforms mirrored from the show's public RSS feed by
  `scripts/podcast-sync.mjs`.

The website's Worker serves these files at `/data/...` and falls back to its own last copy if this
repository cannot be reached. This repository is public so the hourly job costs nothing to run; it holds
no site code, credentials or customer data, and none should ever be added.
