# Subtitle preferences

When finding or adding subtitles, use this source order:

1. Prefer subtitle tracks embedded in the playing media file.
2. Otherwise prefer existing subtitle files in the same directory as, or close local proximity to, the playing media file.
3. Only if suitable embedded or nearby local subtitles are unavailable, download subtitles with Subliminal.

When Subliminal is needed, try these execution methods in order:

1. Run Subliminal through `uv` without a global installation, preferably with `uvx subliminal`.
2. If that is unavailable, use an already installed `subliminal` CLI.
3. If neither is available, install Subliminal with `pip`, then run it.

These preferences do not bypass mpv-agent approval or sandbox requirements.
