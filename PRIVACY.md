# What leaves your computer

Tape has no account, no analytics, no telemetry and no server of its own.

| What | Where to | Why |
|---|---|---|
| Requests for the video, with your browser's cookies for that site | The site you are downloading from | The download itself, as your browser would do it |
| A request for the video's picture | The site's image server | The cover shown in the panel. The helper fetches it, the panel loads nothing from the web |
| A daily check of the latest release | api.github.com | Keeping Tape up to date |
| The update itself, when there is one | github.com | Same |
| yt-dlp updates | Your package manager (Homebrew, pipx) or GitHub | Keeping yt-dlp working |

Your cookies are read on your computer by yt-dlp and only sent to the site they belong to.

The Save button on videos is drawn inside the page by the extension. It only looks at the size
and place of the page's videos, and sends nothing until you click it. While it shows, the page
could notice it is there: turn it off in the panel if you prefer.
Download history stays on your computer, in `~/Library/Application Support/Tape`
(macOS) or `~/.local/share/tape` (Linux), and you can clear it from the panel.
