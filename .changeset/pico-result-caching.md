---
"@apollo/client": patch
---

`InMemoryCache` now uses `@isograph/pico` instead of `optimism` for result caching and broadcasts. The public API is unchanged, and `optimism` is no longer a dependency.
