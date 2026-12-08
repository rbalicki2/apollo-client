---
"@apollo/client": patch
---

`InMemoryCache` no longer recomputes a watch's broadcast cache key on every broadcast. The key is reused while the watch's `query`, `callback`, `optimistic`, `id`, and serialized `variables` (compared by deep equality, so variables mutated in place still produce a new key) are unchanged, which removes most of the per-watch cost of a broadcast to many watches.
